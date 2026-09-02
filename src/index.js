const express = require('express');
const fetch = require('node-fetch');

/**
 * Gitea sidecar. Auth: user access token from Settings → Applications
 * → Manage Access Tokens (`Authorization: token <token>`). Gitea's token
 * header is `token <t>`, NOT `Bearer <t>` — historical convention.
 * Forgejo (Gitea fork) speaks the same v1 API and works with this same sidecar
 * — just point `GITEA_BASE_URL` at your Forgejo instance.
 */
function baseUrl() {
  const u = process.env.GITEA_BASE_URL;
  if (!u) throw new Error('GITEA_BASE_URL not set');
  return u.replace(/\/$/, '');
}
function authHeader() {
  const t = process.env.GITEA_TOKEN;
  if (!t) throw new Error('GITEA_TOKEN not set');
  return `token ${t}`;
}
async function gt(path, opts = {}) {
  const res = await fetch(`${baseUrl()}/api/v1${path}`, {
    method: opts.method || 'GET',
    headers: {
      'Authorization': authHeader(),
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_e) {}
  if (!res.ok) {
    const err = new Error(json?.message || text || `Gitea API ${res.status}`);
    err.statusCode = res.status;
    err.code = 'gitea_error';
    throw err;
  }
  return json;
}

const tools = [
  {
    name: 'gitea.getMe',
    description: 'Return the user bound to the current token.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => gt('/user'),
  },
  {
    name: 'gitea.searchRepos',
    description: 'Search repositories with filters (keyword, owner, sort).',
    input_schema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        uid: { type: 'integer', description: 'Filter to a user id' },
        owner_id: { type: 'integer', description: 'Filter to an owner (user or org)' },
        starredBy: { type: 'integer' },
        private: { type: 'boolean' },
        sort: { type: 'string', description: 'newest | oldest | alpha | reverse | recentupdate | leastupdate' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => {
      const qs = new URLSearchParams();
      for (const k of ['q', 'sort']) if (p[k]) qs.set(k, p[k]);
      for (const k of ['uid', 'owner_id', 'starredBy', 'page', 'limit']) if (p[k] !== undefined) qs.set(k, String(p[k]));
      if (p.private !== undefined) qs.set('private', String(!!p.private));
      const q = qs.toString();
      return gt(`/repos/search${q ? '?' + q : ''}`);
    },
  },
  {
    name: 'gitea.getRepo',
    description: 'Fetch a repo by owner + name.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: { owner: { type: 'string' }, repo: { type: 'string' } },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}`),
  },
  {
    name: 'gitea.getBranches',
    description: 'List branches of a repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: { owner: { type: 'string' }, repo: { type: 'string' } },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/branches`),
  },
  {
    name: 'gitea.getCommits',
    description: 'List commits, optionally on a specific branch and paged.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' }, repo: { type: 'string' },
        sha: { type: 'string', description: 'Branch/tag name or SHA (default: default branch)' },
        path: { type: 'string' },
        page: { type: 'integer' }, limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => {
      const qs = new URLSearchParams();
      if (p.sha) qs.set('sha', p.sha);
      if (p.path) qs.set('path', p.path);
      if (p.page) qs.set('page', String(p.page));
      if (p.limit) qs.set('limit', String(p.limit));
      const q = qs.toString();
      return gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/commits${q ? '?' + q : ''}`);
    },
  },
  {
    name: 'gitea.getIssues',
    description: 'List issues of a repo, filterable by state / assignee / labels / type.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' }, repo: { type: 'string' },
        state: { type: 'string', description: 'open | closed | all' },
        labels: { type: 'string', description: 'Comma-separated label names' },
        type: { type: 'string', description: 'issues | pulls | all' },
        assigned_by: { type: 'string' },
        page: { type: 'integer' }, limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => {
      const qs = new URLSearchParams();
      for (const k of ['state', 'labels', 'type', 'assigned_by']) if (p[k]) qs.set(k, p[k]);
      for (const k of ['page', 'limit']) if (p[k]) qs.set(k, String(p[k]));
      const q = qs.toString();
      return gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/issues${q ? '?' + q : ''}`);
    },
  },
  {
    name: 'gitea.getIssue',
    description: 'Fetch a single issue by number.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: { owner: { type: 'string' }, repo: { type: 'string' }, index: { type: 'integer' } },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/issues/${p.index}`),
  },
  {
    name: 'gitea.getIssueComments',
    description: 'List comments on an issue.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: { owner: { type: 'string' }, repo: { type: 'string' }, index: { type: 'integer' } },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/issues/${p.index}/comments`),
  },
  {
    name: 'gitea.getPullRequests',
    description: 'List PRs on a repo (state filter: open/closed/all).',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' }, repo: { type: 'string' },
        state: { type: 'string' },
        sort: { type: 'string', description: 'oldest | recentupdate | leastupdate | mostcomment | leastcomment | priority' },
        page: { type: 'integer' }, limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => {
      const qs = new URLSearchParams();
      for (const k of ['state', 'sort']) if (p[k]) qs.set(k, p[k]);
      for (const k of ['page', 'limit']) if (p[k]) qs.set(k, String(p[k]));
      const q = qs.toString();
      return gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/pulls${q ? '?' + q : ''}`);
    },
  },
  {
    name: 'gitea.getReleases',
    description: 'List releases of a repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' }, repo: { type: 'string' },
        page: { type: 'integer' }, limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => {
      const qs = new URLSearchParams();
      if (p.page) qs.set('page', String(p.page));
      if (p.limit) qs.set('limit', String(p.limit));
      const q = qs.toString();
      return gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/releases${q ? '?' + q : ''}`);
    },
  },
  {
    name: 'gitea.getFileContents',
    description: 'Read file contents at a path (returns base64 content + metadata).',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'path'],
      properties: {
        owner: { type: 'string' }, repo: { type: 'string' },
        path: { type: 'string' },
        ref: { type: 'string', description: 'Branch/tag/SHA (default: default branch)' },
      },
    },
    required_scope: 'read',
    handler: async (p) => {
      const q = p.ref ? `?ref=${encodeURIComponent(p.ref)}` : '';
      return gt(`/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/contents/${encodeURIComponent(p.path)}${q}`);
    },
  },
];

function loadPro() {
  try {
    const Pro = require('gitea-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ gt }) : (Array.isArray(Pro) ? Pro : []);
  } catch (_e) { return []; }
}
function buildManifest(all) {
  return {
    protocol: 'servio/1.0',
    plugin: { slug: 'gitea-ai-connect', name: 'Gitea AI Connect', version: require('../package.json').version },
    tools: all.map(t => ({ name: t.name, description: t.description, input_schema: t.input_schema, required_scope: t.required_scope })),
  };
}
function createApp() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  const all = [...tools, ...loadPro()];
  const byName = Object.fromEntries(all.map(t => [t.name, t]));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest(all)));
  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const t = byName[req.params.name];
    if (!t) return res.status(404).json({ success: false, code: 'not_found', error: 'Tool not found' });
    try { res.json({ success: true, data: await t.handler(req.body || {}) }); }
    catch (err) { res.status(err.statusCode || 500).json({ success: false, code: err.code || 'error', error: err.message }); }
  });
  app.get('/health', (req, res) => res.json({ ok: true, tools: all.length }));
  return app;
}
if (require.main === module) {
  const port = Number(process.env.PORT || 3103);
  createApp().listen(port, '0.0.0.0', () => console.log(`Gitea AI Connect on ${port}`));
}
module.exports = { createApp, gt, tools };
