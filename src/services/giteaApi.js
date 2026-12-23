'use strict';
/**
 * Gitea (and Forgejo) upstream client — REST /api/v1 with one operator service token.
 *
 * ENV (operator only — never taken from a tool call):
 *   GITEA_URL            base URL of the Gitea server, e.g. http://127.0.0.1:3000 (GITEA_BASE_URL accepted for 1.x configs)
 *   GITEA_TOKEN          access token of a dedicated, NON-admin service account with read:* scopes only
 *
 * Path safety (2.0.0 — fixes the 1.x path injection): an upstream path is ALWAYS built from a list of segments by
 * path(); every segment is checked by the validator of its kind (owner / repo / number / sha / ref / file path / name)
 * and percent-encoded on its own, so a value can never add, remove or climb path segments ("../admin", "%2e%2e",
 * "a/../../x", backslashes, control characters are refused with 422 before any request). As a second guard, request()
 * re-parses the final URL and refuses it unless the parsed path is byte-identical to the one we built and still starts
 * with /api/v1/ — WHATWG URL parsing would otherwise collapse ".." or "%2e%2e" segments.
 *
 * The host is ALWAYS the operator's GITEA_URL; downloads follow a redirect only when it stays on that same origin
 * (otherwise the link is returned, not fetched) — no agent-supplied URL is ever fetched (no SSRF surface).
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 20000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;

function fail(message, code, statusCode) {
  return Object.assign(new Error(message), { code, statusCode });
}
const bad = (m) => fail(m, 'validation_error', 422);

// ── validators (each returns the clean value or throws 422) ─────────────────────────────────────────────────────────
const NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;          // Gitea user / org / repo / team names
const SHA_RE = /^[0-9a-fA-F]{4,64}$/;
const INT_RE = /^[1-9][0-9]{0,17}$/;
// git ref names (branches, tags): no "..", no leading "/" or ".", no "//", no trailing "/" or ".lock", no control / space / ~^:?*[\
const REF_CHARS = /^[A-Za-z0-9._/@+#,=-]{1,250}$/;

function isDots(s) { return /^\.+$/.test(s); }

const v = {
  name(val, k) {
    if (typeof val !== 'string' || !NAME_RE.test(val) || isDots(val)) throw bad(`${k} must be a Gitea name (letters, digits, - _ .; not "." or "..")`);
    return val;
  },
  int(val, k) {
    const s = typeof val === 'number' ? String(val) : val;
    if (typeof s !== 'string' || !INT_RE.test(s)) throw bad(`${k} must be a positive integer`);
    return s;
  },
  sha(val, k) {
    if (typeof val !== 'string' || !SHA_RE.test(val)) throw bad(`${k} must be a commit / object SHA (hex)`);
    return val.toLowerCase();
  },
  ref(val, k) {
    if (typeof val !== 'string' || !REF_CHARS.test(val)) throw bad(`${k} must be a branch, tag or SHA name`);
    const segs = val.split('/');
    if (val.includes('..') || val.includes('@{') || val.endsWith('.lock') || segs.some((s) => !s || s.startsWith('.'))) {
      throw bad(`${k} is not a valid git ref name`);
    }
    return val;
  },
  /** a path inside a repository: "/"-separated, each segment non-empty, not "." / "..", no backslash, no control chars,
   *  and not a percent-encoded dot segment / slash (refused so nothing can be decoded into a traversal later). */
  filePath(val, k, { allowEmpty = false } = {}) {
    if (val === undefined || val === null || val === '') { if (allowEmpty) return ''; throw bad(`${k} is required`); }
    if (typeof val !== 'string' || val.length > 1000) throw bad(`${k} must be a path of at most 1000 characters`);
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f\\]/.test(val)) throw bad(`${k} contains a control character or a backslash`);
    const trimmed = val.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!trimmed) { if (allowEmpty) return ''; throw bad(`${k} is required`); }
    for (const seg of trimmed.split('/')) {
      if (!seg || isDots(seg)) throw bad(`${k} must not contain empty, "." or ".." segments`);
      let dec = seg;
      try { dec = decodeURIComponent(seg); } catch (_e) { /* not encoded — fine */ }
      if (isDots(dec) || dec.includes('/') || dec.includes('\\')) throw bad(`${k} must not contain encoded "/", "." or ".." segments`);
    }
    return trimmed;
  },
  /** one path segment with free text (wiki page name, package name / version, variable name, branch-protection rule) */
  segment(val, k, max = 200) {
    if (typeof val !== 'string' || !val || val.length > max) throw bad(`${k} must be a string of 1..${max} characters`);
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f\\]/.test(val) || isDots(val)) throw bad(`${k} contains a control character, a backslash or is "." / ".."`);
    let dec = val;
    try { dec = decodeURIComponent(val); } catch (_e) { /* fine */ }
    if (isDots(dec) || dec.includes('\\')) throw bad(`${k} must not be an encoded "." / ".." segment`);
    return val;
  },
  enumOf(val, k, list) {
    if (!list.includes(val)) throw bad(`${k} must be one of: ${list.join(', ')}`);
    return val;
  },
};

/** Build an upstream API path from typed segments. Strings are literal (our own constants); objects are values. */
function path(...parts) {
  const out = [];
  for (const p of parts) {
    if (typeof p === 'string') { out.push(p); continue; }
    // { multi: 'a/b' } = a value already validated by v.ref / v.filePath (segments kept, each encoded); { one } = one segment
    if (p && p.multi !== undefined) { out.push(String(p.multi).split('/').map(encodeURIComponent).join('/')); continue; }
    if (p && p.one !== undefined) { out.push(encodeURIComponent(String(p.one))); continue; }
    throw fail('invalid path part', 'internal_error', 500);
  }
  return '/' + out.join('/');
}

function config(env = process.env) {
  return {
    base: String(env.GITEA_URL || env.GITEA_BASE_URL || '').replace(/\/+$/, ''),
    token: env.GITEA_TOKEN || '',
  };
}

function qs(params) {
  const q = new URLSearchParams();
  for (const [k, val] of Object.entries(params || {})) {
    if (val === undefined || val === null || val === '') continue;
    if (Array.isArray(val)) val.forEach((x) => q.append(k, String(x)));
    else q.set(k, String(val));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

function createClient(env = process.env) {
  function target(apiPath, query) {
    const c = config(env);
    if (!c.base) throw fail('GITEA_URL is not configured', 'config_error', 500);
    if (!c.token) throw fail('GITEA_TOKEN is not configured', 'config_error', 500);
    if (typeof apiPath !== 'string' || !apiPath.startsWith('/') || apiPath.startsWith('//')) throw fail('invalid upstream path', 'internal_error', 500);
    const expected = new URL(c.base).pathname.replace(/\/+$/, '') + '/api/v1' + apiPath;
    const url = `${c.base}/api/v1${apiPath}${qs(query)}`;
    const parsed = new URL(url);
    // second guard: the URL parser must not have changed the path (dot segments, "%2e%2e", backslashes …)
    if (parsed.pathname !== expected || !parsed.pathname.includes('/api/v1/') || parsed.origin !== new URL(c.base).origin) {
      throw bad('refused: the request path would leave the intended API endpoint');
    }
    return { c, url };
  }

  async function raw(apiPath, { query, accept = 'application/json', maxBytes = MAX_JSON_BYTES, followSameOrigin = false } = {}) {
    let { c, url } = target(apiPath, query);
    const origin = new URL(c.base).origin;
    for (let hop = 0; hop < 4; hop++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
      let res;
      try {
        res = await fetch(url, { method: 'GET', redirect: 'manual', signal: ctl.signal, size: maxBytes, headers: { Authorization: `token ${c.token}`, Accept: accept } });
      } catch (e) {
        clearTimeout(timer);
        throw fail(`Gitea is not reachable: ${e.name === 'AbortError' ? 'timeout' : e.message}`, 'upstream_unreachable', 502);
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        clearTimeout(timer);
        const loc = res.headers.get('location');
        if (!followSameOrigin || !loc) throw fail(`Gitea answered a redirect (${res.status})`, 'gitea_error', 502);
        const next = new URL(loc, url);
        if (next.origin !== origin) return { redirectedOut: next.toString() };
        url = next.toString();
        continue;
      }
      let buf;
      try {
        buf = await res.buffer();
      } catch (e) {
        throw fail(e.type === 'max-size' ? `Gitea answer is larger than ${maxBytes} bytes` : `Gitea answer could not be read: ${e.message}`, e.type === 'max-size' ? 'too_large' : 'gitea_error', e.type === 'max-size' ? 413 : 502);
      } finally { clearTimeout(timer); }
      return { res, buf };
    }
    throw fail('too many redirects', 'gitea_error', 502);
  }

  function upstreamError(res, buf) {
    let msg = '';
    try { const j = JSON.parse(buf.toString('utf8')); msg = j.message || j.error || ''; } catch (_e) { msg = ''; }
    if (res.status === 401) return fail('Gitea refused the service token (401)', 'upstream_auth_error', 502);
    if (res.status === 403) return fail(msg || 'The service account has no permission for this (403)', 'forbidden', 403);
    if (res.status === 404) return fail(msg || 'Not found (or the service account cannot see it)', 'not_found', 404);
    if (res.status === 409 || res.status === 422) return fail(msg || `Gitea refused the request (${res.status})`, 'gitea_error', 422);
    return fail(msg || `Gitea answered HTTP ${res.status}`, 'gitea_error', 502);
  }

  /** GET JSON. Returns { data, total } (total from X-Total-Count when present). */
  async function get(apiPath, query) {
    const { res, buf } = await raw(apiPath, { query });
    if (!res.ok) throw upstreamError(res, buf);
    let data = null;
    const text = buf.toString('utf8');
    try { data = text ? JSON.parse(text) : null; } catch (_e) { throw fail('Gitea answered a non-JSON body', 'gitea_error', 502); }
    const tc = res.headers.get('x-total-count');
    return { data, total: tc !== null && tc !== '' && !Number.isNaN(Number(tc)) ? Number(tc) : null };
  }

  /** GET text (diff, patch, logs), capped: { text, bytes, truncated } */
  async function getText(apiPath, { query, cap = 1024 * 1024 } = {}) {
    const { res, buf } = await raw(apiPath, { query, accept: 'text/plain, */*', maxBytes: 64 * 1024 * 1024 });
    if (!res.ok) throw upstreamError(res, buf);
    const truncated = buf.length > cap;
    return { text: buf.subarray(0, cap).toString('utf8'), bytes: buf.length, truncated };
  }

  /** GET binary from an API path, following same-origin redirects: { base64, bytes, content_type } or { too_large } / { link } */
  async function getBinary(apiPath, { cap = 2 * 1024 * 1024 } = {}) {
    let r;
    try {
      r = await raw(apiPath, { accept: '*/*', maxBytes: cap, followSameOrigin: true });
    } catch (e) {
      if (e.code === 'too_large') return { too_large: true, cap };
      throw e;
    }
    if (r.redirectedOut) return { link: r.redirectedOut };
    if (!r.res.ok) throw upstreamError(r.res, r.buf);
    return { base64: r.buf.toString('base64'), bytes: r.buf.length, content_type: r.res.headers.get('content-type') || null };
  }

  /** GET a same-origin web URL returned by Gitea itself (browser_download_url of an attachment). Never another host. */
  async function getSameOriginBinary(absUrl, { cap = 2 * 1024 * 1024 } = {}) {
    const c = config(env);
    let u;
    try { u = new URL(absUrl); } catch (_e) { return { link: null }; }
    const base = new URL(c.base);
    // Gitea may know itself under its public ROOT_URL while we talk to it on GITEA_URL: re-target the same path.
    // Only Gitea's own attachment route (…/attachments/{uuid}) is fetched, and always on GITEA_URL's origin.
    const m = /\/attachments\/([0-9a-fA-F-]{36})$/.exec(u.pathname);
    if (!m) return { link: absUrl };
    const p = `${base.pathname.replace(/\/+$/, '')}/attachments/${m[1]}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(base.origin + p, { redirect: 'manual', signal: ctl.signal, size: cap, headers: { Authorization: `token ${c.token}` } });
      if (!res.ok) return { link: absUrl, status: res.status };
      const buf = await res.buffer();
      return { base64: buf.toString('base64'), bytes: buf.length, content_type: res.headers.get('content-type') || null };
    } catch (e) {
      if (e.type === 'max-size') return { too_large: true, cap, link: absUrl };
      return { link: absUrl, error: e.name === 'AbortError' ? 'timeout' : e.message };
    } finally { clearTimeout(timer); }
  }

  let swagger = null; let swaggerAt = 0;
  /** Paths of the server's OpenAPI document (cached 10 min) — used for capability checks (code search API). */
  async function apiPaths() {
    if (swagger && Date.now() - swaggerAt < 600000) return swagger;
    const c = config(env);
    if (!c.base) throw fail('GITEA_URL is not configured', 'config_error', 500);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${c.base}/swagger.v1.json`, { redirect: 'manual', signal: ctl.signal, size: MAX_JSON_BYTES });
      if (!res.ok) throw fail(`swagger ${res.status}`, 'gitea_error', 502);
      const j = await res.json();
      swagger = j.paths || {};
      swaggerAt = Date.now();
      return swagger;
    } finally { clearTimeout(timer); }
  }

  return { get, getText, getBinary, getSameOriginBinary, apiPaths };
}

module.exports = { createClient, path, v, fail, bad, qs };
