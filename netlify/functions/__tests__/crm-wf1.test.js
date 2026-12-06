'use strict';
// CRM-WF1 ADMIN unit tests (no database): the three new gateway operations forward only their own parameters to the matching
// crm_api_* function with the caller's token; bulk ids are capped; crm.html keeps the B5 safety rules and the WF1 UI rules.
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path');
const quiet = async (fn) => { const o = [console.log, console.warn, console.error]; console.log = console.warn = console.error = () => {}; try { return await fn(); } finally { [console.log, console.warn, console.error] = o; } };
const ANON = 'anon-public-key';
function router(rpc) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    calls.push({ url, headers: opts.headers || {}, body: opts.body });
    if (url.endsWith('/auth/v1/user')) return { ok: true, json: async () => ({ email: 'owner@example.com' }) };
    const m = url.match(/\/rest\/v1\/rpc\/(\w+)$/);
    if (m) { const r = rpc(m[1], JSON.parse(opts.body || '{}')); return { ok: true, status: 200, json: async () => r }; }
    throw new Error('unexpected ' + url);
  };
  return calls;
}
function env() { for (const k of ['SUPABASE_SERVICE_ROLE_KEY', 'CRM_SEND_ENABLED', 'RESEND_API_KEY', 'CRM_SEND_ATTEST_KEY']) delete process.env[k];
  Object.assign(process.env, { SUPABASE_ANON_KEY: ANON, ADMIN_EMAILS: 'owner@example.com' }); }
const H = require('../crm.js');
const call = (operation, data) => quiet(() => H.handler({ httpMethod: 'POST', headers: { authorization: 'Bearer tok-owner' }, body: JSON.stringify({ operation, data }) }));

test('W1 record_activity -> crm_api_record_activity with exactly its six parameters; caller token + public key', async () => {
  env(); const seen = []; const calls = router((fn, a) => { seen.push({ fn, a }); return 'act-1'; });
  const r = await call('record_activity', { opportunity_id: 'o', kind: 'seller_notification', method: 'phone', recipient: 'Dealer', body: 'n', actor: 'x', p_actor: 'x' });
  assert.equal(r.statusCode, 200); assert.equal(JSON.parse(r.body).activity_id, 'act-1');
  assert.equal(seen[0].fn, 'crm_api_record_activity');
  assert.deepEqual(Object.keys(seen[0].a).sort(), ['p_body', 'p_kind', 'p_method', 'p_occurred_at', 'p_opportunity', 'p_recipient']);
  for (const c of calls.filter((c) => /rest\/v1/.test(c.url))) { assert.equal(c.headers.apikey, ANON); assert.equal(c.headers.Authorization, 'Bearer tok-owner'); }
});
test('W2 set_stage forwards the expected stage (concurrency guard) and nothing identity-related', async () => {
  env(); const seen = []; router((fn, a) => { seen.push({ fn, a }); return { stage: 'contacted' }; });
  await call('set_stage', { opportunity_id: 'o', expected_stage: 'new', stage: 'contacted', next_action_at: '2026-12-07T13:00:00Z', role: 'owner' });
  assert.equal(seen[0].fn, 'crm_api_set_stage'); assert.equal(seen[0].a.p_expected_stage, 'new');
  for (const k of Object.keys(seen[0].a)) assert.ok(!/actor|role|principal|user|finance/i.test(k), k);
});
test('W3 activate_assignments_bulk caps at 50 ids and forwards only ids + approval reference', async () => {
  env(); const seen = []; router((fn, a) => { seen.push({ fn, a }); return { activated: 1 }; });
  await call('activate_assignments_bulk', { assignment_ids: Array.from({ length: 80 }, (_, i) => 'a' + i), approval_ref: 'R', contract_ref: 'should-not-pass' });
  assert.equal(seen[0].fn, 'crm_api_activate_assignments_bulk'); assert.equal(seen[0].a.p_assignments.length, 50);
  assert.deepEqual(Object.keys(seen[0].a).sort(), ['p_approval_ref', 'p_assignments']);
});
test('W4 crm.html: B5 safety rules kept; Send only when sending is enabled; Process only when released; Leads Log record + reconciliation shown, no Messenger link; no MFA wording', () => {
  const h = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'crm.html'), 'utf8');
  assert.ok(!/\.innerHTML\s*=/.test(h)); assert.ok(!/insertAdjacentHTML|document\.write/.test(h)); assert.ok(!/rest\/v1\//.test(h)); assert.ok(!/eyJ[A-Za-z0-9_-]{10,}/.test(h));
  assert.match(h, /ME\.owner_actions_allowed && ME\.send_enabled && dr\.state === 'owner_approved'/);
  assert.match(h, /ME\.processing_enabled && ME\.owner_actions_allowed/); assert.match(h, /if \(!x\.processing_enabled\)/);
  assert.match(h, /'Leads Log record', m\.leads_log_record/); assert.match(h, /m\.needs_reconciliation/); assert.ok(!/thread_url/.test(h));
  assert.ok(!/MFA/.test(h)); assert.match(h, /torque_hub_marketplace: 'Facebook Marketplace'/);
  assert.ok(!/alert\(JSON\.stringify/.test(h));
});
