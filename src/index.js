'use strict';
/**
 * Gitea AI Connect — Servio sidecar for Gitea 1.2x / 28.x (and Forgejo, same REST API).
 *
 * 2.0.0 is a rewrite (Deep Research round 433, 2026-12-23). 1.x had no inbound auth (anyone who reached the port could
 * call tools with the service token), listened on 0.0.0.0, and put owner / repo / ids into the upstream path unchecked —
 * owner "../admin" reached other API paths with the service account. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit, vendored in src/lib);
 *   - upstream: src/services/giteaApi.js — every path segment validated + encoded, final URL re-checked, timeouts, size caps;
 *   - core = 99 READ tools (src/tools.js). Write / delete / admin tools are planned for gitea-ai-connect-pro.
 *   - Capability-Aware Manifest: gitea.searchCode is listed only when the server's OpenAPI has a code-search route.
 * Run: GITEA_URL=… GITEA_TOKEN=… SERVIO_PUBLIC_URL=https://… SERVIO_USERS_FILE=… node src/index.js
 *      (listens on 127.0.0.1:${PORT:-3150})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/giteaApi');
const { tools } = require('./tools');

const PORT = 3150;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const list = tools(api);
  const servio = createServio({
    slug: 'gitea-ai-connect',
    name: 'Gitea AI Connect',
    version: require('../package.json').version,
    description: 'Gitea / Forgejo (repositories, code, issues, pull requests, CI runs, releases, wiki, packages, teams) as read-only Servio tools',
    tools: list,
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    hasCapability: async (key) => {
      if (key !== 'code_search_api') return false;
      const paths = await api.apiPaths();
      return Object.keys(paths).some((k) => /^\/repos\/\{owner\}\/\{repo\}\/(code\/)?search$/.test(k) && k.includes('code'));
    },
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Gitea AI Connect' });
}

module.exports = { createApp };
