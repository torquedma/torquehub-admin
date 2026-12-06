'use strict';
// CRM gateway — B5.1 least-privilege (Chief 1 -581, amended -599). POST { operation, data } with the Admin session bearer token.
// This function holds NO Supabase privileged key. It forwards the caller's own access token to PostgREST, so the
// database identifies the actor from the verified session (auth.uid()) and enforces every permission itself.
// Gateway checks (ADMIN_EMAILS, typed SEND, bounded limits) are defense in depth only. Lender email text and the copy policy
// live in the database (B5.1), so nothing here can make a draft look policy-clean.
// Secrets used here, only for an Owner send: RESEND_API_KEY and CRM_SEND_ATTEST_KEY (HMAC key also held, restricted, in the
// database). Only an outcome signed with that key can mark a draft sent or failed; anything else is held for reconciliation.
const SUPABASE_URL = 'https://bxsikkmqasydosmblzov.supabase.co';
const crypto = require('crypto');
const { makeResendTransport } = require('./lib/crm/transport-resend');
const json = (status, body) => ({ statusCode: status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

// Database refusals that mean "not allowed" (SQLSTATE 42501 raised by crm_ctx / crm_require_owner / API functions).
const DENY = /^(not_authenticated|token_expired|no_principal|session_not_active|owner_only|aal2_required|not_permitted|claim_nonce_invalid|claim_nonce_used|claim_not_yours|claim_not_this_session|claim_expired_only_unknown_allowed|permission denied)/;
const attest = (key, draft, nonce, outcome, pid) => crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(`${draft}|${nonce}|${outcome}|${pid || ''}`, 'utf8').digest('hex');

function rpcAsUser(token, publishableKey) {
  return async (fn, args) => {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: publishableKey, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(args || {}),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = String((body && (body.message || body.error)) || ('rpc_' + res.status));
      const e = new Error(msg); e.status = (res.status === 401 || res.status === 403 || DENY.test(msg)) ? 403 : 400; throw e;
    }
    return body;
  };
}

async function authenticate(event, publishableKey) {
  const h = event.headers || {}; const auth = h.authorization || h.Authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return { error: json(401, { error: 'missing token' }) };
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: publishableKey, Authorization: 'Bearer ' + token } });
  if (!r.ok) return { error: json(401, { error: 'invalid session' }) };
  const user = await r.json(); const email = String(user.email || '').toLowerCase();
  const allow = String(process.env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allow.length || !allow.includes(email)) return { error: json(403, { error: 'not authorized' }) };
  return { rpc: rpcAsUser(token, publishableKey) };
}

async function sendApproved({ rpc, data }) {
  if (process.env.CRM_SEND_ENABLED !== 'true') return json(409, { ok: false, error: 'send_disabled' });
  if (data.confirm !== 'SEND') return json(400, { error: 'explicit send confirmation required' });
  const key = String(process.env.CRM_SEND_ATTEST_KEY || '');
  if (!/^[0-9a-f]{64,}$/i.test(key)) return json(500, { error: 'attestation key missing' });          // fail closed before any claim
  let transport;
  try { transport = makeResendTransport({ apiKey: process.env.RESEND_API_KEY }); } catch (e) { return json(500, { error: e.message }); }
  const claim = await rpc('crm_api_claim_send', { p_draft: data.draft_id });   // Owner, aal, exact-hash approval AND copy policy enforced in SQL
  if (!claim.ok) return json(409, { ok: false, error: 'revalidation_failed', details: claim.errors });
  const record = (outcome, pid, err) => rpc('crm_api_record_send', { p_draft: data.draft_id, p_claim_nonce: claim.claim_nonce, p_outcome: outcome,
    p_provider_message_id: pid || null, p_error: err || null,
    p_attestation: outcome === 'unknown' ? null : attest(key, data.draft_id, claim.claim_nonce, outcome, pid) });
  let res;
  try {
    res = await transport({ from: claim.envelope.from, to: claim.envelope.to, cc: claim.envelope.cc, subject: claim.envelope.subject, text: claim.body, idempotencyKey: claim.idempotency_key });
  } catch (e) { await record('unknown', null, String(e.message || e)); return json(409, { ok: false, error: 'held_unknown_outcome' }); }
  if (res && res.id) { await record('sent', res.id); return json(200, { ok: true, provider_message_id: res.id, label: 'provider_accepted_not_confirmed_received' }); }
  if (res && res.rejected) { await record('failed', null, res.error || 'rejected'); return json(409, { ok: false, error: 'failed' }); }
  await record('unknown', null, 'no_provider_id'); return json(409, { ok: false, error: 'held_unknown_outcome' });
}

const OPS = {
  async me({ rpc }) { return json(200, { ...(await rpc('crm_api_me', {})), send_enabled: process.env.CRM_SEND_ENABLED === 'true' }); },
  async inbox({ rpc, data }) { return json(200, { items: await rpc('crm_api_inbox', { p_pipeline: data.pipeline || null }) }); },
  async detail({ rpc, data }) { return json(200, await rpc('crm_api_detail', { p_opportunity: data.opportunity_id })); },
  async contacts({ rpc, data }) { return json(200, { contacts: await rpc('crm_api_contacts', { p_kind: data.kind == null ? null : String(data.kind) }) }); },
  async exceptions({ rpc }) { return json(200, await rpc('crm_api_exceptions', {})); },
  async process_queue({ rpc, data }) {
    const limit = Math.max(1, Math.min(25, parseInt(data.limit, 10) || 1));   // Chief 504: manual first; SQL clamps again
    return json(200, await rpc('crm_api_process_queue', { p_limit: limit }));
  },
  async create_draft({ rpc, data }) {
    const r = await rpc('crm_api_create_draft', { p_inquiry: data.inquiry_id });   // text + policy built in SQL
    return json(200, { draft_id: r.draft_id, policy: r.policy });
  },
  async approve_draft({ rpc, data }) {
    return json(200, { result: await rpc('crm_api_approve_draft', { p_draft: data.draft_id, p_presented_hash: String(data.presented_hash || '') }) });
  },
  async send_draft({ rpc, data }) { return sendApproved({ rpc, data }); },
  async reconcile_send({ rpc, data }) {
    if (!['sent', 'failed'].includes(data.outcome)) return json(400, { error: 'outcome must be sent or failed' });
    return json(200, { result: await rpc('crm_api_reconcile_send', { p_draft: data.draft_id, p_outcome: data.outcome, p_provider_message_id: data.provider_message_id || null, p_note: data.note || null }) });
  },
  async verify_recipient({ rpc, data }) {
    return json(200, { result: await rpc('crm_api_verify_recipient', { p_recipient: data.recipient_id, p_source: String(data.source || '') }) });
  },
  async record_activity({ rpc, data }) {                                    // WF1: manual dealer/lender routing, calls, texts, notes (Owner-reported)
    return json(200, { activity_id: await rpc('crm_api_record_activity', { p_opportunity: data.opportunity_id, p_kind: String(data.kind || ''),
      p_method: data.method == null ? null : String(data.method), p_recipient: data.recipient == null ? null : String(data.recipient),
      p_body: data.body == null ? null : String(data.body), p_occurred_at: data.occurred_at || null }) });
  },
  async set_stage({ rpc, data }) {                                          // WF1: stage, outcome reason, follow-up date (expected stage = concurrency guard)
    return json(200, await rpc('crm_api_set_stage', { p_opportunity: data.opportunity_id, p_expected_stage: String(data.expected_stage || ''),
      p_stage: String(data.stage || ''), p_outcome_reason: data.outcome_reason == null ? null : String(data.outcome_reason),
      p_next_action_at: data.next_action_at || null, p_clear_next_action: data.clear_next_action === true }));
  },
  async activate_assignments_bulk({ rpc, data }) {                          // WF1: verified, non-TTS rows only (enforced in SQL)
    const ids = Array.isArray(data.assignment_ids) ? data.assignment_ids.map(String).slice(0, 50) : [];
    return json(200, await rpc('crm_api_activate_assignments_bulk', { p_assignments: ids, p_approval_ref: String(data.approval_ref || '') }));
  },
  async lead_totals({ rpc, data }) {                                        // MP1: owner-only counts (lifetime, month, day window <= 92, source, dealer)
    const iso = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
    return json(200, await rpc('crm_api_lead_totals', { p_from: iso(data.from), p_to: iso(data.to) }));
  },
  async activate_assignment({ rpc, data }) {
    return json(200, { result: await rpc('crm_api_activate_assignment', { p_assignment: data.assignment_id, p_approval_ref: String(data.approval_ref || ''), p_contract_ref: data.contract_ref || null }) });
  },
};

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  const publishableKey = process.env.SUPABASE_ANON_KEY;            // public value; never a privileged key
  if (!publishableKey) return json(500, { error: 'server misconfigured' });
  let req; try { req = JSON.parse(event.body || '{}'); } catch (_) { return json(400, { error: 'bad json' }); }
  const op = Object.prototype.hasOwnProperty.call(OPS, req.operation) ? OPS[req.operation] : null;
  if (!op) return json(400, { error: 'unknown operation' });
  try {
    const a = await authenticate(event, publishableKey); if (a.error) return a.error;
    return await op({ rpc: a.rpc, data: req.data || {} });
  } catch (e) { return json(e.status === 403 ? 403 : e.status && e.status < 500 ? 400 : 500, { error: String(e.message || e) }); }
};
