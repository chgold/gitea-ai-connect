'use strict';
// node --test test/   — unit tests against a fake Gitea (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/gitea.js
const test = require('node:test');
const assert = require('node:assert');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { createClient, path, v } = require('../src/services/giteaApi');
const { fakeUpstream, testUsers, listen, token, call } = require('./helpers');

const SWAGGER_28 = { paths: { '/repos/{owner}/{repo}': { get: {} }, '/repos/search': { get: {} } } };
const SWAGGER_CODE = { paths: { ...SWAGGER_28.paths, '/repos/{owner}/{repo}/code/search': { get: { parameters: [{ in: 'query', name: 'keyword' }] } } } };

function routes(swagger) {
  return (method, url) => {
    if (url === '/swagger.v1.json') return [200, swagger];
    if (url.startsWith('/api/v1/repos/acme/web/hooks')) return [200, [{ id: 1, type: 'gitea', config: { url: 'https://ci.example/hook', content_type: 'json', secret: 'S3CRET' }, authorization_header: 'Bearer abc', active: true }]];
    if (url.startsWith('/api/v1/repos/acme/web/push_mirrors')) return [200, [{ remote_name: 'm', remote_address: 'https://bob:hunter2@mirror.example/acme/web.git', interval: '8h0m0s' }]];
    if (url.startsWith('/api/v1/repos/acme/web/actions/secrets')) return [200, [{ name: 'DEPLOY_KEY', data: 'super-secret-value', created_at: '2026-12-01T00:00:00Z' }]];
    if (url.startsWith('/api/v1/repos/acme/web/actions/runs?')) return [200, { workflow_runs: [{ id: 7, status: 'failure' }], total_count: 1 }];
    if (url.startsWith('/api/v1/repos/acme/web/code/search')) return [200, [{ filename: 'a.js' }]];
    if (url.startsWith('/api/v1/repos/acme/web/contents/')) return [200, { name: 'x', path: 'x', type: 'file', encoding: 'base64', content: Buffer.from('hello world').toString('base64') }];
    if (url.startsWith('/api/v1/repos/acme/web/issues?')) return [200, [{ number: 1, title: 'Bug' }]];
    return [200, {}];
  };
}

async function setup(swagger = SWAGGER_28) {
  const up = await fakeUpstream(routes(swagger));
  const app = createApp({ upstreamEnv: { GITEA_URL: up.url, GITEA_TOKEN: 'svc-token' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app);
  const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}

test('manifest: 99 read-only tools; searchCode hidden without a code-search API (Gitea 28.x) and 424 if called', async () => {
  const t = await setup();
  try {
    const m = await (await fetch(`${t.s.base}/api/ai-connect/manifest`)).json();
    assert.equal(m.tools.length, 98);
    assert.ok(m.tools.every((x) => x.required_scope === 'read'));
    assert.ok(!m.tools.some((x) => x.name === 'gitea.searchCode'));
    const r = await call(t.s.base, 'gitea.searchCode', t.tok, { owner: 'acme', repo: 'web', q: 'x' });
    assert.equal(r.status, 424);
  } finally { t.close(); }
});

test('manifest: searchCode offered when the server has the API, query key taken from the OpenAPI document', async () => {
  const t = await setup(SWAGGER_CODE);
  try {
    const m = await (await fetch(`${t.s.base}/api/ai-connect/manifest`)).json();
    assert.equal(m.tools.length, 99);
    const r = await call(t.s.base, 'gitea.searchCode', t.tok, { owner: 'acme', repo: 'web', q: 'needle' });
    assert.equal(r.status, 200);
    assert.ok(t.up.seen.some((x) => x.url.startsWith('/api/v1/repos/acme/web/code/search?') && x.url.includes('keyword=needle')));
  } finally { t.close(); }
});

test('no Bearer token → 401; service token is sent upstream as "token …" only', async () => {
  const t = await setup();
  try {
    assert.equal((await call(t.s.base, 'gitea.getMe', null, {})).status, 401);
    const r = await call(t.s.base, 'gitea.getMe', t.tok, {});
    assert.equal(r.status, 200);
    const seen = t.up.seen.find((x) => x.url === '/api/v1/user');
    assert.equal(seen.headers.authorization, 'token svc-token');
  } finally { t.close(); }
});

test('path injection refused with 422 BEFORE any upstream request (owner / repo / ids / refs / file paths / names)', async () => {
  const t = await setup();
  const cases = [
    ['gitea.getRepo', { owner: '../admin', repo: 'users' }],
    ['gitea.getRepo', { owner: '..', repo: 'x' }],
    ['gitea.getRepo', { owner: 'acme', repo: '..' }],
    ['gitea.getRepo', { owner: '%2e%2e', repo: 'x' }],
    ['gitea.getRepo', { owner: 'acme/../../admin', repo: 'x' }],
    ['gitea.getRepo', { owner: 'acme', repo: 'web?x=1' }],
    ['gitea.getRepo', { owner: 'acme', repo: 'web#x' }],
    ['gitea.getUser', { username: '../../admin/users' }],
    ['gitea.getIssue', { owner: 'acme', repo: 'web', index: '1/../../../admin' }],
    ['gitea.getIssue', { owner: 'acme', repo: 'web', index: -1 }],
    ['gitea.getIssue', { owner: 'acme', repo: 'web', index: 1.5 }],
    ['gitea.getBranch', { owner: 'acme', repo: 'web', branch: 'main/../../../admin' }],
    ['gitea.getBranch', { owner: 'acme', repo: 'web', branch: '../x' }],
    ['gitea.getBranch', { owner: 'acme', repo: 'web', branch: 'a/.hidden' }],
    ['gitea.getCommit', { owner: 'acme', repo: 'web', sha: 'HEAD~1' }],
    ['gitea.getCommitDiff', { owner: 'acme', repo: 'web', sha: 'abc/../../x' }],
    ['gitea.getFileContents', { owner: 'acme', repo: 'web', filepath: '../../../admin/users' }],
    ['gitea.getFileContents', { owner: 'acme', repo: 'web', filepath: 'src/../../../admin' }],
    ['gitea.getFileContents', { owner: 'acme', repo: 'web', filepath: 'src/%2e%2e/%2e%2e/admin' }],
    ['gitea.getFileContents', { owner: 'acme', repo: 'web', filepath: 'src/%2E%2E%2Fadmin' }],
    ['gitea.getFileContents', { owner: 'acme', repo: 'web', filepath: 'src/..%2fadmin' }],
    ['gitea.getFileContents', { owner: 'acme', repo: 'web', filepath: 'src\\..\\admin' }],
    ['gitea.getFileContents', { owner: 'acme', repo: 'web', filepath: 'a\u0000b' }],
    ['gitea.getFileContents', { owner: 'acme', repo: 'web', filepath: 'a//b' }],
    ['gitea.getWikiPage', { owner: 'acme', repo: 'web', page_name: '..' }],
    ['gitea.getWikiPage', { owner: 'acme', repo: 'web', page_name: '%2e%2e' }],
    ['gitea.getPackageFiles', { owner: 'acme', type: 'npm', name: 'pkg', version: '..' }],
    ['gitea.getPackageVersions', { owner: 'acme', type: '../admin', name: 'pkg' }],
    ['gitea.compareRefs', { owner: 'acme', repo: 'web', base: 'main', head: '../../admin' }],
    ['gitea.getGitRefs', { owner: 'acme', repo: 'web', prefix: 'heads/../../../admin' }],
    ['gitea.getTeamMembers', { team_id: '1/../../admin' }],
    ['gitea.getRepo', { owner: 'acme', repo: 'web', extra: 'x' }],
  ];
  try {
    for (const [tool, args] of cases) {
      const before = t.up.seen.length;
      const r = await call(t.s.base, tool, t.tok, args);
      const j = await r.json();
      assert.equal(r.status, 422, `${tool} ${JSON.stringify(args)} → ${r.status} ${JSON.stringify(j)}`);
      assert.equal(t.up.seen.length, before, `${tool} ${JSON.stringify(args)} reached the upstream`);
    }
  } finally { t.close(); }
});

test('legitimate unusual names are encoded per segment (spaces, unicode, # and ? in file names; branch with "/")', async () => {
  const t = await setup();
  try {
    let r = await call(t.s.base, 'gitea.getFileContents', t.tok, { owner: 'acme', repo: 'web', filepath: 'docs/מדריך שלי/a#b?.md', ref: 'feature/x' });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.data.content_text, 'hello world');
    const u = t.up.seen[t.up.seen.length - 1].url;
    assert.ok(u.startsWith('/api/v1/repos/acme/web/contents/docs/%D7%9E%D7%93%D7%A8%D7%99%D7%9A%20%D7%A9%D7%9C%D7%99/a%23b%3F.md?ref=feature%2Fx'), u);
    r = await call(t.s.base, 'gitea.getBranch', t.tok, { owner: 'acme', repo: 'web', branch: 'release/v1.2' });
    assert.equal(r.status, 200);
    assert.equal(t.up.seen[t.up.seen.length - 1].url, '/api/v1/repos/acme/web/branches/release/v1.2');
  } finally { t.close(); }
});

test('secrets never returned: webhook secret + authorization header, Actions secret values, credentials in mirror URLs', async () => {
  const t = await setup();
  try {
    const hooks = await (await call(t.s.base, 'gitea.getWebhooks', t.tok, { owner: 'acme', repo: 'web' })).json();
    const hs = JSON.stringify(hooks);
    assert.ok(!hs.includes('S3CRET') && !hs.includes('Bearer abc'), hs);
    assert.ok(hs.includes('https://ci.example/hook'));
    const mirrors = JSON.stringify(await (await call(t.s.base, 'gitea.getPushMirrors', t.tok, { owner: 'acme', repo: 'web' })).json());
    assert.ok(!mirrors.includes('hunter2') && !mirrors.includes('bob:'), mirrors);
    assert.ok(mirrors.includes('https://mirror.example/acme/web.git'));
    const sec = await (await call(t.s.base, 'gitea.getActionsSecretNames', t.tok, { owner: 'acme', repo: 'web' })).json();
    assert.equal(sec.data.items[0].name, 'DEPLOY_KEY');
    assert.ok(!JSON.stringify(sec).includes('super-secret-value'));
  } finally { t.close(); }
});

test('list shapes: bare array with X-Total-Count, Actions { total_count, workflow_runs }, pagination bounds', async () => {
  const t = await setup();
  try {
    const runs = await (await call(t.s.base, 'gitea.getWorkflowRuns', t.tok, { owner: 'acme', repo: 'web', status: 'failure' })).json();
    assert.equal(runs.data.total, 1);
    assert.equal(runs.data.items[0].id, 7);
    const iss = await (await call(t.s.base, 'gitea.getIssues', t.tok, { owner: 'acme', repo: 'web', labels: 'bug', limit: 5 })).json();
    assert.equal(iss.data.count, 1);
    assert.ok(t.up.seen.some((x) => x.url.includes('/issues?') && x.url.includes('type=issues') && x.url.includes('limit=5')));
    assert.equal((await call(t.s.base, 'gitea.getIssues', t.tok, { owner: 'acme', repo: 'web', limit: 500 })).status, 422);
    assert.equal((await call(t.s.base, 'gitea.getIssues', t.tok, { owner: 'acme', repo: 'web', state: 'bogus' })).status, 422);
  } finally { t.close(); }
});

test('client guard: the parsed URL must equal the built path (dot segments can never be smuggled through path())', () => {
  const api = createClient({ GITEA_URL: 'http://127.0.0.1:1', GITEA_TOKEN: 't' });
  assert.equal(path('repos', { one: 'acme' }, { one: 'web' }, 'contents', { multi: 'a b/c' }), '/repos/acme/web/contents/a%20b/c');
  // a raw dot segment that bypassed the validators would be caught by the second guard
  return assert.rejects(api.get('/repos/acme/../admin/users'), (e) => e.statusCode === 422);
});

test('validators: refs, SHAs, names', () => {
  assert.equal(v.ref('feature/new-ui', 'r'), 'feature/new-ui');
  assert.throws(() => v.ref('a..b', 'r'));
  assert.throws(() => v.ref('a@{1}', 'r'));
  assert.throws(() => v.ref('x.lock', 'r'));
  assert.equal(v.sha('ABCDEF12', 's'), 'abcdef12');
  assert.throws(() => v.sha('xyz', 's'));
  assert.throws(() => v.name('...', 'n'));
  assert.equal(v.name('my.repo-1_x', 'n'), 'my.repo-1_x');
});
