# Gitea AI Connect 2.0.0

Goldnat **Servio sidecar** for a whole **Gitea** server (1.2x / 28.x) — also works with **Forgejo** (same REST API).
99 **read-only** tools: repositories, files, git tree / blobs / refs, commits + diffs, compare, CI statuses, issues (comments,
timeline, reactions, attachments, dependencies, tracked time, templates, pins), pull requests (files, commits, reviews, inline
comments, diff / patch), releases + assets, wiki, packages, project boards, notifications, Gitea Actions (runs, jobs, logs,
artifacts, runners, secret *names*, variables), teams, collaborators, webhooks, branch protection, deploy keys, push mirrors.
Write / delete / admin tools are planned for `gitea-ai-connect-pro`.

## Security
- Inbound: OAuth 2 + PKCE (S256), per-tool scope check, per-user rate limit, RFC 7009 revocation — `servio-sidecar-kit` 1.1.2
  (vendored in `src/lib`, do not edit). Binds `127.0.0.1` unless `SERVIO_BIND_HOST` is set — put a TLS reverse proxy in front.
- Upstream paths: every owner / repo / number / SHA / ref / file path / name is validated by kind and encoded per segment;
  the final URL is re-parsed and must equal the path that was built (fixes the 1.x path injection, where `owner="../admin"`
  reached other API paths with the service token). `..`, `%2e%2e`, `..%2f`, backslashes and control characters → 422.
- Only GET requests, 20 s timeout, size caps (JSON 16 MB, diffs / logs 1 MB returned, downloads 2 MB inline — larger → link).
  Downloads follow redirects only on the same origin as `GITEA_URL`; no agent-supplied URL is ever fetched.
- Never returned: webhook secrets and authorization headers, Actions secret values, credentials inside URLs (`user:pass@`).
- `gitea.searchCode` is shown only when the server's OpenAPI document has a code-search route (not in Gitea 28.x → hidden, 424).

## Service account (least privilege)
Create a dedicated **non-admin** Gitea user (never the site admin) and an access token with **read scopes only**:
`read:repository, read:issue, read:user, read:organization, read:notification, read:package, read:misc`.
The tools see exactly what this user sees in the Gitea UI (private repos only through its teams / collaborations).
Webhooks, deploy keys, push mirrors, branch protection and Actions secrets / variables / runners are visible in Gitea only to
repository / organization admins — give the account that role on the repos where those tools are wanted, or leave them 403.

## Run
```
GITEA_URL=https://git.example.com GITEA_TOKEN=… \
SERVIO_PUBLIC_URL=https://ai.example.com SERVIO_USERS_FILE=/etc/servio/users.json \
node src/index.js            # 127.0.0.1:3150 (PORT to change)
```
Users who may connect an agent: see the kit README (`SERVIO_ADMIN_USER` + `SERVIO_ADMIN_PASSWORD_HASH`, or `SERVIO_USERS_FILE`).
For goldnat: `SERVIO_CLIENTS_FILE` with `https://goldnat.ai/oauth/callback` for client `goldnat`, and
`SERVIO_MANIFEST_REDIRECT_URI=https://goldnat.ai/oauth/callback`.

## Tests
`npm test` (unit, fake Gitea). Live QA: `/workspace/platforms/sidecar-instances/qa/plans/gitea.js` + `gitea-admin.js`
against Gitea 28.5.0 — 165/165 + 33/33 on 2026-12-23.
