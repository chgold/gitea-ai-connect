# Gitea AI Connect

Sidecar exposing Gitea REST v1 as Servio-Protocol tools.

**Forgejo-compatible**: Forgejo speaks the same v1 API. Point `GITEA_BASE_URL` at your Forgejo instance and this sidecar works unchanged.

## Free
- `gitea.getMe`
- `gitea.searchRepos`, `getRepo`, `getBranches`, `getCommits`
- `gitea.getIssues`, `getIssue`, `getIssueComments`
- `gitea.getPullRequests`, `getReleases`, `getFileContents`

## Pro (`gitea-ai-connect-pro`)
- `gitea_pro.createIssue`, `updateIssue`, `closeIssue`, `commentOnIssue`
- `gitea_pro.createPullRequest`, `mergePullRequest` (admin)
- `gitea_pro.createRelease`
- `gitea_pro.createRepo`, `deleteRepo` (admin), `createFile`

## Config
```
GITEA_BASE_URL=https://git.example.com
GITEA_TOKEN=<from Settings → Applications → Manage Access Tokens>
PORT=3103
```

## Run
```
npm install && npm start
```
