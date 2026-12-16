const crypto = require('crypto');

// Authentication for paths that bypass Express middleware -- above all the
// WebSocket upgrade. `express-basic-auth` only guards HTTP requests that flow
// through the Express app; a WebSocket handshake is an `upgrade` event on the
// raw http.Server and never reaches it, so the terminal socket used to accept
// anyone, credentials or not. Every upgrade must call isAuthorized() first.
//
// Two credentials are accepted on an upgrade:
//   1. the HTTP Basic `Authorization` header (sent by Chrome/Firefox, and by
//      any scripted client);
//   2. an HttpOnly cookie set on every authenticated HTTP response, because
//      some browsers (notably Safari) do not replay cached Basic credentials
//      on the WebSocket handshake. The cookie value is an HMAC keyed by the
//      password, so it is stable across restarts (reconnects keep working)
//      and becomes invalid the moment the password changes.

const COOKIE_NAME = 'ragent_auth';

// Constant-time comparison of two strings of possibly different lengths:
// hash both first so timingSafeEqual always sees equal-length buffers.
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

function createAuth({ username, password } = {}) {
  const enabled = !!(username && password);
  const cookieValue = enabled
    ? crypto.createHmac('sha256', password).update(`ragent-ws-v1:${username}`).digest('hex')
    : '';

  function checkBasic(header) {
    const m = String(header || '').match(/^Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
    if (!m) return false;
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i < 0) return false;
    // Evaluate both comparisons unconditionally (no short-circuit timing).
    const userOk = safeEqual(decoded.slice(0, i), username);
    const passOk = safeEqual(decoded.slice(i + 1), password);
    return userOk && passOk;
  }

  function checkCookie(header) {
    const v = parseCookies(header)[COOKIE_NAME];
    return !!v && safeEqual(v, cookieValue);
  }

  function isAuthorized(req) {
    if (!enabled) return true;
    const h = (req && req.headers) || {};
    return checkBasic(h.authorization) || checkCookie(h.cookie);
  }

  // Express middleware, mounted AFTER basic-auth: the request is already
  // authenticated, so hand the browser the cookie the WebSocket will need.
  function issueCookie(req, res, next) {
    if (enabled && !checkCookie(req.headers.cookie)) {
      const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
      res.append('Set-Cookie',
        `${COOKIE_NAME}=${cookieValue}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
    }
    next();
  }

  return { enabled, isAuthorized, issueCookie };
}

// Cross-site WebSocket hijacking guard. WebSockets are not subject to CORS,
// and browsers attach cached Basic credentials to the handshake even when a
// page on ANOTHER site opens it -- so auth alone does not stop a malicious
// page from driving the terminal of a logged-in user. With an explicit
// ALLOWED_ORIGINS list, only those origins pass ('*' disables the check).
// Without one, default to same-origin: the Origin's host must match the Host
// (or X-Forwarded-Host) the request was sent to. Requests with no Origin
// header are not from a browser page and are left to authentication.
function isOriginAllowed(req, allowedOrigins) {
  const h = (req && req.headers) || {};
  const origin = h.origin;
  if (allowedOrigins && allowedOrigins.length > 0) {
    return allowedOrigins.includes('*') || allowedOrigins.includes(origin || '');
  }
  if (!origin) return true;
  let originHost;
  try { originHost = new URL(origin).host.toLowerCase(); } catch (_) { return false; }
  const hosts = [h.host, ...String(h['x-forwarded-host'] || '').split(',')]
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  return hosts.includes(originHost);
}

// Refuse an upgrade on the raw socket with a minimal HTTP response.
function rejectUpgrade(socket, status, message) {
  try {
    socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch (_) {}
  try { socket.destroy(); } catch (_) {}
}

module.exports = { createAuth, isOriginAllowed, rejectUpgrade, COOKIE_NAME };
