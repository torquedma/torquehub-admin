// Torque Hub Admin — TOTP multi-factor client (CRM R2 + MFA, Chief 1 Option A).
// Talks only to Supabase Auth (GoTrue) REST with the signed-in user's OWN access token. No server code, no database change,
// no privileged key. Purpose: let the Owner enroll an authenticator app and raise the CURRENT Admin session to aal2
// (challenge + verify), which CRM owner actions require (crm_security_config.owner_min_aal = 'aal2').
// Rules: the TOTP secret / QR code are returned to the caller for display only and are never stored or logged; tokens
// are written to the Admin's existing localStorage keys ONLY after a verify response that is complete AND carries aal2.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; else root.TorqueMFA = api;
}(typeof window !== 'undefined' ? window : this, function () {
  'use strict';
  const AUTH_URL = 'https://bxsikkmqasydosmblzov.supabase.co/auth/v1';
  const KEYS = { token: 'torquehub_token', refresh: 'torquehub_refresh', expires: 'torquehub_expires_at' };
  const FRIENDLY_PREFIX = 'Torque Hub Admin';
  const SKEW_MS = 120000;   // tolerated clock/lifetime skew for nbf and expires_in/expires_at consistency

  function decodeJwt(token) {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    try {
      const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
      const txt = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
      return JSON.parse(decodeURIComponent(Array.prototype.map.call(txt, (c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join('')));
    } catch (_) { return null; }
  }

  class MfaError extends Error { constructor(code, message) { super(message || code); this.code = code; } }

  function create({ apiKey, fetchImpl, storage, now }) {
    if (!apiKey) throw new MfaError('config', 'missing publishable key');
    const f = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    const clock = now || (() => Date.now());
    if (!f || !st) throw new MfaError('config', 'fetch and storage are required');

    function currentToken() {
      const t = st.getItem(KEYS.token); const exp = parseInt(st.getItem(KEYS.expires) || '0', 10);
      if (!t || clock() > exp - 60000) throw new MfaError('session_expired', 'Your session has expired. Sign in to Admin again.');
      return t;
    }

    async function call(method, path, body) {
      const res = await f(AUTH_URL + path, {
        method,
        headers: Object.assign({ apikey: apiKey, Authorization: 'Bearer ' + currentToken() }, body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
      let data = null; try { data = await res.json(); } catch (_) { data = null; }
      if (!res.ok) {
        const msg = (data && (data.msg || data.message || data.error_description || data.error)) || ('HTTP ' + res.status);
        throw new MfaError(res.status === 401 ? 'session_expired' : 'auth_' + res.status, String(msg));
      }
      return data;
    }

    function sessionInfo() {
      const p = decodeJwt(currentToken()) || {};
      return { aal: p.aal || 'aal1', amr: Array.isArray(p.amr) ? p.amr.map((m) => (m && m.method) || m) : [], email: p.email || '' };
    }

    async function status() {
      const user = await call('GET', '/user');
      const totp = (Array.isArray(user && user.factors) ? user.factors : []).filter((x) => x && x.factor_type === 'totp');
      return Object.assign(sessionInfo(), {
        email: (user && user.email) || sessionInfo().email,
        verified: totp.filter((x) => x.status === 'verified').map((x) => ({ id: x.id, name: x.friendly_name || '' })),
        unverified: totp.filter((x) => x.status !== 'verified').map((x) => ({ id: x.id, name: x.friendly_name || '' })),
      });
    }

    // Enroll a NEW TOTP factor. Only when the user has no verified TOTP factor (adding a second device needs aal2 and
    // is not offered here). Stale unverified factors from abandoned attempts are removed first (best effort).
    async function startEnroll() {
      const s = await status();
      if (s.verified.length) throw new MfaError('already_enrolled', 'An authenticator is already set up. Use "Verify this session" instead.');
      for (const u of s.unverified) { try { await call('DELETE', '/factors/' + encodeURIComponent(u.id)); } catch (_) { /* left for GoTrue */ } }
      const name = FRIENDLY_PREFIX + ' ' + new Date(clock()).toISOString().slice(0, 16).replace('T', ' ');
      const r = await call('POST', '/factors', { factor_type: 'totp', friendly_name: name, issuer: 'Torque Hub Admin' });
      if (!r || !r.id || !r.totp || !r.totp.qr_code) throw new MfaError('enroll_incomplete', 'Enrollment response was incomplete. Nothing was saved.');
      return { factorId: r.id, qrCode: r.totp.qr_code, secret: r.totp.secret || '' };
    }

    // Challenge + verify one TOTP factor with a 6-digit code. GoTrue answers with new tokens for the SAME session raised to
    // aal2 (same user `sub`, same `session_id`). Client-side sanity checks only (NOT cryptographic authentication — the
    // server keeps verifying the signed JWT and the session AAL): the new token must keep the original identity, carry
    // aal2 and a coherent, unexpired lifetime, and the stored session must be unchanged since the request began (no
    // cross-tab sign-out/sign-in). Anything else: nothing is written. Writes are all-or-nothing (restore, else clear).
    async function verifyCode(factorId, code) {
      const c = String(code || '').replace(/\s+/g, '');
      if (!/^[0-9]{6}$/.test(c)) throw new MfaError('bad_code_format', 'Enter the 6-digit code from your authenticator app.');
      if (!factorId) throw new MfaError('no_factor', 'No authenticator factor selected.');
      const snap = readBack(); if (!snap) throw new MfaError('storage_unreadable', 'Your browser storage could not be read. Nothing was changed. Reload Admin and sign in again.'); currentToken();
      const p0 = decodeJwt(snap.token);
      if (!p0 || !p0.sub || !p0.session_id) throw new MfaError('identity_unknown', 'Your current session could not be identified. Sign in to Admin again.');
      const ch = await call('POST', '/factors/' + encodeURIComponent(factorId) + '/challenge', {});
      if (!ch || !ch.id) throw new MfaError('challenge_failed', 'Could not start verification. Try again.');
      const v = await call('POST', '/factors/' + encodeURIComponent(factorId) + '/verify', { challenge_id: ch.id, code: c });
      const expiresAt = checkVerified(p0, v);
      const now2 = readBack(); if (!now2 || !sameSnapshot(snap, now2)) throw new MfaError('session_changed', 'Your Admin sign-in changed in another tab while verifying. Nothing was saved. Reload this page.');
      writeSession(snap, { token: v.access_token, refresh: v.refresh_token, expires: String(expiresAt) });
      return { aal: 'aal2' };
    }

    function checkVerified(p0, v) {
      const bad = (why) => { throw new MfaError('verify_incomplete', 'Verification did not produce a valid MFA session for this sign-in (' + why + '). Nothing was saved.'); };
      if (!v || typeof v.access_token !== 'string' || !v.access_token || typeof v.refresh_token !== 'string' || !v.refresh_token) bad('missing tokens');
      const p = decodeJwt(v.access_token); if (!p) bad('unreadable token');
      if (p.aal !== 'aal2') bad('not aal2');
      if (!p.sub || p.sub !== p0.sub) bad('different account');
      if (!p.session_id || p.session_id !== p0.session_id) bad('different session');
      for (const k of ['iss', 'aud']) if (p0[k] !== undefined && JSON.stringify(p[k]) !== JSON.stringify(p0[k])) bad('different ' + k);
      const t = clock();
      if (typeof p.exp !== 'number' || !isFinite(p.exp)) bad('no expiry');
      const exp = p.exp * 1000;
      if (exp <= t + 60000) bad('already expired');
      if (p.nbf !== undefined && (typeof p.nbf !== 'number' || p.nbf * 1000 > t + SKEW_MS)) bad('not yet valid');
      if (v.expires_in !== undefined && Math.abs(t + Number(v.expires_in) * 1000 - exp) > SKEW_MS) bad('lifetime mismatch');
      if (v.expires_at !== undefined && Math.abs(Number(v.expires_at) * 1000 - exp) > SKEW_MS) bad('expiry mismatch');
      return exp;
    }

    function snapshot() { return { token: st.getItem(KEYS.token), refresh: st.getItem(KEYS.refresh), expires: st.getItem(KEYS.expires) }; }
    function sameSnapshot(a, b) { return a.token === b.token && a.refresh === b.refresh && a.expires === b.expires; }

    // Three-key write over the Admin's existing session keys. localStorage has no multi-key transaction and may refuse
    // writes, removals or reads, so the outcome is reported ONLY from a read-back of what is actually stored:
    //   written + read back equal      -> success
    //   else previous values restored   -> storage_failed            (read-back equals the previous session)
    //   else all three keys removed     -> storage_failed_cleared    (read-back shows all three absent)
    //   else                            -> storage_unrecovered: UNRECOVERED / UNKNOWN — STOP (residual keys or unreadable)
    // No success or "cleared" claim is ever made without that read-back.
    function readBack() { try { return snapshot(); } catch (_) { return null; } }
    function writeSession(prev, next) {
      const order = ['token', 'refresh', 'expires'];
      try { for (const k of order) st.setItem(KEYS[k], next[k]); } catch (_) { /* judged by read-back below */ }
      const w = readBack(); if (w && sameSnapshot(w, next)) return;
      for (const k of order) { try { if (prev[k] === null) st.removeItem(KEYS[k]); else st.setItem(KEYS[k], prev[k]); } catch (_) { /* each key attempted; judged by read-back */ } }
      const r = readBack();
      if (r && sameSnapshot(r, prev)) throw new MfaError('storage_failed', 'Your browser could not save the MFA session. Your previous sign-in was kept. Try again.');
      for (const k of order) { try { st.removeItem(KEYS[k]); } catch (_) { /* judged by read-back */ } }
      const c = readBack();
      if (c && c.token === null && c.refresh === null && c.expires === null) throw new MfaError('storage_failed_cleared', 'Your browser could not save the MFA session, so this sign-in was cleared. Sign in to Admin again.');
      const e = new MfaError('storage_unrecovered', 'UNRECOVERED / UNKNOWN — STOP. Your browser refused to save or clear the Admin sign-in, so it may be inconsistent. Close every Admin tab, clear this site\'s stored data in the browser settings, then sign in to Admin again before using the CRM.');
      e.residual = c ? order.filter((k) => c[k] !== null) : 'unreadable';
      throw e;
    }

    // Raise the current session with the (single) verified TOTP factor.
    async function stepUp(code) {
      const s = await status();
      if (!s.verified.length) throw new MfaError('not_enrolled', 'No authenticator is set up yet. Use "Set up authenticator" first.');
      if (s.verified.length > 1) throw new MfaError('multiple_factors', 'More than one authenticator is set up. Remove all MFA factors in the Supabase dashboard, then set up one again.');
      return verifyCode(s.verified[0].id, code);
    }

    return { status, startEnroll, verifyCode, stepUp, sessionInfo };
  }

  return { create, decodeJwt, MfaError, AUTH_URL, KEYS };
}));
