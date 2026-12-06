'use strict';
// CRM R2 + MFA (Chief 1 Option A) unit tests — no network, no database. js/mfa-client.js against a mocked Supabase Auth
// (GoTrue) REST surface; static safety checks on mfa.html and the crm.html link. Real GoTrue behaviour is verified on the
// live project only after a separately authorized deployment.
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..');
const M = require(path.join(ROOT, 'js', 'mfa-client.js'));

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (payload) => b64u({ alg: 'HS256', typ: 'JWT' }) + '.' + b64u(payload) + '.sig';
const NOW = 1_800_000_000_000;
const ID = { sub: 'user-A', session_id: 'sess-A', iss: 'https://bxsikkmqasydosmblzov.supabase.co/auth/v1', aud: 'authenticated', email: 'owner@example.com' };
const EXP = Math.floor(NOW / 1000) + 3600;
const AAL1 = jwt({ ...ID, aal: 'aal1', amr: [{ method: 'password' }], exp: EXP - 600 });
const AAL2 = jwt({ ...ID, aal: 'aal2', amr: [{ method: 'totp' }, { method: 'password' }], exp: EXP });
const ok2 = (over) => [200, { access_token: AAL2, refresh_token: 'r-new', expires_in: 3600, expires_at: EXP, token_type: 'bearer', ...(over || {}) }];

function store(init) { const m = new Map(Object.entries(init || {})); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m }; }
function signedIn(token) { return store({ torquehub_token: token || AAL1, torquehub_refresh: 'r-old', torquehub_expires_at: String(NOW + 30 * 60000) }); }
function auth(routes) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : undefined });
    const key = opts.method + ' ' + url.replace(M.AUTH_URL, '');
    const h = routes[key] || routes[opts.method + ' ' + url.replace(M.AUTH_URL, '').replace(/[0-9a-f-]{36}|f-[a-z0-9]+/g, ':id')];
    if (!h) return { ok: false, status: 404, json: async () => ({ msg: 'no route ' + key }) };
    const [status, body] = typeof h === 'function' ? h(opts) : h;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetchImpl, calls };
}
const user = (factors) => [200, { email: 'owner@example.com', factors }];
const mk = (st, routes) => { const a = auth(routes); return { a, c: M.create({ apiKey: 'pk', fetchImpl: a.fetchImpl, storage: st, now: () => NOW }) }; };

test('M1 decodeJwt reads aal/amr; garbage -> null', () => {
  assert.equal(M.decodeJwt(AAL2).aal, 'aal2'); assert.equal(M.decodeJwt('x.y.z'), null); assert.equal(M.decodeJwt(''), null);
});

test('M2 status: only TOTP factors, split by verified/unverified; session aal from the stored token', async () => {
  const { c } = mk(signedIn(), { 'GET /user': user([{ id: 'f-1', factor_type: 'totp', status: 'verified', friendly_name: 'A' }, { id: 'f-2', factor_type: 'totp', status: 'unverified' }, { id: 'f-3', factor_type: 'phone', status: 'verified' }]) });
  const s = await c.status();
  assert.deepEqual(s.verified.map((x) => x.id), ['f-1']); assert.deepEqual(s.unverified.map((x) => x.id), ['f-2']); assert.equal(s.aal, 'aal1');
});

test('M3 startEnroll refuses when a verified TOTP factor exists (no POST /factors)', async () => {
  const { a, c } = mk(signedIn(), { 'GET /user': user([{ id: 'f-1', factor_type: 'totp', status: 'verified' }]) });
  await assert.rejects(c.startEnroll(), (e) => e.code === 'already_enrolled');
  assert.ok(!a.calls.some((x) => x.method === 'POST'));
});

test('M4 startEnroll: removes stale unverified, posts factor_type totp, returns QR+secret, stores nothing, logs nothing', async () => {
  const st = signedIn(); const before = new Map(st.map); const logs = [];
  const o = [console.log, console.warn, console.error]; console.log = console.warn = console.error = (...x) => logs.push(x);
  try {
    const { a, c } = mk(st, { 'GET /user': user([{ id: 'f-old', factor_type: 'totp', status: 'unverified' }]), 'DELETE /factors/f-old': [200, {}],
      'POST /factors': [200, { id: 'f-new', type: 'totp', totp: { qr_code: 'data:image/svg+xml;utf-8,<svg/>', secret: 'SECRETBASE32', uri: 'otpauth://x' } }] });
    const r = await c.startEnroll();
    assert.deepEqual(r, { factorId: 'f-new', qrCode: 'data:image/svg+xml;utf-8,<svg/>', secret: 'SECRETBASE32' });
    const post = a.calls.find((x) => x.method === 'POST'); assert.equal(post.body.factor_type, 'totp'); assert.match(post.body.friendly_name, /^Torque Hub Admin /);
    assert.ok(a.calls.some((x) => x.method === 'DELETE' && x.url.endsWith('/factors/f-old')));
  } finally { [console.log, console.warn, console.error] = o; }
  assert.deepEqual([...st.map], [...before]); assert.equal(logs.length, 0);
  assert.ok(![...st.map.values()].some((v) => v.includes('SECRETBASE32')));
});

test('M5 startEnroll incomplete response -> error; nothing stored', async () => {
  const st = signedIn(); const before = new Map(st.map);
  const { c } = mk(st, { 'GET /user': user([]), 'POST /factors': [200, { id: 'f-new', totp: {} }] });
  await assert.rejects(c.startEnroll(), (e) => e.code === 'enroll_incomplete'); assert.deepEqual([...st.map], [...before]);
});

test('M6 verifyCode rejects a malformed code before any network call', async () => {
  for (const bad of ['', '12345', '1234567', 'abcdef', '12 34 5']) {
    const { a, c } = mk(signedIn(), {});
    await assert.rejects(c.verifyCode('f-1', bad), (e) => e.code === 'bad_code_format'); assert.equal(a.calls.length, 0);
  }
});

test('M7 verifyCode success: challenge -> verify(challenge_id, code); stores the aal2 tokens with a fresh expiry', async () => {
  const st = signedIn();
  const { a, c } = mk(st, { 'POST /factors/f-1/challenge': [200, { id: 'ch-1', type: 'totp', expires_at: 1 }],
    'POST /factors/f-1/verify': [200, { access_token: AAL2, refresh_token: 'r-new', expires_in: 3600, token_type: 'bearer' }] });
  assert.deepEqual(await c.verifyCode('f-1', ' 123 456 '), { aal: 'aal2' });
  const v = a.calls.find((x) => x.url.endsWith('/verify')); assert.deepEqual(v.body, { challenge_id: 'ch-1', code: '123456' });
  assert.equal(st.getItem('torquehub_token'), AAL2); assert.equal(st.getItem('torquehub_refresh'), 'r-new'); assert.equal(st.getItem('torquehub_expires_at'), String(EXP * 1000));
});

test('M8 verify response without aal2 (or missing refresh token) -> refused; stored session unchanged', async () => {
  for (const body of [{ access_token: AAL1, refresh_token: 'r-new', expires_in: 3600 }, { access_token: AAL2, expires_in: 3600 }, {}]) {
    const st = signedIn(); const before = new Map(st.map);
    const { c } = mk(st, { 'POST /factors/f-1/challenge': [200, { id: 'ch-1' }], 'POST /factors/f-1/verify': [200, body] });
    await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'verify_incomplete'); assert.deepEqual([...st.map], [...before]);
  }
});

test('M9 wrong code (GoTrue 422) -> error with server message; stored session unchanged', async () => {
  const st = signedIn(); const before = new Map(st.map);
  const { c } = mk(st, { 'POST /factors/f-1/challenge': [200, { id: 'ch-1' }], 'POST /factors/f-1/verify': [422, { msg: 'Invalid TOTP code entered' }] });
  await assert.rejects(c.verifyCode('f-1', '000000'), (e) => e.code === 'auth_422' && /Invalid TOTP/.test(e.message)); assert.deepEqual([...st.map], [...before]);
});

test('M10 expired or missing session -> session_expired before any network call', async () => {
  for (const st of [store({}), store({ torquehub_token: AAL1, torquehub_expires_at: String(NOW + 30000) })]) {
    const { a, c } = mk(st, {});
    await assert.rejects(c.status(), (e) => e.code === 'session_expired'); assert.equal(a.calls.length, 0);
  }
});

test('M11 stepUp: not enrolled / several factors refused; one verified factor -> challenge+verify on that factor', async () => {
  { const { c } = mk(signedIn(), { 'GET /user': user([]) }); await assert.rejects(c.stepUp('123456'), (e) => e.code === 'not_enrolled'); }
  { const { c } = mk(signedIn(), { 'GET /user': user([{ id: 'f-1', factor_type: 'totp', status: 'verified' }, { id: 'f-2', factor_type: 'totp', status: 'verified' }]) });
    await assert.rejects(c.stepUp('123456'), (e) => e.code === 'multiple_factors'); }
  const st = signedIn();
  const { a, c } = mk(st, { 'GET /user': user([{ id: 'f-9', factor_type: 'totp', status: 'verified' }]), 'POST /factors/f-9/challenge': [200, { id: 'ch-9' }],
    'POST /factors/f-9/verify': [200, { access_token: AAL2, refresh_token: 'r-new', expires_in: 3600 }] });
  assert.deepEqual(await c.stepUp('654321'), { aal: 'aal2' }); assert.ok(a.calls.some((x) => x.url.endsWith('/factors/f-9/verify')));
});

test('M12 every request goes only to Supabase Auth with the publishable apikey and the user OWN bearer token', async () => {
  const st = signedIn();
  const { a, c } = mk(st, { 'GET /user': user([{ id: 'f-9', factor_type: 'totp', status: 'verified' }]), 'POST /factors/f-9/challenge': [200, { id: 'ch-9' }],
    'POST /factors/f-9/verify': [200, { access_token: AAL2, refresh_token: 'r-new', expires_in: 3600 }] });
  await c.stepUp('654321');
  for (const x of a.calls) { assert.ok(x.url.startsWith(M.AUTH_URL + '/')); assert.ok(!/rest\/v1|service_role/.test(x.url)); assert.equal(x.headers.apikey, 'pk'); assert.equal(x.headers.Authorization, 'Bearer ' + AAL1); }
});

test('M13 mfa.html: textContent only, loads /js/mfa-client.js, only the anon publishable key, SVG data-URI guard, no logging, no CRM/REST calls', () => {
  const h = fs.readFileSync(path.join(ROOT, 'mfa.html'), 'utf8');
  assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML|document\.write|outerHTML\s*=/.test(h)); assert.ok(!/console\./.test(h));
  assert.match(h, /<script src="\/js\/mfa-client\.js"><\/script>/); assert.match(h, /\^data:image\\\/svg\\\+xml/);
  assert.ok(!/rest\/v1\/|\/\.netlify\/functions\//.test(h)); assert.ok(!/service_role/.test(h));
  const keys = h.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) || []; assert.equal(keys.length, 1);
  assert.equal(M.decodeJwt(keys[0]).role, 'anon');
  const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'); assert.ok(idx.includes(keys[0]), 'same publishable key as index.html');
  assert.match(h, /autocomplete="one-time-code"/);
});

test('M14 mfa-client.js: no storage of secrets, no logging, writes only the three existing session keys', () => {
  const j = fs.readFileSync(path.join(ROOT, 'js', 'mfa-client.js'), 'utf8');
  assert.ok(!/console\./.test(j)); assert.ok(!/secret[^\n]*setItem|setItem[^\n]*secret/i.test(j));
  assert.ok(!/setItem\((?!KEYS\[k\])/.test(j), 'every write goes through the three-key writeSession loop');
  assert.match(j, /const order = \['token', 'refresh', 'expires'\]/); assert.deepEqual(Object.keys(M.KEYS).sort(), ['expires', 'refresh', 'token']);
});

test('M15 crm.html (CRM sign-in = ADMIN password, aal1; Chief 1 Dec 3): plain aal2_required wording, no MFA link; still no keys/innerHTML', () => {
  const h = fs.readFileSync(path.join(ROOT, 'crm.html'), 'utf8');
  assert.ok(!/href="\/mfa\.html"/.test(h)); assert.match(h, /aal2_required: 'This action needs a stronger sign-in level/);
  assert.ok(!/eyJ[A-Za-z0-9_-]{10,}/.test(h)); assert.ok(!/\.innerHTML\s*=/.test(h));
});

// ---- -316 F1: identity / session / expiry continuity; cross-tab race. F2: all-or-nothing writes. ----
function verifyWith(st, verifyBody, onVerify) {
  return mk(st, { 'POST /factors/f-1/challenge': [200, { id: 'ch-1' }],
    'POST /factors/f-1/verify': () => { if (onVerify) onVerify(); return [200, verifyBody]; } });
}
const unchanged = async (st, p, code) => { const before = new Map(st.map); await assert.rejects(p, (e) => e.code === code); assert.deepEqual([...st.map], [...before]); };

test('M16 F1 different account (sub) or different session_id in the verified token -> refused, nothing written', async () => {
  for (const over of [{ sub: 'user-B' }, { session_id: 'sess-B' }, { sub: 'user-B', session_id: 'sess-B' }]) {
    const st = signedIn(); const { c } = verifyWith(st, ok2({ access_token: jwt({ ...ID, ...over, aal: 'aal2', exp: EXP }) })[1]);
    await unchanged(st, c.verifyCode('f-1', '123456'), 'verify_incomplete');
  }
});

test('M17 F1 Chief 2 reproduction: USER_B/SESSION_B aal2 token with exp in the past -> refused', async () => {
  const st = signedIn(); const { c } = verifyWith(st, { access_token: jwt({ ...ID, sub: 'user-B', session_id: 'sess-B', aal: 'aal2', exp: Math.floor(NOW / 1000) - 10 }), refresh_token: 'r-B', expires_in: 3600 });
  await unchanged(st, c.verifyCode('f-1', '123456'), 'verify_incomplete');
});

test('M18 F1 missing identity: original token without sub/session_id refused before network; response missing sub/session_id refused', async () => {
  { const st = signedIn(jwt({ aal: 'aal1', exp: EXP })); const { a, c } = verifyWith(st, ok2()[1]);
    await unchanged(st, c.verifyCode('f-1', '123456'), 'identity_unknown'); assert.equal(a.calls.length, 0); }
  for (const drop of ['sub', 'session_id']) {
    const p = { ...ID, aal: 'aal2', exp: EXP }; delete p[drop];
    const st = signedIn(); const { c } = verifyWith(st, ok2({ access_token: jwt(p) })[1]);
    await unchanged(st, c.verifyCode('f-1', '123456'), 'verify_incomplete');
  }
});

test('M19 F1 expiry: missing / past / near-expiry exp, future nbf, incoherent expires_in or expires_at, different iss/aud -> refused', async () => {
  const t = Math.floor(NOW / 1000);
  const cases = [
    { access_token: jwt({ ...ID, aal: 'aal2' }) },                                    // no exp
    { access_token: jwt({ ...ID, aal: 'aal2', exp: t - 1 }) },                         // expired
    { access_token: jwt({ ...ID, aal: 'aal2', exp: t + 30 }), expires_in: 30, expires_at: t + 30 },   // expires within 60 s
    { access_token: jwt({ ...ID, aal: 'aal2', exp: EXP, nbf: t + 3600 }) },            // not yet valid
    { expires_in: 86400 },                                                              // lifetime contradicts exp
    { expires_at: EXP + 7200 },                                                         // expires_at contradicts exp
    { access_token: jwt({ ...ID, iss: 'https://evil.example/auth/v1', aal: 'aal2', exp: EXP }) },
    { access_token: jwt({ ...ID, aud: 'anon', aal: 'aal2', exp: EXP }) },
  ];
  for (const over of cases) { const st = signedIn(); const { c } = verifyWith(st, ok2(over)[1]); await unchanged(st, c.verifyCode('f-1', '123456'), 'verify_incomplete'); }
});

test('M20 F1 cross-tab race: stored session changes while verify is in flight -> refused; the other tab session is left exactly as it is', async () => {
  for (const mutate of [(st) => st.setItem('torquehub_token', 'OTHER-TAB-TOKEN'), (st) => st.setItem('torquehub_refresh', 'other-refresh'), (st) => st.map.delete('torquehub_token')]) {
    const st = signedIn(); const { c } = verifyWith(st, ok2()[1], () => mutate(st));
    const p = c.verifyCode('f-1', '123456');
    await assert.rejects(p, (e) => e.code === 'session_changed');
    assert.notEqual(st.getItem('torquehub_token'), AAL2); assert.notEqual(st.getItem('torquehub_refresh'), 'r-new');
  }
});

// Programmable failing storage: setItem calls numbered from 1; removeItem/getItem behaviour per test.
function failingStore(failOn, opts) {
  const o = opts || {}; const st = signedIn(); let n = 0; const real = st.setItem; let reads = 0;
  st.setItem = (k, v) => { n++; if (failOn.includes(n)) throw new Error('QuotaExceededError'); return real(k, v); };
  st.removeItem = (k) => { if (o.removeThrows && o.removeThrows.includes(k)) throw new Error('SecurityError'); if (o.removeSilentNoop && o.removeSilentNoop.includes(k)) return; if (o.onRemove) o.onRemove(k, st); st.map.delete(k); };
  const realGet = st.getItem; st.getItem = (k) => { reads++; if (o.getThrowsAfter !== undefined && reads > o.getThrowsAfter) throw new Error('SecurityError'); return realGet(k); };
  return st;
}
const KS = ['torquehub_token', 'torquehub_refresh', 'torquehub_expires_at'];
test('M21 F2 storage failure on the 2nd or 3rd write -> previous session restored exactly; storage_failed; never aal2', async () => {
  for (const failAt of [2, 3]) {
    const st = failingStore([failAt]); const before = new Map(st.map); const { c } = verifyWith(st, ok2()[1]);
    await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_failed'); assert.deepEqual([...st.map], [...before]);
  }
});

test('M22 F2 write fails and parts of the restore fail -> outcome is either the previous session exactly (storage_failed) or all three keys absent (storage_failed_cleared), never a mix', async () => {
  for (const fails of [[2, 4], [3, 4], [2, 5], [3, 6], [1, 4, 5, 6], [2, 3], [3, 4, 5]]) {
    const st = failingStore(fails); const before = new Map(st.map); const { c } = verifyWith(st, ok2()[1]);
    let code; await c.verifyCode('f-1', '123456').catch((e) => { code = e.code; });
    if (code === 'storage_failed') assert.deepEqual([...st.map], [...before], 'restored exactly: ' + fails);
    else { assert.equal(code, 'storage_failed_cleared', 'fails ' + fails); for (const k of KS) assert.equal(st.getItem(k), null); }
  }
});

test('M23 F2 read-back mismatch after writing (storage silently altered) -> restored, storage_failed', async () => {
  const st = signedIn(); const real = st.setItem; st.setItem = (k, v) => real(k, k === 'torquehub_refresh' && v === 'r-new' ? 'tampered' : v);
  const before = new Map(st.map); const { c } = verifyWith(st, ok2()[1]);
  await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_failed'); assert.deepEqual([...st.map], [...before]);
});

test('M24 mfa.html: step-up hidden and a dashboard-recovery warning when more than one verified authenticator exists', () => {
  const h = fs.readFileSync(path.join(ROOT, 'mfa.html'), 'utf8');
  assert.match(h, /\$\('stepup'\)\.hidden = !\(s\.verified\.length === 1 && s\.aal !== 'aal2'\)/); assert.match(h, /Remove MFA factors/);
});

// ---- -318 F2: truthful cleanup reporting from read-back; UNRECOVERED / UNKNOWN STOP ----
test('M25 F2 write fails at the 1st, 2nd or 3rd key, restore succeeds -> storage_failed, previous session byte-identical', async () => {
  for (const failAt of [1, 2, 3]) {
    const st = failingStore([failAt]); const before = new Map(st.map); const { c } = verifyWith(st, ok2()[1]);
    await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_failed'); assert.deepEqual([...st.map], [...before]);
  }
});

test('M26 Chief 2 -318 counterexample: token written, refresh write fails, token restore fails, token remove fails -> storage_unrecovered (NOT "cleared"); residual reported', async () => {
  const st = failingStore([2, 3], { removeThrows: ['torquehub_token'] }); const { c } = verifyWith(st, ok2()[1]);
  await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_unrecovered' && /UNRECOVERED \/ UNKNOWN — STOP/.test(e.message) && Array.isArray(e.residual) && e.residual.includes('token'));
  assert.equal(st.getItem('torquehub_token'), AAL2, 'the residual new token is reported, not hidden');
});

test('M27 F2 restore of the token fails and removeItem throws for EACH key in turn -> storage_unrecovered naming exactly the residual key', async () => {
  for (const [key, name] of [['torquehub_token', 'token'], ['torquehub_refresh', 'refresh'], ['torquehub_expires_at', 'expires']]) {
    const st = failingStore([2, 3], { removeThrows: [key] }); const { c } = verifyWith(st, ok2()[1]);
    await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_unrecovered' && JSON.stringify(e.residual) === JSON.stringify([name]));
  }
});

test('M28 F2 silent removeItem failure (no exception, key stays) -> read-back catches it -> storage_unrecovered', async () => {
  const st = failingStore([2, 3], { removeSilentNoop: ['torquehub_refresh'] }); const { c } = verifyWith(st, ok2()[1]);
  await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_unrecovered' && e.residual.includes('refresh'));
});

test('M29 F2 storage becomes unreadable after the write -> never success or "cleared"; storage_unrecovered with residual "unreadable"', async () => {
  // reads before the write: start snapshot (3) + token checks (2 x 3) + race check (3) = 12; every later read throws
  const st = failingStore([], { getThrowsAfter: 12 }); const { c } = verifyWith(st, ok2()[1]);
  await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_unrecovered' && e.residual === 'unreadable');
});

test('M30 F2 storage unreadable at the start -> storage_unreadable before any network call; nothing written', async () => {
  const st = failingStore([], { getThrowsAfter: 0 }); const { a, c } = verifyWith(st, ok2()[1]);
  await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_unreadable'); assert.equal(a.calls.length, 0);
});

test('M31 F2 "cleared" is reported only when read-back shows all three keys absent', async () => {
  const st = failingStore([3, 4]); const { c } = verifyWith(st, ok2()[1]);
  await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_failed_cleared'); for (const k of KS) assert.equal(st.getItem(k), null);
});

test('M32 F2 cross-tab interleaving: another tab writes a token while we clear -> truthful storage_unrecovered, its token left in place', async () => {
  let once = false;
  const st = failingStore([3, 4], { onRemove: (k, s2) => { if (k === 'torquehub_expires_at' && !once) { once = true; s2.map.set('torquehub_token', 'OTHER-TAB'); } } });
  const { c } = verifyWith(st, ok2()[1]);
  await assert.rejects(c.verifyCode('f-1', '123456'), (e) => e.code === 'storage_unrecovered' && e.residual.includes('token'));
  assert.equal(st.getItem('torquehub_token'), 'OTHER-TAB');
});

test('M33 mfa.html: storage_unrecovered hides every action and shows the STOP state; no refresh/aal2 after any failure', () => {
  const h = fs.readFileSync(path.join(ROOT, 'mfa.html'), 'utf8');
  assert.match(h, /e\.code === 'storage_unrecovered'/); assert.match(h, /UNRECOVERED \/ UNKNOWN — STOP/);
  assert.equal((h.match(/catch \(e\) \{ fail\(e\); \}/g) || []).length, 3);
  for (const m of h.matchAll(/catch \(e\) \{ fail\(e\); \}/g)) assert.ok(!/refresh\(\)/.test(h.slice(m.index, m.index + 40)));
});
