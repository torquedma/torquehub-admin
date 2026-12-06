'use strict';
// CRM-MP1 ADMIN unit tests (no database): lead_totals forwards only validated ISO dates to crm_api_lead_totals with the caller's
// token; crm.html shows the totals view and the historical-Marketplace Exceptions lines using textContent only.
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path');
const quiet = async (fn) => { const o = [console.log, console.warn, console.error]; console.log = console.warn = console.error = () => {}; try { return await fn(); } finally { [console.log, console.warn, console.error] = o; } };
const ANON = 'anon-public-key';
function router(rpc) { const calls = []; global.fetch = async (url, opts = {}) => { calls.push({ url, headers: opts.headers || {}, body: opts.body });
  if (url.endsWith('/auth/v1/user')) return { ok: true, json: async () => ({ email: 'owner@example.com' }) };
  const m = url.match(/\/rest\/v1\/rpc\/(\w+)$/); if (m) { const r = rpc(m[1], JSON.parse(opts.body || '{}')); return { ok: true, status: 200, json: async () => r }; }
  throw new Error('unexpected ' + url); }; return calls; }
function env() { for (const k of ['SUPABASE_SERVICE_ROLE_KEY', 'CRM_SEND_ENABLED', 'RESEND_API_KEY', 'CRM_SEND_ATTEST_KEY']) delete process.env[k];
  Object.assign(process.env, { SUPABASE_ANON_KEY: ANON, ADMIN_EMAILS: 'owner@example.com' }); }
const H = require('../crm.js');
const call = (operation, data) => quiet(() => H.handler({ httpMethod: 'POST', headers: { authorization: 'Bearer tok-owner' }, body: JSON.stringify({ operation, data }) }));
test('MP1-A lead_totals -> crm_api_lead_totals(p_from, p_to) only; non-ISO input becomes null; caller token + public key', async () => {
  env(); const seen = []; const calls = router((fn, a) => { seen.push({ fn, a }); return { contract: 'crm_api_lead_totals.v1' }; });
  const r = await call('lead_totals', { from: '2026-11-05', to: '2026-12-05', dealer: 'x', p_actor: 'x' });
  assert.equal(r.statusCode, 200); assert.equal(seen[0].fn, 'crm_api_lead_totals'); assert.deepEqual(seen[0].a, { p_from: '2026-11-05', p_to: '2026-12-05' });
  await call('lead_totals', { from: "2026-11-05'; drop", to: 5 }); assert.deepEqual(seen[1].a, { p_from: null, p_to: null });
  for (const c of calls.filter((c) => /rest\/v1/.test(c.url))) { assert.equal(c.headers.apikey, ANON); assert.equal(c.headers.Authorization, 'Bearer tok-owner'); }
});
test('MP1-B crm.html: Lead totals view, historical Marketplace lines, still no innerHTML', () => {
  const h = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'crm.html'), 'utf8');
  assert.match(h, /data-view="totals">Lead totals</); assert.match(h, /totals: showTotals/); assert.match(h, /api\('lead_totals'/);
  assert.match(h, /historical_marketplace/); assert.match(h, /with new buyer activity/); assert.match(h, /still parked; answer in the Marketplace inbox/);
  assert.ok(!/\.innerHTML\s*=/.test(h));
});
