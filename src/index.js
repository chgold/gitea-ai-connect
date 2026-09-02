const express = require('express');
const fetch = require('node-fetch');

/**
 * Gitea sidecar. Auth: user access token from Settings → Applications →
 * Manage Access Tokens (Authorization: token <token>). Historical Gitea
 * convention — NOT Bearer. Forgejo speaks the same v1 API and works with
 * this same sidecar (just point GITEA_BASE_URL at your Forgejo instance).
 *
 * Coverage: 30 read tools — repos (5), issues (5), pull requests (5),
 * users/orgs (4), commits/branches (3), releases/wikis (3), labels/
 * milestones/notifications (3), search + emoji (2). Combined with Pro (25) = 55.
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
      Authorization: authHeader(),
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_e) { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(json?.message || text || `Gitea ${res.status}`);
    err.statusCode = res.status;
    err.code = 'gitea_error';
    throw err;
  }
  return json;
}
function qs(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) v.forEach(item => q.append(k, item));
    else q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

const tools = [
  // ── Repos (5) ─────────────────────────────────────────────────────
  {
    name: 'gitea.getRepos',
    description: 'List repositories owned by the current user.',
    input_schema: {
      type: 'object',
      properties: {
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/user/repos${qs(p)}`),
  },
  {
    name: 'gitea.getRepo',
    description: 'Fetch a repository by owner/repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}`),
  },
  {
    name: 'gitea.searchRepos',
    description: 'Search repositories.',
    input_schema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        topic: { type: 'boolean' },
        includeDesc: { type: 'boolean' },
        uid: { type: 'integer' },
        starredBy: { type: 'integer' },
        private: { type: 'boolean' },
        template: { type: 'boolean' },
        archived: { type: 'boolean' },
        mode: { type: 'string', description: 'fork | source | mirror | collaborative' },
        sort: { type: 'string' },
        order: { type: 'string' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/search${qs(p)}`),
  },
  {
    name: 'gitea.getRepoBranches',
    description: 'List branches in a repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/branches${qs({ page: p.page, limit: p.limit })}`),
  },
  {
    name: 'gitea.getRepoTopics',
    description: 'Topics attached to a repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/topics`),
  },

  // ── Issues (5) ────────────────────────────────────────────────────
  {
    name: 'gitea.getIssues',
    description: 'List issues in a repository.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', description: 'open | closed | all' },
        labels: { type: 'string' },
        milestones: { type: 'string' },
        assignee: { type: 'string' },
        creator: { type: 'string' },
        type: { type: 'string', description: 'issues | pulls' },
        q: { type: 'string' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/issues${qs({ ...p, owner: undefined, repo: undefined })}`),
  },
  {
    name: 'gitea.getIssue',
    description: 'Fetch a single issue.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        index: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/issues/${p.index}`),
  },
  {
    name: 'gitea.searchIssues',
    description: 'Search issues across the instance the token can see.',
    input_schema: {
      type: 'object',
      properties: {
        state: { type: 'string' },
        labels: { type: 'string' },
        milestones: { type: 'string' },
        q: { type: 'string' },
        priority_repo_id: { type: 'integer' },
        type: { type: 'string' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/issues/search${qs(p)}`),
  },
  {
    name: 'gitea.getIssueComments',
    description: 'Comments on an issue.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        index: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/issues/${p.index}/comments`),
  },
  {
    name: 'gitea.getIssueTimeline',
    description: 'Timeline events on an issue (labeled, assigned, closed, ...).',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        index: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/issues/${p.index}/timeline`),
  },

  // ── Pull Requests (5) ────────────────────────────────────────────
  {
    name: 'gitea.getPullRequests',
    description: 'List pull requests.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string' },
        sort: { type: 'string' },
        milestone: { type: 'integer' },
        labels: { type: 'array', items: { type: 'string' } },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/pulls${qs({ ...p, owner: undefined, repo: undefined })}`),
  },
  {
    name: 'gitea.getPullRequest',
    description: 'Fetch a single pull request.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        index: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/pulls/${p.index}`),
  },
  {
    name: 'gitea.getPullFiles',
    description: 'Files changed in a pull request.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        index: { type: 'integer' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/pulls/${p.index}/files${qs({ page: p.page, limit: p.limit })}`),
  },
  {
    name: 'gitea.getPullCommits',
    description: 'Commits included in a pull request.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        index: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/pulls/${p.index}/commits`),
  },
  {
    name: 'gitea.getPullReviews',
    description: 'Reviews on a pull request.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'index'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        index: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/pulls/${p.index}/reviews`),
  },

  // ── Users / Orgs (4) ──────────────────────────────────────────────
  {
    name: 'gitea.getMe',
    description: 'Profile of the token owner.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => gt('/user'),
  },
  {
    name: 'gitea.getUser',
    description: 'Fetch a user by username.',
    input_schema: {
      type: 'object', required: ['username'],
      properties: { username: { type: 'string' } },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/users/${encodeURIComponent(p.username)}`),
  },
  {
    name: 'gitea.getOrgs',
    description: 'Organizations the user belongs to.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => gt('/user/orgs'),
  },
  {
    name: 'gitea.getOrgMembers',
    description: 'List members of an organization.',
    input_schema: {
      type: 'object', required: ['org'],
      properties: { org: { type: 'string' } },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/orgs/${p.org}/members`),
  },

  // ── Commits / Branches (3) ────────────────────────────────────────
  {
    name: 'gitea.getCommits',
    description: 'Commit history for a repo/branch.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        sha: { type: 'string' },
        path: { type: 'string' },
        stat: { type: 'boolean' },
        verification: { type: 'boolean' },
        files: { type: 'boolean' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/commits${qs({ ...p, owner: undefined, repo: undefined })}`),
  },
  {
    name: 'gitea.getCommit',
    description: 'Fetch a single commit (with stats + files if requested).',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'sha'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        sha: { type: 'string' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/git/commits/${p.sha}`),
  },
  {
    name: 'gitea.getBranch',
    description: 'Fetch a branch by name.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'branch'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/branches/${encodeURIComponent(p.branch)}`),
  },

  // ── Releases / Wikis (3) ──────────────────────────────────────────
  {
    name: 'gitea.getReleases',
    description: 'List releases for a repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        draft: { type: 'boolean' },
        prerelease: { type: 'boolean' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/releases${qs({ ...p, owner: undefined, repo: undefined })}`),
  },
  {
    name: 'gitea.getRelease',
    description: 'Fetch a single release by id.',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'id'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        id: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/releases/${p.id}`),
  },
  {
    name: 'gitea.getWikiPages',
    description: 'List wiki pages for a repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/wiki/pages${qs({ page: p.page, limit: p.limit })}`),
  },

  // ── Labels / Milestones / Notifications (3) ───────────────────────
  {
    name: 'gitea.getLabels',
    description: 'Labels defined in a repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/labels${qs({ page: p.page, limit: p.limit })}`),
  },
  {
    name: 'gitea.getMilestones',
    description: 'Milestones in a repo.',
    input_schema: {
      type: 'object', required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string' },
        name: { type: 'string' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/milestones${qs({ ...p, owner: undefined, repo: undefined })}`),
  },
  {
    name: 'gitea.getNotifications',
    description: 'Notification threads for the current user.',
    input_schema: {
      type: 'object',
      properties: {
        all: { type: 'boolean' },
        status_types: { type: 'array', items: { type: 'string' } },
        subject_type: { type: 'array', items: { type: 'string' } },
        since: { type: 'string' },
        before: { type: 'string' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/notifications${qs(p)}`),
  },

  // ── Search / Files (2) ────────────────────────────────────────────
  {
    name: 'gitea.searchUsers',
    description: 'Search users by keyword.',
    input_schema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        uid: { type: 'integer' },
        page: { type: 'integer' },
        limit: { type: 'integer' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/users/search${qs(p)}`),
  },
  {
    name: 'gitea.getFileContents',
    description: 'Read file contents at a path in a repo (returns base64 for binary).',
    input_schema: {
      type: 'object', required: ['owner', 'repo', 'filepath'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        filepath: { type: 'string' },
        ref: { type: 'string' },
      },
    },
    required_scope: 'read',
    handler: async (p) => gt(`/repos/${p.owner}/${p.repo}/contents/${encodeURIComponent(p.filepath)}${qs({ ref: p.ref })}`),
  },
];

function loadPro() {
  try {
    const Pro = require('gitea-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ gt, qs, baseUrl, authHeader }) : (Array.isArray(Pro) ? Pro : []);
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
  app.use(express.json({ limit: '5mb' }));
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
module.exports = { createApp, gt, qs, tools };
