'use strict';
/**
 * Gitea AI Connect — core (free) tools. READ ONLY: every tool here has required_scope 'read' and never changes the
 * server (only GET requests). Write / delete / admin tools belong to gitea-ai-connect-pro (planned, separate round).
 * Built against Gitea 28.5.0 (REST /api/v1) — Deep Research round 433. Forgejo speaks the same API.
 *
 * Every owner / repo / number / sha / ref / path parameter goes through the validators in services/giteaApi.js and is
 * encoded per segment (path injection of 1.x fixed). Secrets are never returned: webhook secrets / authorization headers,
 * Actions secret values (the API never gives them; any `data` field is dropped) and credentials inside URLs (user:pass@).
 */
const { path, v, bad, fail } = require('./services/giteaApi');

// ── output helpers ─────────────────────────────────────────────────────────────────────────────────────────────────
const SECRET_KEYS = new Set(['secret', 'authorization_header', 'password', 'token', 'access_token', 'private_key']);
const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i;
function redact(x) {
  if (Array.isArray(x)) return x.map(redact);
  if (x && typeof x === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(x)) if (!SECRET_KEYS.has(k)) out[k] = redact(val);
    return out;
  }
  if (typeof x === 'string' && URL_USERINFO.test(x)) return x.replace(URL_USERINFO, '$1');
  return x;
}

// ── input helpers ──────────────────────────────────────────────────────────────────────────────────────────────────
function pg(p, def = 20, max = 50) {
  const page = p.page === undefined ? 1 : Number(p.page);
  const limit = p.limit === undefined ? def : Number(p.limit);
  if (!Number.isInteger(page) || page < 1 || page > 100000) throw bad('page must be an integer ≥ 1');
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw bad(`limit must be 1..${max}`);
  return { page, limit };
}
function str(p, k, max = 200) {
  const val = p[k];
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val !== 'string' || val.length > max) throw bad(`${k} must be a string of at most ${max} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`);
  return val;
}
function bool(p, k) {
  const val = p[k];
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val !== 'boolean') throw bad(`${k} must be true or false`);
  return val;
}
function date(p, k) {
  const val = str(p, k, 40);
  if (val === undefined) return undefined;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) throw bad(`${k} must be an ISO 8601 date`);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
function day(p, k) {
  const val = str(p, k, 10);
  if (val === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val) || Number.isNaN(new Date(val).getTime())) throw bad(`${k} must be a date YYYY-MM-DD`);
  return val;
}
function oneOf(p, k, list) {
  const val = p[k];
  if (val === undefined || val === null || val === '') return undefined;
  return v.enumOf(val, k, list);
}
function optName(p, k) { return p[k] === undefined || p[k] === null || p[k] === '' ? undefined : v.name(p[k], k); }
function optInt(p, k) { return p[k] === undefined || p[k] === null || p[k] === '' ? undefined : v.int(p[k], k); }
function req(p, k) { if (p[k] === undefined || p[k] === null || p[k] === '') throw bad(`${k} is required`); return p[k]; }

/** owner + repo → validated, encoded path parts */
function R(p) { return ['repos', { one: v.name(req(p, 'owner'), 'owner') }, { one: v.name(req(p, 'repo'), 'repo') }]; }
const one = (x) => ({ one: x });

/** list answer: Gitea returns a bare array, { ok, data: [] } (search) or { total_count, <name>: [] } (Actions). */
const list = (r, pageInfo) => {
  const d = r.data;
  let items = [];
  let total = r.total;
  if (Array.isArray(d)) items = d;
  else if (d && typeof d === 'object') {
    const k = Object.keys(d).find((x) => Array.isArray(d[x]));
    if (k) items = d[k];
    if (total === null && Number.isInteger(d.total_count)) total = d.total_count;
  }
  return { total: total !== null ? total : undefined, page: pageInfo ? pageInfo.page : undefined, limit: pageInfo ? pageInfo.limit : undefined, count: items.length, items: redact(items) };
};

// ── JSON-schema fragments ──────────────────────────────────────────────────────────────────────────────────────────
const S = {
  owner: { type: 'string', description: 'repository owner — user or organization name' },
  repo: { type: 'string', description: 'repository name' },
  index: { type: 'integer', description: 'issue / pull request number' },
  page: { type: 'integer', description: 'page number (default 1)' },
  limit: { type: 'integer', description: 'items per page (default 20, max 50)' },
  username: { type: 'string', description: 'Gitea user name' },
  org: { type: 'string', description: 'organization name' },
  ref: { type: 'string', description: 'branch, tag or commit SHA' },
  sha: { type: 'string', description: 'commit / object SHA (hex)' },
  since: { type: 'string', description: 'only items updated after this ISO 8601 time' },
  before: { type: 'string', description: 'only items updated before this ISO 8601 time' },
  state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'state filter (default open)' },
};
const REPO = { owner: S.owner, repo: S.repo };
const PAGE = { page: S.page, limit: S.limit };
const ROR = ['owner', 'repo'];

function tools(api, { maxInline = 2 * 1024 * 1024 } = {}) {
  const T = [];
  const add = (def, description, properties, required, handler, extra = {}) => T.push({
    name: def.name,
    description,
    required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
    ...extra,
  });
  const g = async (pth, q) => api.get(path(...pth), q);
  const one1 = async (pth, q) => redact((await g(pth, q)).data);
  const listOf = async (pth, p, q = {}, def = 20, max = 50) => {
    const pi = pg(p, def, max);
    return list(await g(pth, { ...q, page: pi.page, limit: pi.limit }), pi);
  };
  const text = async (pth, q, cap) => api.getText(path(...pth), { query: q, cap });
  async function binaryFromAttachment(meta) {
    const out = { id: meta.id, name: meta.name, size: meta.size, download_count: meta.download_count, created_at: meta.created_at, browser_download_url: meta.browser_download_url };
    if (meta.size > maxInline) return { ...out, content_included: false, reason: `larger than ${maxInline} bytes — use browser_download_url` };
    const b = await api.getSameOriginBinary(meta.browser_download_url, { cap: maxInline });
    if (b.base64 === undefined) return { ...out, content_included: false, reason: b.too_large ? 'too large' : `could not be fetched (${b.status || b.error || 'other host'}) — use browser_download_url` };
    return { ...out, content_included: true, content_type: b.content_type, bytes: b.bytes, content_base64: b.base64, ...textOf(Buffer.from(b.base64, 'base64')) };
  }
  function textOf(buf) {
    if (buf.length > 1024 * 1024) return {};
    const s = buf.toString('utf8');
    // eslint-disable-next-line no-control-regex
    if (s.includes('�') || /[\x00-\x08\x0e-\x1f]/.test(s)) return {};
    return { content_text: s };
  }

  // ═══ Account / users / orgs ═══════════════════════════════════════════════════════════════════════════════════════
  add({ name: 'gitea.getMe' }, 'Profile of the token owner (the sidecar\'s Gitea service account): login, name, admin flag, created, language.', {}, [], async () => one1(['user']));
  add({ name: 'gitea.getUser' }, 'Fetch a user by username.', { username: S.username }, ['username'], async (p) => one1(['users', one(v.name(p.username, 'username'))]));
  add({ name: 'gitea.searchUsers' }, 'Search users by keyword (login or full name).', { q: { type: 'string', description: 'keyword' }, ...PAGE }, [], async (p) => listOf(['users', 'search'], p, { q: str(p, 'q') }));
  add({ name: 'gitea.getOrgs' }, 'Organizations the service account belongs to.', PAGE, [], async (p) => listOf(['user', 'orgs'], p));
  add({ name: 'gitea.getOrgMembers' }, 'List members of an organization.', { org: S.org, ...PAGE }, ['org'], async (p) => listOf(['orgs', one(v.name(p.org, 'org')), 'members'], p));
  add({ name: 'gitea.getUserEmails' }, 'List the current user\'s own email addresses with primary and verified flags.', {}, [], async () => {
    const r = await g(['user', 'emails']);
    return { count: (r.data || []).length, items: redact(r.data || []) };
  });
  add({ name: 'gitea.getUserFollowers' }, 'List the followers of a user.', { username: S.username, ...PAGE }, ['username'], async (p) => listOf(['users', one(v.name(p.username, 'username')), 'followers'], p));
  add({ name: 'gitea.getUserFollowing' }, 'List the users a given user follows.', { username: S.username, ...PAGE }, ['username'], async (p) => listOf(['users', one(v.name(p.username, 'username')), 'following'], p));
  add({ name: 'gitea.getUserHeatmap' }, 'Get a user\'s contribution heatmap data (timestamps and counts for the last year).', { username: S.username }, ['username'], async (p) => {
    const r = await g(['users', one(v.name(p.username, 'username')), 'heatmap']);
    const items = r.data || [];
    return { count: items.length, total_contributions: items.reduce((a, b) => a + (b.contributions || 0), 0), items };
  });
  add({ name: 'gitea.getUserPublicKeys' }, 'List a user\'s public SSH and GPG keys (fingerprints and titles).', { username: S.username }, ['username'], async (p) => {
    const u = one(v.name(p.username, 'username'));
    const [ssh, gpg] = await Promise.all([g(['users', u, 'keys']), g(['users', u, 'gpg_keys'])]);
    return { ssh_keys: redact(ssh.data || []), gpg_keys: redact(gpg.data || []) };
  });
  add({ name: 'gitea.getUserSettings' }, 'Read the current user\'s profile settings (language, theme, visibility, hide-email flags).', {}, [], async () => one1(['user', 'settings']));
  add({ name: 'gitea.getUserActivityFeed' }, 'Get a user\'s public activity feed, filtered by date or only-performed-by.', {
    username: S.username, only_performed_by: { type: 'boolean', description: 'only actions performed by the user (not on their repos)' }, date: { type: 'string', description: 'one day, YYYY-MM-DD' }, ...PAGE,
  }, ['username'], async (p) => listOf(['users', one(v.name(p.username, 'username')), 'activities', 'feeds'], p, { 'only-performed-by': bool(p, 'only_performed_by'), date: day(p, 'date') }));
  add({ name: 'gitea.getStarredRepos' }, 'List the repositories starred by a user (default: the current user).', { username: S.username, ...PAGE }, [], async (p) => {
    const u = optName(p, 'username');
    return listOf(u ? ['users', one(u), 'starred'] : ['user', 'starred'], p);
  });
  add({ name: 'gitea.getWatchedRepos' }, 'List the repositories watched by a user (default: the current user).', { username: S.username, ...PAGE }, [], async (p) => {
    const u = optName(p, 'username');
    return listOf(u ? ['users', one(u), 'subscriptions'] : ['user', 'subscriptions'], p);
  });
  add({ name: 'gitea.getStopwatches' }, 'List the running stopwatches of the current user.', PAGE, [], async (p) => listOf(['user', 'stopwatches'], p));
  add({ name: 'gitea.getOrgTeams' }, 'List the teams of an organization with permission, units and member counts.', { org: S.org, ...PAGE }, ['org'], async (p) => listOf(['orgs', one(v.name(p.org, 'org')), 'teams'], p));
  add({ name: 'gitea.getTeamMembers' }, 'List the members of a team.', { team_id: { type: 'integer', description: 'team id (from getOrgTeams)' }, ...PAGE }, ['team_id'], async (p) => listOf(['teams', one(v.int(p.team_id, 'team_id')), 'members'], p));
  add({ name: 'gitea.getTeamRepos' }, 'List the repositories a team has access to.', { team_id: { type: 'integer', description: 'team id (from getOrgTeams)' }, ...PAGE }, ['team_id'], async (p) => listOf(['teams', one(v.int(p.team_id, 'team_id')), 'repos'], p));
  add({ name: 'gitea.getOrgLabels' }, 'List the organization-level labels shared across the organization\'s repositories.', { org: S.org, ...PAGE }, ['org'], async (p) => listOf(['orgs', one(v.name(p.org, 'org')), 'labels'], p));

  // ═══ Repositories ═════════════════════════════════════════════════════════════════════════════════════════════════
  add({ name: 'gitea.getRepos' }, 'List repositories the service account owns or is a member of.', PAGE, [], async (p) => listOf(['user', 'repos'], p));
  add({ name: 'gitea.getRepo' }, 'Fetch a repository by owner/repo.', REPO, ROR, async (p) => one1(R(p)));
  add({ name: 'gitea.searchRepos' }, 'Search repositories by keyword or topic.', {
    q: { type: 'string', description: 'keyword' }, topic: { type: 'boolean', description: 'match q against topics only' },
    include_desc: { type: 'boolean', description: 'also search descriptions' }, archived: { type: 'boolean' },
    sort: { type: 'string', enum: ['alpha', 'created', 'updated', 'size', 'git_size', 'lfs_size', 'stars', 'forks', 'id'] }, order: { type: 'string', enum: ['asc', 'desc'] }, ...PAGE,
  }, [], async (p) => listOf(['repos', 'search'], p, { q: str(p, 'q'), topic: bool(p, 'topic'), includeDesc: bool(p, 'include_desc'), archived: bool(p, 'archived'), sort: oneOf(p, 'sort', ['alpha', 'created', 'updated', 'size', 'git_size', 'lfs_size', 'stars', 'forks', 'id']), order: oneOf(p, 'order', ['asc', 'desc']) }));
  add({ name: 'gitea.getRepoBranches' }, 'List branches in a repo.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'branches'], p));
  add({ name: 'gitea.getBranch' }, 'Fetch a branch by name (latest commit, protection flags).', { ...REPO, branch: { type: 'string', description: 'branch name (may contain "/")' } }, [...ROR, 'branch'], async (p) => one1([...R(p), 'branches', { multi: v.ref(req(p, 'branch'), 'branch') }]));
  add({ name: 'gitea.getRepoTopics' }, 'Topics attached to a repo.', REPO, ROR, async (p) => (await g([...R(p), 'topics'])).data);
  add({ name: 'gitea.getRepoLanguages' }, 'Get the language breakdown (bytes per language) of a repository.', REPO, ROR, async (p) => {
    const d = (await g([...R(p), 'languages'])).data || {};
    const total = Object.values(d).reduce((a, b) => a + b, 0);
    return { total_bytes: total, languages: Object.entries(d).sort((a, b) => b[1] - a[1]).map(([language, bytes]) => ({ language, bytes, percent: total ? Math.round((bytes / total) * 1000) / 10 : 0 })) };
  });
  add({ name: 'gitea.getRepoForks' }, 'List the forks of a repository.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'forks'], p));
  add({ name: 'gitea.getRepoStargazers' }, 'List the users who starred a repository.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'stargazers'], p));
  add({ name: 'gitea.getRepoWatchers' }, 'List the users watching a repository.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'subscribers'], p));
  add({ name: 'gitea.getRepoSubscription' }, 'Check whether the current user watches a repository or an issue/PR and in which mode.', { ...REPO, index: { ...S.index, description: 'optional issue / PR number — check the issue subscription instead' } }, ROR, async (p) => {
    const ix = optInt(p, 'index');
    if (ix) return { scope: 'issue', index: Number(ix), ...redact((await g([...R(p), 'issues', one(ix), 'subscriptions', 'check'])).data) };
    try {
      return { scope: 'repo', watching: true, ...redact((await g([...R(p), 'subscription'])).data) };
    } catch (e) {
      if (e.statusCode === 404) { await g(R(p)); return { scope: 'repo', watching: false, subscribed: false }; }
      throw e;
    }
  });
  add({ name: 'gitea.getRepoCollaborators' }, 'List the collaborators of a repository with their permission level.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'collaborators'], p));
  add({ name: 'gitea.getCollaboratorPermission' }, 'Get the effective permission of a user on a repository (admin/write/read/none).', { ...REPO, collaborator: S.username }, [...ROR, 'collaborator'], async (p) => one1([...R(p), 'collaborators', one(v.name(p.collaborator, 'collaborator')), 'permission']));
  add({ name: 'gitea.getRepoTeams' }, 'List the teams that have access to a repository (organization-owned repos).', REPO, ROR, async (p) => {
    const r = await g([...R(p), 'teams']);
    return { count: (r.data || []).length, items: redact(r.data || []) };
  });
  add({ name: 'gitea.getRepoActivityFeed' }, 'Get the repository activity feed (pushes, issues, PRs, releases), optionally for one day.', { ...REPO, date: { type: 'string', description: 'one day, YYYY-MM-DD' }, ...PAGE }, ROR, async (p) => listOf([...R(p), 'activities', 'feeds'], p, { date: day(p, 'date') }));
  add({ name: 'gitea.getBranchProtections' }, 'List branch protection rules of a repository: required reviews, status checks, push and merge whitelists.', REPO, ROR, async (p) => {
    const r = await g([...R(p), 'branch_protections']);
    return { count: (r.data || []).length, items: redact(r.data || []) };
  });
  add({ name: 'gitea.getBranchProtection' }, 'Get one branch protection rule in full.', { ...REPO, name: { type: 'string', description: 'rule name (branch name or glob, from getBranchProtections)' } }, [...ROR, 'name'], async (p) => one1([...R(p), 'branch_protections', one(v.segment(req(p, 'name'), 'name'))]));
  add({ name: 'gitea.getWebhooks' }, 'List the webhooks of a repository or organization with type, events and active state. Secrets are never returned.', { owner: S.owner, repo: { ...S.repo, description: 'repository name — omit with org for organization webhooks' }, org: S.org, ...PAGE }, [], async (p) => {
    if (p.org) return listOf(['orgs', one(v.name(p.org, 'org')), 'hooks'], p);
    return listOf([...R(p), 'hooks'], p);
  });
  add({ name: 'gitea.getWebhook' }, 'Get one webhook\'s configuration (URL, content type, events, branch filter, active). The secret is never returned.', { owner: S.owner, repo: S.repo, org: S.org, hook_id: { type: 'integer', description: 'webhook id' } }, ['hook_id'], async (p) => {
    const id = one(v.int(p.hook_id, 'hook_id'));
    return one1(p.org ? ['orgs', one(v.name(p.org, 'org')), 'hooks', id] : [...R(p), 'hooks', id]);
  });
  add({ name: 'gitea.getDeployKeys' }, 'List the deploy keys of a repository (title, fingerprint, read-only flag). Private key material does not exist server-side.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'keys'], p));
  add({ name: 'gitea.getPushMirrors' }, 'List the push mirrors of a repository with remote address, interval and last sync result (credentials removed from addresses).', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'push_mirrors'], p));

  // ═══ Code: files, tree, commits, refs, diff, statuses ══════════════════════════════════════════════════════════════
  add({ name: 'gitea.getFileContents' }, 'Read file contents at a path in a repo (base64 plus text for text files; directory → entry list).', { ...REPO, filepath: { type: 'string', description: 'path inside the repository, e.g. src/index.js ("" or "/" = root directory)' }, ref: S.ref }, ROR, async (p) => {
    const fp = v.filePath(p.filepath, 'filepath', { allowEmpty: true });
    const ref = p.ref === undefined || p.ref === '' ? undefined : v.ref(p.ref, 'ref');
    const r = await g(fp ? [...R(p), 'contents', { multi: fp }] : [...R(p), 'contents'], { ref });
    if (Array.isArray(r.data)) return { type: 'dir', path: fp, count: r.data.length, entries: r.data.map((e) => ({ name: e.name, path: e.path, type: e.type, size: e.size, sha: e.sha })) };
    const d = redact(r.data) || {};
    if (d.content && d.encoding === 'base64') {
      const buf = Buffer.from(d.content, 'base64');
      if (buf.length > maxInline) { delete d.content; d.content_included = false; d.reason = `larger than ${maxInline} bytes — use download_url or getGitBlob`; } else Object.assign(d, textOf(buf));
    }
    return d;
  });
  add({ name: 'gitea.getGitTree' }, 'List a directory or the whole repository tree at a ref (optionally recursive, paged). Use it to browse the repo structure.', { ...REPO, sha: { type: 'string', description: 'tree / commit SHA or branch / tag name' }, recursive: { type: 'boolean' }, page: S.page, per_page: { type: 'integer', description: 'entries per page (default 200, max 1000)' } }, [...ROR, 'sha'], async (p) => {
    const per = p.per_page === undefined ? 200 : Number(p.per_page);
    if (!Number.isInteger(per) || per < 1 || per > 1000) throw bad('per_page must be 1..1000');
    const page = pg({ page: p.page }).page;
    const r = await g([...R(p), 'git', 'trees', one(v.ref(req(p, 'sha'), 'sha'))], { recursive: bool(p, 'recursive'), page, per_page: per });
    const d = r.data || {};
    return { sha: d.sha, truncated: d.truncated, page: d.page, total_count: d.total_count, count: (d.tree || []).length, tree: d.tree || [] };
  });
  add({ name: 'gitea.getGitBlob' }, 'Fetch the content of a git blob by SHA (size-capped, base64 + text for text files). Use it for large files or files found through a tree listing.', { ...REPO, sha: S.sha }, [...ROR, 'sha'], async (p) => {
    const d = (await g([...R(p), 'git', 'blobs', one(v.sha(req(p, 'sha'), 'sha'))])).data || {};
    const out = { sha: d.sha, size: d.size, encoding: d.encoding };
    if (d.content && d.encoding === 'base64') {
      const buf = Buffer.from(d.content, 'base64');
      if (buf.length > maxInline) return { ...out, content_included: false, reason: `larger than ${maxInline} bytes` };
      return { ...out, content_included: true, content_base64: d.content, ...textOf(buf) };
    }
    return { ...out, content_included: false };
  });
  add({ name: 'gitea.getGitRefs' }, 'List git references (branches, tags, custom refs) with their SHAs, optionally filtered by prefix (e.g. heads, tags, heads/release).', { ...REPO, prefix: { type: 'string', description: 'ref prefix without "refs/", e.g. heads or tags/v1' } }, ROR, async (p) => {
    const pre = p.prefix === undefined || p.prefix === '' ? null : v.ref(p.prefix, 'prefix');
    const r = await g(pre ? [...R(p), 'git', 'refs', { multi: pre }] : [...R(p), 'git', 'refs']);
    const items = Array.isArray(r.data) ? r.data : [r.data];
    return { count: items.length, items };
  });
  add({ name: 'gitea.getCommits' }, 'Commit history for a repo/branch, optionally limited to a path or time range.', {
    ...REPO, sha: { type: 'string', description: 'branch, tag or SHA to start from (default: default branch)' }, path: { type: 'string', description: 'only commits touching this file / directory' },
    since: S.since, until: { type: 'string', description: 'only commits before this ISO 8601 time' }, not: { type: 'string', description: 'exclude commits reachable from this ref' },
    stat: { type: 'boolean', description: 'include diff stats (default false — faster)' }, files: { type: 'boolean', description: 'include changed files (default false)' }, verification: { type: 'boolean' }, ...PAGE,
  }, ROR, async (p) => listOf([...R(p), 'commits'], p, {
    sha: p.sha ? v.ref(p.sha, 'sha') : undefined, path: p.path ? v.filePath(p.path, 'path') : undefined, since: date(p, 'since'), until: date(p, 'until'),
    not: p.not ? v.ref(p.not, 'not') : undefined, stat: bool(p, 'stat') === true, files: bool(p, 'files') === true, verification: bool(p, 'verification') === true,
  }));
  add({ name: 'gitea.getCommit' }, 'Fetch a single commit (author, message, parents; stats and changed files if requested).', { ...REPO, sha: { type: 'string', description: 'commit SHA or ref' }, stat: { type: 'boolean' }, files: { type: 'boolean' }, verification: { type: 'boolean' } }, [...ROR, 'sha'], async (p) => one1([...R(p), 'git', 'commits', one(v.ref(req(p, 'sha'), 'sha'))], { stat: bool(p, 'stat'), files: bool(p, 'files'), verification: bool(p, 'verification') }));
  add({ name: 'gitea.getCommitDiff' }, 'Get the unified diff or patch of a single commit, size-capped (1 MB), to review exactly what changed.', { ...REPO, sha: S.sha, type: { type: 'string', enum: ['diff', 'patch'], description: 'default diff' } }, [...ROR, 'sha'], async (p) => {
    const t = oneOf(p, 'type', ['diff', 'patch']) || 'diff';
    const r = await text([...R(p), 'git', 'commits', one(`${v.sha(req(p, 'sha'), 'sha')}.${t}`)]);
    return { type: t, bytes: r.bytes, truncated: r.truncated, [t]: r.text };
  });
  add({ name: 'gitea.compareRefs' }, 'Compare two branches, tags or SHAs: ahead/behind commits, changed files and the commit list between them.', { ...REPO, base: { type: 'string', description: 'base branch / tag / SHA' }, head: { type: 'string', description: 'head branch / tag / SHA' } }, [...ROR, 'base', 'head'], async (p) => {
    const d = (await g([...R(p), 'compare', { multi: `${v.ref(req(p, 'base'), 'base')}...${v.ref(req(p, 'head'), 'head')}` }])).data || {};
    const commits = (d.commits || []).map((c) => ({ sha: c.sha, message: c.commit && c.commit.message, author: c.commit && c.commit.author, created: c.created }));
    const files = {};
    for (const c of d.commits || []) for (const f of c.files || []) files[f.filename] = f.status;
    return { base: p.base, head: p.head, total_commits: d.total_commits, commits, files_changed: Object.keys(files).length, files: Object.entries(files).map(([filename, status]) => ({ filename, status })) };
  });
  add({ name: 'gitea.getCommitStatuses' }, 'List the commit statuses (CI checks) reported on a ref or SHA: context, state, description, target URL.', { ...REPO, ref: S.ref, state: { type: 'string', enum: ['pending', 'success', 'error', 'failure', 'warning'] }, sort: { type: 'string', enum: ['oldest', 'recentupdate', 'leastupdate', 'leastindex', 'highestindex'] }, ...PAGE }, [...ROR, 'ref'], async (p) => listOf([...R(p), 'commits', one(v.ref(req(p, 'ref'), 'ref')), 'statuses'], p, { state: oneOf(p, 'state', ['pending', 'success', 'error', 'failure', 'warning']), sort: oneOf(p, 'sort', ['oldest', 'recentupdate', 'leastupdate', 'leastindex', 'highestindex']) }));
  add({ name: 'gitea.getCombinedStatus' }, 'Get the combined (aggregated) CI status of a ref, with all contexts. Use it to decide whether a PR is green.', { ...REPO, ref: S.ref }, [...ROR, 'ref'], async (p) => one1([...R(p), 'commits', one(v.ref(req(p, 'ref'), 'ref')), 'status']));
  add({ name: 'gitea.getTags' }, 'List the git tags of a repository with commit SHA and date.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'tags'], p));
  add({ name: 'gitea.getTag' }, 'Get one tag: target commit, message and tagger.', { ...REPO, tag: { type: 'string', description: 'tag name' } }, [...ROR, 'tag'], async (p) => one1([...R(p), 'tags', one(v.ref(req(p, 'tag'), 'tag'))]));
  add({ name: 'gitea.searchCode' }, 'Search source code by text within a repository (Gitea code search API — only offered when the server has it). Returns file paths and snippets.', { ...REPO, q: { type: 'string', description: 'text to search for' }, ...PAGE }, [...ROR, 'q'], async (p) => {
    const q = str(p, 'q', 200);
    if (!q) throw bad('q is required');
    const paths = await api.apiPaths();
    const route = Object.keys(paths).find((k) => /^\/repos\/\{owner\}\/\{repo\}\/(code\/)?search$/.test(k) && k.includes('code'));
    if (!route) throw fail('This Gitea server has no code search API', 'capability_missing', 424);
    const params = ((paths[route].get || {}).parameters || []).filter((x) => x.in === 'query').map((x) => x.name);
    const key = ['q', 'keyword', 'query'].find((k) => params.includes(k)) || 'q';
    const tail = route.replace('/repos/{owner}/{repo}/', '').split('/');
    const pi = pg(p);
    return list(await g([...R(p), ...tail], { [key]: q, page: pi.page, limit: pi.limit }), pi);
  }, { requires_capability: 'code_search_api' });

  // ═══ Issues ═══════════════════════════════════════════════════════════════════════════════════════════════════════
  const ISSUE_TYPES = ['issues', 'pulls'];
  add({ name: 'gitea.getIssues' }, 'List issues in a repository (filter by state, labels, milestone, keyword, author, assignee, time).', {
    ...REPO, state: S.state, type: { type: 'string', enum: ISSUE_TYPES, description: 'issues (default) or pulls' }, labels: { type: 'string', description: 'comma-separated label names' },
    q: { type: 'string', description: 'keyword' }, milestones: { type: 'string', description: 'comma-separated milestone names or ids' }, since: S.since, before: S.before,
    created_by: S.username, assigned_by: S.username, mentioned_by: S.username, ...PAGE,
  }, ROR, async (p) => listOf([...R(p), 'issues'], p, {
    state: oneOf(p, 'state', ['open', 'closed', 'all']), type: oneOf(p, 'type', ISSUE_TYPES) || 'issues', labels: str(p, 'labels', 500), q: str(p, 'q'), milestones: str(p, 'milestones', 500),
    since: date(p, 'since'), before: date(p, 'before'), created_by: optName(p, 'created_by'), assigned_by: optName(p, 'assigned_by'), mentioned_by: optName(p, 'mentioned_by'),
  }));
  add({ name: 'gitea.getIssue' }, 'Fetch a single issue (or pull request) by number.', { ...REPO, index: S.index }, [...ROR, 'index'], async (p) => one1([...R(p), 'issues', one(v.int(req(p, 'index'), 'index'))]));
  add({ name: 'gitea.searchIssues' }, 'Search issues and pull requests across all repositories the service account can see.', {
    q: { type: 'string', description: 'keyword' }, state: S.state, type: { type: 'string', enum: ISSUE_TYPES }, labels: { type: 'string', description: 'comma-separated label names' }, milestones: { type: 'string' },
    owner: { type: 'string', description: 'only repositories of this owner' }, team: { type: 'string', description: 'with owner (an org): only this team\'s repositories' },
    assigned: { type: 'boolean', description: 'assigned to the service account' }, created: { type: 'boolean', description: 'created by the service account' }, mentioned: { type: 'boolean' }, review_requested: { type: 'boolean' },
    since: S.since, before: S.before, ...PAGE,
  }, [], async (p) => listOf(['repos', 'issues', 'search'], p, {
    q: str(p, 'q'), state: oneOf(p, 'state', ['open', 'closed', 'all']), type: oneOf(p, 'type', ISSUE_TYPES), labels: str(p, 'labels', 500), milestones: str(p, 'milestones', 500),
    owner: optName(p, 'owner'), team: p.team ? v.segment(p.team, 'team', 100) : undefined, assigned: bool(p, 'assigned'), created: bool(p, 'created'), mentioned: bool(p, 'mentioned'),
    review_requested: bool(p, 'review_requested'), since: date(p, 'since'), before: date(p, 'before'),
  }));
  add({ name: 'gitea.getIssueComments' }, 'Comments on an issue or pull request.', { ...REPO, index: S.index, since: S.since, before: S.before }, [...ROR, 'index'], async (p) => {
    const r = await g([...R(p), 'issues', one(v.int(req(p, 'index'), 'index')), 'comments'], { since: date(p, 'since'), before: date(p, 'before') });
    return { count: (r.data || []).length, items: redact(r.data || []) };
  });
  add({ name: 'gitea.getIssueTimeline' }, 'Timeline events on an issue (labeled, assigned, closed, referenced, comments …).', { ...REPO, index: S.index, since: S.since, before: S.before, ...PAGE }, [...ROR, 'index'], async (p) => listOf([...R(p), 'issues', one(v.int(req(p, 'index'), 'index')), 'timeline'], p, { since: date(p, 'since'), before: date(p, 'before') }));
  add({ name: 'gitea.getIssueReactions' }, 'List the reactions on an issue or pull request description.', { ...REPO, index: S.index, ...PAGE }, [...ROR, 'index'], async (p) => listOf([...R(p), 'issues', one(v.int(req(p, 'index'), 'index')), 'reactions'], p));
  add({ name: 'gitea.getCommentReactions' }, 'List the reactions on an issue or PR comment.', { ...REPO, comment_id: { type: 'integer', description: 'comment id' } }, [...ROR, 'comment_id'], async (p) => {
    const r = await g([...R(p), 'issues', 'comments', one(v.int(req(p, 'comment_id'), 'comment_id')), 'reactions']);
    return { count: (r.data || []).length, items: redact(r.data || []) };
  });
  const attachmentsPath = (p) => {
    if (p.comment_id !== undefined && p.comment_id !== null && p.comment_id !== '') return [...R(p), 'issues', 'comments', one(v.int(p.comment_id, 'comment_id')), 'assets'];
    if (p.index === undefined || p.index === null || p.index === '') throw bad('index or comment_id is required');
    return [...R(p), 'issues', one(v.int(p.index, 'index')), 'assets'];
  };
  add({ name: 'gitea.getIssueAttachments' }, 'List the attachments of an issue, PR or comment with filename, size and download URL.', { ...REPO, index: S.index, comment_id: { type: 'integer', description: 'comment id (instead of index) for comment attachments' } }, ROR, async (p) => {
    const r = await g(attachmentsPath(p));
    return { count: (r.data || []).length, items: redact(r.data || []) };
  });
  add({ name: 'gitea.downloadIssueAttachment' }, 'Get the content (size-capped, base64 + text for text files) or a download link of an issue/comment attachment, so the agent can read logs and screenshots attached to issues.', { ...REPO, index: S.index, comment_id: { type: 'integer' }, attachment_id: { type: 'integer', description: 'attachment id (from getIssueAttachments)' } }, [...ROR, 'attachment_id'], async (p) => {
    const meta = (await g([...attachmentsPath(p), one(v.int(req(p, 'attachment_id'), 'attachment_id'))])).data;
    return binaryFromAttachment(meta);
  });
  add({ name: 'gitea.getIssueDependencies' }, 'List the issues that block, or are blocked by, a given issue.', { ...REPO, index: S.index }, [...ROR, 'index'], async (p) => {
    const ix = one(v.int(req(p, 'index'), 'index'));
    const [dep, blk] = await Promise.all([g([...R(p), 'issues', ix, 'dependencies']), g([...R(p), 'issues', ix, 'blocks'])]);
    const brief = (i) => ({ number: i.number, title: i.title, state: i.state, repository: i.repository && i.repository.full_name, html_url: i.html_url });
    return { depends_on: (dep.data || []).map(brief), blocks: (blk.data || []).map(brief) };
  });
  add({ name: 'gitea.getIssueTemplates' }, 'List the issue templates and their fields defined in a repository.', REPO, ROR, async (p) => {
    const r = await g([...R(p), 'issue_templates']);
    return { count: (r.data || []).length, items: r.data || [] };
  });
  add({ name: 'gitea.getPinnedIssues' }, 'List the pinned issues and pull requests of a repository.', REPO, ROR, async (p) => {
    const [iss, pr] = await Promise.all([g([...R(p), 'issues', 'pinned']), g([...R(p), 'pulls', 'pinned'])]);
    return { issues: redact(iss.data || []), pull_requests: redact(pr.data || []) };
  });
  add({ name: 'gitea.getTrackedTimes' }, 'List the time entries tracked on an issue, or across a repository, with user, duration and date.', { ...REPO, index: { ...S.index, description: 'issue number (omit = whole repository)' }, user: S.username, since: S.since, before: S.before, ...PAGE }, ROR, async (p) => {
    const ix = optInt(p, 'index');
    const r = await listOf(ix ? [...R(p), 'issues', one(ix), 'times'] : [...R(p), 'times'], p, { user: optName(p, 'user'), since: date(p, 'since'), before: date(p, 'before') });
    r.total_seconds = r.items.reduce((a, b) => a + (b.time || 0), 0);
    return r;
  });
  add({ name: 'gitea.getLabels' }, 'Labels defined in a repo.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'labels'], p));
  add({ name: 'gitea.getMilestones' }, 'Milestones in a repo (state, open/closed issue counts, due date).', { ...REPO, state: S.state, name: { type: 'string', description: 'filter by name' }, ...PAGE }, ROR, async (p) => listOf([...R(p), 'milestones'], p, { state: oneOf(p, 'state', ['open', 'closed', 'all']), name: str(p, 'name') }));

  // ═══ Pull requests ════════════════════════════════════════════════════════════════════════════════════════════════
  const PR_SORT = ['oldest', 'recentupdate', 'recentclose', 'leastupdate', 'mostcomment', 'leastcomment', 'priority'];
  add({ name: 'gitea.getPullRequests' }, 'List pull requests (filter by state, milestone, labels, poster; sort).', { ...REPO, state: S.state, sort: { type: 'string', enum: PR_SORT }, milestone: { type: 'integer', description: 'milestone id' }, labels: { type: 'array', items: { type: 'integer' }, description: 'label ids' }, poster: S.username, ...PAGE }, ROR, async (p) => {
    if (p.labels !== undefined && (!Array.isArray(p.labels) || p.labels.length > 20)) throw bad('labels must be an array of up to 20 label ids');
    return listOf([...R(p), 'pulls'], p, { state: oneOf(p, 'state', ['open', 'closed', 'all']), sort: oneOf(p, 'sort', PR_SORT), milestone: optInt(p, 'milestone'), labels: (p.labels || []).map((x) => v.int(x, 'labels[]')), poster: optName(p, 'poster') });
  });
  add({ name: 'gitea.getPullRequest' }, 'Fetch a single pull request (head/base, mergeable, merged, reviewers).', { ...REPO, index: S.index }, [...ROR, 'index'], async (p) => one1([...R(p), 'pulls', one(v.int(req(p, 'index'), 'index'))]));
  add({ name: 'gitea.getPullFiles' }, 'Files changed in a pull request (status, additions, deletions).', { ...REPO, index: S.index, ...PAGE }, [...ROR, 'index'], async (p) => listOf([...R(p), 'pulls', one(v.int(req(p, 'index'), 'index')), 'files'], p));
  add({ name: 'gitea.getPullCommits' }, 'Commits included in a pull request.', { ...REPO, index: S.index, ...PAGE }, [...ROR, 'index'], async (p) => listOf([...R(p), 'pulls', one(v.int(req(p, 'index'), 'index')), 'commits'], p, { files: false, verification: false }));
  add({ name: 'gitea.getPullReviews' }, 'Reviews on a pull request (state, reviewer, body, comment count).', { ...REPO, index: S.index, ...PAGE }, [...ROR, 'index'], async (p) => listOf([...R(p), 'pulls', one(v.int(req(p, 'index'), 'index')), 'reviews'], p));
  add({ name: 'gitea.getPullReviewComments' }, 'List the inline comments of a specific PR review: file, line, body and resolved state.', { ...REPO, index: S.index, review_id: { type: 'integer', description: 'review id (from getPullReviews)' } }, [...ROR, 'index', 'review_id'], async (p) => {
    const r = await g([...R(p), 'pulls', one(v.int(req(p, 'index'), 'index')), 'reviews', one(v.int(req(p, 'review_id'), 'review_id')), 'comments']);
    return { count: (r.data || []).length, items: redact(r.data || []) };
  });
  add({ name: 'gitea.getPullRequestDiff' }, 'Get the full unified diff or patch of a pull request, size-capped (1 MB), for code review.', { ...REPO, index: S.index, type: { type: 'string', enum: ['diff', 'patch'] } }, [...ROR, 'index'], async (p) => {
    const t = oneOf(p, 'type', ['diff', 'patch']) || 'diff';
    const r = await text([...R(p), 'pulls', one(`${v.int(req(p, 'index'), 'index')}.${t}`)]);
    return { type: t, bytes: r.bytes, truncated: r.truncated, [t]: r.text };
  });

  // ═══ Releases / wiki / packages / projects ════════════════════════════════════════════════════════════════════════
  add({ name: 'gitea.getReleases' }, 'List releases for a repo (drafts and pre-releases can be filtered).', { ...REPO, draft: { type: 'boolean' }, pre_release: { type: 'boolean' }, ...PAGE }, ROR, async (p) => listOf([...R(p), 'releases'], p, { draft: bool(p, 'draft'), 'pre-release': bool(p, 'pre_release') }));
  add({ name: 'gitea.getRelease' }, 'Fetch a single release by id (notes, tag, assets).', { ...REPO, release_id: { type: 'integer', description: 'release id' } }, [...ROR, 'release_id'], async (p) => one1([...R(p), 'releases', one(v.int(req(p, 'release_id'), 'release_id'))]));
  add({ name: 'gitea.getReleaseAssets' }, 'List the downloadable assets of a release with size and download count.', { ...REPO, release_id: { type: 'integer' } }, [...ROR, 'release_id'], async (p) => {
    const r = await g([...R(p), 'releases', one(v.int(req(p, 'release_id'), 'release_id')), 'assets']);
    return { count: (r.data || []).length, items: redact(r.data || []) };
  });
  add({ name: 'gitea.downloadReleaseAsset' }, 'Get the content (size-capped, base64 + text for text files) or a download link of a release asset.', { ...REPO, release_id: { type: 'integer' }, asset_id: { type: 'integer', description: 'asset id (from getReleaseAssets)' } }, [...ROR, 'release_id', 'asset_id'], async (p) => {
    const meta = (await g([...R(p), 'releases', one(v.int(req(p, 'release_id'), 'release_id')), 'assets', one(v.int(req(p, 'asset_id'), 'asset_id'))])).data;
    return binaryFromAttachment(meta);
  });
  add({ name: 'gitea.getWikiPages' }, 'List wiki pages for a repo.', { ...REPO, ...PAGE }, ROR, async (p) => listOf([...R(p), 'wiki', 'pages'], p));
  add({ name: 'gitea.getWikiPage' }, 'Get a single wiki page with its full Markdown content, last commit and author.', { ...REPO, page_name: { type: 'string', description: 'page name (from getWikiPages, e.g. Home)' } }, [...ROR, 'page_name'], async (p) => {
    const d = redact((await g([...R(p), 'wiki', 'page', one(v.segment(req(p, 'page_name'), 'page_name'))])).data) || {};
    if (d.content_base64) { d.content = Buffer.from(d.content_base64, 'base64').toString('utf8'); delete d.content_base64; }
    return d;
  });
  add({ name: 'gitea.getWikiRevisions' }, 'List the revision history of a wiki page.', { ...REPO, page_name: { type: 'string' }, page: S.page }, [...ROR, 'page_name'], async (p) => {
    const d = (await g([...R(p), 'wiki', 'revisions', one(v.segment(req(p, 'page_name'), 'page_name'))], { page: pg({ page: p.page }).page })).data || {};
    return { count: d.count, commits: redact(d.commits || []) };
  });
  const PKG_TYPES = ['alpine', 'arch', 'cargo', 'chef', 'composer', 'conan', 'conda', 'container', 'cran', 'debian', 'generic', 'go', 'helm', 'maven', 'npm', 'nuget', 'pub', 'pypi', 'rpm', 'rubygems', 'swift', 'terraform', 'vagrant'];
  add({ name: 'gitea.getPackages' }, 'List packages (container, npm, maven, pypi, generic, etc.) of a user or organization, filtered by type or name.', { owner: S.owner, type: { type: 'string', enum: PKG_TYPES }, q: { type: 'string', description: 'name filter' }, ...PAGE }, ['owner'], async (p) => listOf(['packages', one(v.name(req(p, 'owner'), 'owner'))], p, { type: oneOf(p, 'type', PKG_TYPES), q: str(p, 'q') }));
  add({ name: 'gitea.getPackageVersions' }, 'List the versions of a package with creation dates and download counts.', { owner: S.owner, type: { type: 'string', enum: PKG_TYPES }, name: { type: 'string', description: 'package name' }, ...PAGE }, ['owner', 'type', 'name'], async (p) => listOf(['packages', one(v.name(req(p, 'owner'), 'owner')), one(v.enumOf(p.type, 'type', PKG_TYPES)), one(v.segment(req(p, 'name'), 'name'))], p));
  add({ name: 'gitea.getPackageFiles' }, 'List the files of a package version with size and hashes.', { owner: S.owner, type: { type: 'string', enum: PKG_TYPES }, name: { type: 'string' }, version: { type: 'string' } }, ['owner', 'type', 'name', 'version'], async (p) => {
    const r = await g(['packages', one(v.name(req(p, 'owner'), 'owner')), one(v.enumOf(p.type, 'type', PKG_TYPES)), one(v.segment(req(p, 'name'), 'name')), one(v.segment(req(p, 'version'), 'version', 100)), 'files']);
    return { count: (r.data || []).length, items: r.data || [] };
  });
  add({ name: 'gitea.getProjects' }, 'List the project boards of a repository, organization or user and (with include_cards) their columns and the issues on each column.', {
    owner: S.owner, repo: { ...S.repo, description: 'repository name — with owner for repository projects' }, org: { ...S.org, description: 'organization projects' },
    username: { ...S.username, description: 'another user\'s projects (omit all scope fields = the service account\'s own projects)' },
    state: S.state, include_cards: { type: 'boolean', description: 'also list columns and their issues (first 10 projects, 20 columns, 50 issues each)' }, ...PAGE,
  }, [], async (p) => {
    let base;
    if (p.org) base = ['orgs', one(v.name(p.org, 'org')), 'projects'];
    else if (p.owner || p.repo) base = [...R(p), 'projects'];
    else if (p.username) base = ['users', one(v.name(p.username, 'username')), 'projects'];
    else base = ['user', 'projects'];
    const r = await listOf(base, p, { state: oneOf(p, 'state', ['open', 'closed', 'all']) });
    if (bool(p, 'include_cards') !== true) return r;
    if (p.username) { r.columns_note = 'columns of another user\'s projects are not exposed by the Gitea API'; return r; }
    for (const proj of r.items.slice(0, 10)) {
      const pid = one(v.int(proj.id, 'project_id'));
      try {
        const cols = (await g([...base, pid, 'columns'], { limit: 20 })).data || [];
        proj.columns = [];
        for (const c of cols.slice(0, 20)) {
          const iss = (await g([...base, pid, 'columns', one(v.int(c.id, 'column_id')), 'issues'], { limit: 50 })).data || [];
          proj.columns.push({ ...redact(c), issues: iss.map((i) => ({ number: i.number, title: i.title, state: i.state, html_url: i.html_url })) });
        }
      } catch (e) { proj.columns_error = e.message; }
    }
    return r;
  });

  // ═══ Notifications ════════════════════════════════════════════════════════════════════════════════════════════════
  add({ name: 'gitea.getNotifications' }, 'Notification threads for the current user (service account).', { all: { type: 'boolean', description: 'include read ones' }, status_types: { type: 'array', items: { type: 'string', enum: ['unread', 'read', 'pinned'] } }, subject_type: { type: 'array', items: { type: 'string', enum: ['issue', 'pull', 'commit', 'repository'] } }, since: S.since, before: S.before, ...PAGE }, [], async (p) => {
    const st = p.status_types === undefined ? undefined : (Array.isArray(p.status_types) ? p.status_types.map((x) => v.enumOf(x, 'status_types[]', ['unread', 'read', 'pinned'])) : (() => { throw bad('status_types must be an array'); })());
    const sj = p.subject_type === undefined ? undefined : (Array.isArray(p.subject_type) ? p.subject_type.map((x) => v.enumOf(x, 'subject_type[]', ['issue', 'pull', 'commit', 'repository'])) : (() => { throw bad('subject_type must be an array'); })());
    return listOf(['notifications'], p, { all: bool(p, 'all'), 'status-types': st, 'subject-type': sj, since: date(p, 'since'), before: date(p, 'before') });
  });
  add({ name: 'gitea.getNotificationCount' }, 'Get the number of unread notifications of the current user, cheaply, without loading the items.', {}, [], async () => (await g(['notifications', 'new'])).data);
  add({ name: 'gitea.getNotificationThread' }, 'Get one notification thread with its subject and read state.', { thread_id: { type: 'integer', description: 'notification thread id' } }, ['thread_id'], async (p) => one1(['notifications', 'threads', one(v.int(req(p, 'thread_id'), 'thread_id'))]));

  // ═══ Actions (CI) ═════════════════════════════════════════════════════════════════════════════════════════════════
  const RUN_STATUS = ['pending', 'queued', 'in_progress', 'failure', 'success', 'skipped', 'cancelled', 'waiting', 'blocked', 'unknown', 'completed'];
  add({ name: 'gitea.getWorkflowRuns' }, 'List Gitea Actions workflow runs of a repository, filtered by status, branch, event, actor or head SHA. Use it to check CI health and find failing runs.', { ...REPO, status: { type: 'string', enum: RUN_STATUS }, branch: { type: 'string' }, event: { type: 'string', description: 'e.g. push, pull_request, schedule, workflow_dispatch' }, actor: S.username, head_sha: S.sha, ...PAGE }, ROR, async (p) => {
    return listOf([...R(p), 'actions', 'runs'], p, { status: oneOf(p, 'status', RUN_STATUS), branch: p.branch ? v.ref(p.branch, 'branch') : undefined, event: p.event ? v.segment(p.event, 'event', 40) : undefined, actor: optName(p, 'actor'), head_sha: p.head_sha ? v.sha(p.head_sha, 'head_sha') : undefined });
  });
  add({ name: 'gitea.getWorkflowRun' }, 'Get one workflow run in full: status, conclusion, trigger event, commit, timing and URL.', { ...REPO, run_id: { type: 'integer', description: 'run id (from getWorkflowRuns)' } }, [...ROR, 'run_id'], async (p) => one1([...R(p), 'actions', 'runs', one(v.int(req(p, 'run_id'), 'run_id'))]));
  add({ name: 'gitea.getWorkflowJobs' }, 'List the jobs and steps of a workflow run with status, runner and timing. Use it to find which job or step failed.', { ...REPO, run_id: { type: 'integer' }, status: { type: 'string', enum: RUN_STATUS }, ...PAGE }, [...ROR, 'run_id'], async (p) => listOf([...R(p), 'actions', 'runs', one(v.int(req(p, 'run_id'), 'run_id')), 'jobs'], p, { status: oneOf(p, 'status', RUN_STATUS) }));
  add({ name: 'gitea.getWorkflowJobLogs' }, 'Fetch the plain-text log of a workflow job, with optional tail or line-range limits (1 MB cap). Use it to diagnose CI failures.', { ...REPO, job_id: { type: 'integer', description: 'job id (from getWorkflowJobs)' }, tail: { type: 'integer', description: 'only the last N lines (1..5000)' }, from_line: { type: 'integer' }, to_line: { type: 'integer' } }, [...ROR, 'job_id'], async (p) => {
    const r = await text([...R(p), 'actions', 'jobs', one(v.int(req(p, 'job_id'), 'job_id')), 'logs'], undefined, 8 * 1024 * 1024);
    let lines = r.text.split('\n');
    const totalLines = lines.length;
    if (p.tail !== undefined) {
      const n = Number(p.tail);
      if (!Number.isInteger(n) || n < 1 || n > 5000) throw bad('tail must be 1..5000');
      lines = lines.slice(-n);
    } else if (p.from_line !== undefined || p.to_line !== undefined) {
      const a = p.from_line === undefined ? 1 : Number(p.from_line);
      const b = p.to_line === undefined ? totalLines : Number(p.to_line);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a) throw bad('from_line / to_line must be integers with 1 ≤ from_line ≤ to_line');
      lines = lines.slice(a - 1, b);
    }
    let log = lines.join('\n');
    const capped = Buffer.byteLength(log) > 1024 * 1024;
    if (capped) log = log.slice(-1024 * 1024);
    return { job_id: Number(p.job_id), bytes: r.bytes, total_lines: totalLines, returned_lines: lines.length, truncated: r.truncated || capped, log };
  });
  add({ name: 'gitea.getWorkflows' }, 'List the workflow definitions of a repository (name, path, state) so a specific workflow can be targeted.', REPO, ROR, async (p) => redact((await g([...R(p), 'actions', 'workflows'])).data));
  add({ name: 'gitea.getWorkflowArtifacts' }, 'List the build artifacts of a workflow run or of the whole repository: name, size, expiry.', { ...REPO, run_id: { type: 'integer', description: 'optional run id' }, name: { type: 'string', description: 'artifact name filter' } }, ROR, async (p) => {
    const run = optInt(p, 'run_id');
    return redact((await g(run ? [...R(p), 'actions', 'runs', one(run), 'artifacts'] : [...R(p), 'actions', 'artifacts'], { name: str(p, 'name') })).data);
  });
  add({ name: 'gitea.downloadArtifact' }, 'Get the content of a build artifact (zip, size-capped, base64) or a download link, so the agent can inspect test reports and build output.', { ...REPO, artifact_id: { type: 'integer' } }, [...ROR, 'artifact_id'], async (p) => {
    const id = v.int(req(p, 'artifact_id'), 'artifact_id');
    const meta = redact((await g([...R(p), 'actions', 'artifacts', one(id)])).data) || {};
    const out = { id: meta.id, name: meta.name, size_in_bytes: meta.size_in_bytes, expired: meta.expired, archive_download_url: meta.archive_download_url };
    if (meta.expired) return { ...out, content_included: false, reason: 'expired' };
    if (meta.size_in_bytes > maxInline) return { ...out, content_included: false, reason: `larger than ${maxInline} bytes — use archive_download_url` };
    const b = await api.getBinary(path(...R(p), 'actions', 'artifacts', one(id), 'zip'), { cap: maxInline });
    if (b.base64 === undefined) return { ...out, content_included: false, reason: b.too_large ? 'too large' : 'stored on another host — use the link', link: b.link };
    return { ...out, content_included: true, content_type: b.content_type, bytes: b.bytes, content_base64: b.base64 };
  });
  const actionsScope = (p, tail) => {
    if (p.org) return ['orgs', one(v.name(p.org, 'org')), 'actions', ...tail];
    if (p.owner || p.repo) return [...R(p), 'actions', ...tail];
    return null;
  };
  add({ name: 'gitea.getActionsRunners' }, 'List the Actions runners available to a repository, organization or the current user: name, status, labels, busy flag.', { owner: S.owner, repo: S.repo, org: S.org }, [], async (p) => redact((await g(actionsScope(p, ['runners']) || ['user', 'actions', 'runners'])).data));
  add({ name: 'gitea.getActionsSecretNames' }, 'List the names and creation dates of Actions secrets of a repository or organization. Secret values are never returned.', { owner: S.owner, repo: S.repo, org: S.org, ...PAGE }, [], async (p) => {
    const sc = actionsScope(p, ['secrets']);
    if (!sc) throw bad('owner + repo, or org, is required');
    const r = await listOf(sc, p);
    r.items = r.items.map((s) => ({ name: s.name, description: s.description, created_at: s.created_at || s.created }));
    return r;
  });
  add({ name: 'gitea.getActionsVariables' }, 'List the Actions variables of a repository or organization with their values, or get one by name.', { owner: S.owner, repo: S.repo, org: S.org, name: { type: 'string', description: 'variable name (optional)' }, ...PAGE }, [], async (p) => {
    if (p.name) {
      const sc = actionsScope(p, ['variables', one(v.segment(p.name, 'name', 100))]);
      if (!sc) throw bad('owner + repo, or org, is required');
      return one1(sc);
    }
    const sc = actionsScope(p, ['variables']);
    if (!sc) throw bad('owner + repo, or org, is required');
    return listOf(sc, p);
  });

  return T;
}

module.exports = { tools, redact, SECRET_KEYS };
