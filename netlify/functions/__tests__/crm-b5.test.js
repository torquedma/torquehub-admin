'use strict';
// CRM B5.1 unit tests (no database). Resend adapter mapping (unchanged module, tests carried from 4C), B5 gateway:
// holds no privileged key, forwards the caller's own token, maps database refusals, keeps defense-in-depth checks;
// contacts default filter; crm.html safety. Effective database permissions are tested separately (scratch harness).
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path');
const { makeResendTransport } = require('../lib/crm/transport-resend');
const quiet = async (fn) => { const o = [console.log, console.warn, console.error]; console.log = console.warn = console.error = () => {}; try { return await fn(); } finally { [console.log, console.warn, console.error] = o; } };

const mk = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
test('T1 Resend: 200 with id -> accepted; idempotency header + bearer sent; body fields', async () => {
  let seen; const t = makeResendTransport({ apiKey: 'k', fetchImpl: async (u, o) => { seen = { u, o }; return mk(200, { id: 're_1' })(); } });
  assert.deepEqual(await t({ from: 'leads@torquedma.com', to: ['a@x'], cc: ['leads@torquedma.com'], subject: 's', text: 'b', idempotencyKey: 'd:1' }), { id: 're_1' });
  assert.equal(seen.o.headers['Idempotency-Key'], 'd:1'); assert.equal(seen.o.headers.Authorization, 'Bearer k');
  assert.deepEqual(JSON.parse(seen.o.body).cc, ['leads@torquedma.com']);
});
test('T2 Resend: 422/400/403 -> rejected (definite failure)', async () => {
  for (const s of [400, 403, 422]) assert.equal((await makeResendTransport({ apiKey: 'k', fetchImpl: mk(s, { message: 'bad' }) })({ idempotencyKey: 'x' })).rejected, true);
});
test('T3 Resend: 408/409/429/500/503/network -> throws (outcome unknown, never retried)', async () => {
  for (const s of [408, 409, 429, 500, 503]) await assert.rejects(makeResendTransport({ apiKey: 'k', fetchImpl: mk(s, {}) })({ idempotencyKey: 'x' }), /outcome_unknown/);
  await assert.rejects(makeResendTransport({ apiKey: 'k', fetchImpl: async () => { throw new Error('ECONNRESET'); } })({ idempotencyKey: 'x' }), /ECONNRESET/);
});
test('T4 Resend: timeout aborts -> throws; missing key or idempotency key refused', async () => {
  const slow = (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  await assert.rejects(makeResendTransport({ apiKey: 'k', fetchImpl: slow, timeoutMs: 20 })({ idempotencyKey: 'x' }), /aborted/);
  assert.throws(() => makeResendTransport({ apiKey: '' }), /resend_api_key_missing/);
  await assert.rejects(makeResendTransport({ apiKey: 'k', fetchImpl: mk(200, { id: 'x' }) })({}), /idempotency_key_required/);
});
// B5 gateway with a fetch router: records every outbound request (no database needed)
const ANON = 'anon-public-key';
function router({ users = {}, rpc = () => ({ ok: true, status: 200, body: {} }) } = {}) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    calls.push({ url, headers: opts.headers || {}, body: opts.body });
    if (url.endsWith('/auth/v1/user')) { const tok = (opts.headers.Authorization || '').slice(7); const u = users[tok]; return u ? { ok: true, json: async () => u } : { ok: false, status: 401, json: async () => ({}) }; }
    const m = url.match(/\/rest\/v1\/rpc\/(\w+)$/);
    if (m) { const r = rpc(m[1], JSON.parse(opts.body || '{}'), opts.headers); return { ok: r.ok !== false, status: r.status || 200, json: async () => r.body }; }
    if (url === 'https://api.resend.com/emails') return { ok: true, status: 200, json: async () => ({ id: 're_1' }) };
    throw new Error('unexpected ' + url);
  };
  return calls;
}
function env(over = {}) {
  for (const k of ['SUPABASE_SERVICE_ROLE_KEY', 'CRM_SEND_ENABLED', 'RESEND_API_KEY', 'CRM_BLOCKED_PHONES', 'CRM_SEND_ATTEST_KEY']) delete process.env[k];
  Object.assign(process.env, { SUPABASE_ANON_KEY: ANON, ADMIN_EMAILS: 'owner@example.com,staff@example.com' }, over);
}
const H = require('../crm.js');
const call = (tok, operation, data) => quiet(() => H.handler({ httpMethod: 'POST', headers: { authorization: tok ? 'Bearer ' + tok : '' }, body: JSON.stringify({ operation, data }) }));
const USERS = { 'tok-owner': { email: 'owner@example.com' }, 'tok-staff': { email: 'staff@example.com' }, 'tok-other': { email: 'stranger@example.com' } };

test('U1 source: crm.js never reads or references the service-role key', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'crm.js'), 'utf8');
  assert.ok(!/SERVICE_ROLE/i.test(src)); assert.ok(!/svcKey/.test(src));
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'lib', 'crm', 'send.js')), 'obsolete service-key orchestrator removed');
});
test('U2 every Supabase request carries the CALLER token and the public key, even if a service key is present in env', async () => {
  env({ SUPABASE_SERVICE_ROLE_KEY: 'SVC-SECRET' });
  const calls = router({ users: USERS, rpc: () => ({ body: [] }) });
  assert.equal((await call('tok-staff', 'inbox')).statusCode, 200);
  const sb = calls.filter((c) => c.url.includes('supabase.co'));
  assert.ok(sb.length >= 2);
  for (const c of sb) { assert.equal(c.headers.apikey, ANON); assert.equal(c.headers.Authorization, 'Bearer tok-staff'); assert.ok(!JSON.stringify(c).includes('SVC-SECRET')); }
});
test('U3 no actor or role parameter is ever sent to the database', async () => {
  env(); const seen = [];
  router({ users: USERS, rpc: (fn, args) => { seen.push({ fn, args }); return { body: fn === 'crm_api_detail' ? { inquiries: [], unit: null } : 'ok' }; } });
  for (const [op, d] of [['approve_draft', { draft_id: 'd', presented_hash: 'h', actor: 'x', p_actor: 'x' }], ['verify_recipient', { recipient_id: 'r', source: 's', role: 'owner' }],
    ['activate_assignment', { assignment_id: 'a', approval_ref: 'r' }], ['reconcile_send', { draft_id: 'd', outcome: 'failed' }], ['process_queue', { limit: 3 }], ['detail', { opportunity_id: 'o' }]])
    await call('tok-owner', op, d);
  for (const s of seen) for (const k of Object.keys(s.args)) assert.ok(!/actor|role|principal|user|finance/i.test(k), s.fn + ':' + k);
  assert.ok(seen.every((s) => s.fn.startsWith('crm_api_')));
});
test('U4 missing/invalid token 401; non-admin email 403; missing public key 500 (fail closed)', async () => {
  env(); router({ users: USERS });
  assert.equal((await call('', 'inbox')).statusCode, 401);
  assert.equal((await call('tok-bad', 'inbox')).statusCode, 401);
  assert.equal((await call('tok-other', 'inbox')).statusCode, 403);
  env({ SUPABASE_ANON_KEY: '' }); assert.equal((await call('tok-owner', 'inbox')).statusCode, 500);
});
test('U5 database refusals (42501 messages) surface as 403 with the reason', async () => {
  env();
  for (const msg of ['owner_only', 'aal2_required', 'no_principal', 'session_not_active', 'permission denied for function crm_api_approve_draft']) {
    router({ users: USERS, rpc: () => ({ ok: false, status: 400, body: { message: msg } }) });
    const r = await call('tok-staff', 'approve_draft', { draft_id: 'd', presented_hash: 'h' });
    assert.equal(r.statusCode, 403, msg); assert.equal(JSON.parse(r.body).error, msg);
  }
});
test('U6 send: OFF by default (no claim RPC); typed SEND required', async () => {
  env({ RESEND_API_KEY: 'k' }); let calls = router({ users: USERS });
  assert.equal(JSON.parse((await call('tok-owner', 'send_draft', { draft_id: 'd', confirm: 'SEND' })).body).error, 'send_disabled');
  assert.ok(!calls.some((c) => /crm_api_claim_send/.test(c.url)));
  env({ RESEND_API_KEY: 'k', CRM_SEND_ENABLED: 'true' }); calls = router({ users: USERS });
  assert.equal((await call('tok-owner', 'send_draft', { draft_id: 'd' })).statusCode, 400);
  assert.ok(!calls.some((c) => /crm_api_claim_send/.test(c.url)));
});
const KEY = 'ab'.repeat(32);
test('U7 send: nonce returned with the result, outcome HMAC-attested with the gateway key; provider id labelled not-confirmed-received', async () => {
  env({ RESEND_API_KEY: 'k', CRM_SEND_ENABLED: 'true', CRM_SEND_ATTEST_KEY: KEY }); const seen = [];
  const claim = { ok: true, claim_nonce: 'N1', envelope: { from: 'leads@torquedma.com', to: ['l@x'], cc: ['leads@torquedma.com'], subject: 's' }, body: 'b', idempotency_key: 'd:1' };
  router({ users: USERS, rpc: (fn, args) => { seen.push({ fn, args }); return { body: fn === 'crm_api_claim_send' ? claim : 'sent' }; } });
  const r = JSON.parse((await call('tok-owner', 'send_draft', { draft_id: 'd', opportunity_id: 'o', confirm: 'SEND' })).body);
  assert.equal(r.label, 'provider_accepted_not_confirmed_received');
  const rec = seen.find((s) => s.fn === 'crm_api_record_send');
  assert.equal(rec.args.p_claim_nonce, 'N1'); assert.equal(rec.args.p_outcome, 'sent');
  const expect = require('crypto').createHmac('sha256', Buffer.from(KEY, 'hex')).update('d|N1|sent|re_1', 'utf8').digest('hex');
  assert.equal(rec.args.p_attestation, expect);
  assert.ok(!seen.some((s) => s.fn === 'crm_api_detail'), 'no JS policy pass-through: the database decides at claim');
});
test('U7b send: missing/short attestation key fails closed BEFORE any claim or provider call', async () => {
  for (const k of [undefined, '', 'abc', 'zz'.repeat(32)]) {
    env({ RESEND_API_KEY: 'k', CRM_SEND_ENABLED: 'true', ...(k === undefined ? {} : { CRM_SEND_ATTEST_KEY: k }) });
    const calls = router({ users: USERS });
    const r = await call('tok-owner', 'send_draft', { draft_id: 'd', confirm: 'SEND' });
    assert.equal(r.statusCode, 500, String(k)); assert.ok(!calls.some((c) => /crm_api_claim_send|resend\.com/.test(c.url)));
  }
});
test('U7c unknown outcome is recorded without an attestation (nothing to attest)', async () => {
  env({ RESEND_API_KEY: 'k', CRM_SEND_ENABLED: 'true', CRM_SEND_ATTEST_KEY: KEY }); const seen = [];
  const claim = { ok: true, claim_nonce: 'N2', envelope: { from: 'a', to: ['b'], cc: ['c'], subject: 's' }, body: 'b', idempotency_key: 'd:1' };
  global.fetch = async (url, opts = {}) => {
    if (url.endsWith('/auth/v1/user')) return { ok: true, json: async () => USERS['tok-owner'] };
    const m = url.match(/\/rest\/v1\/rpc\/(\w+)$/); if (m) { seen.push({ fn: m[1], args: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => (m[1] === 'crm_api_claim_send' ? claim : 'held_unknown') }; }
    return { ok: false, status: 503, json: async () => ({}) };
  };
  const r = JSON.parse((await call('tok-owner', 'send_draft', { draft_id: 'd', confirm: 'SEND' })).body);
  assert.equal(r.error, 'held_unknown_outcome'); const rec = seen.find((s) => s.fn === 'crm_api_record_send');
  assert.equal(rec.args.p_outcome, 'unknown'); assert.equal(rec.args.p_attestation, null);
});
test('U7d create_draft sends ONLY the inquiry id (no subject, body or policy from the gateway)', async () => {
  env(); const seen = []; router({ users: USERS, rpc: (fn, args) => { seen.push({ fn, args }); return { body: { draft_id: 'x', policy: { pass: true } } }; } });
  await call('tok-staff', 'create_draft', { opportunity_id: 'o', inquiry_id: 'i', subject: 'evil', body: 'evil', policy_pass: true });
  assert.deepEqual(seen, [{ fn: 'crm_api_create_draft', args: { p_inquiry: 'i' } }]);
  for (const f of ['copy-policy.js', 'lender-template.js']) assert.ok(!fs.existsSync(path.join(__dirname, '..', 'lib', 'crm', f)), f + ' removed (database is the single source)');
});
test('U8 manual processing clamped to 1..25 at the gateway (SQL clamps again)', async () => {
  env(); const seen = []; router({ users: USERS, rpc: (fn, a) => { seen.push(a); return { body: {} }; } });
  await call('tok-owner', 'process_queue', { limit: 9999 }); await call('tok-owner', 'process_queue', {});
  assert.deepEqual(seen.map((a) => a.p_limit), [25, 1]);
});
test('U9 unknown or inherited operation names rejected', async () => {
  env(); router({ users: USERS });
  for (const op of ['constructor', '__proto__', 'toString', 'drop']) assert.equal((await call('tok-owner', op)).statusCode, 400, op);
});
test('U10 admin-read default contacts filter excludes CRM kinds (unchanged from 4C)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'admin-read.js'), 'utf8');
  assert.match(src, /or=\(kind\.is\.null,kind\.not\.in\.\(buyer,seller,lender\)\)/);
});
test('U11 crm.html: no direct table REST, no embedded keys, textContent rendering, exact-hash approve, typed SEND, server-decided owner actions', () => {
  const h = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'crm.html'), 'utf8');
  assert.ok(!/rest\/v1\//.test(h)); assert.ok(!/eyJ[A-Za-z0-9_-]{10,}/.test(h)); assert.ok(!/\.innerHTML\s*=/.test(h)); assert.ok(!/insertAdjacentHTML|document\.write/.test(h));
  assert.match(h, /\/\.netlify\/functions\/crm/); assert.match(h, /presented_hash: dr\.current_hash/); assert.match(h, /!== 'SEND'/);
  assert.match(h, /lender receipt (is )?not confirmed/i); assert.ok(!/ME\.role === 'owner'/.test(h)); assert.match(h, /ME\.owner_actions_allowed/);
});
