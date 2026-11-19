'use strict';
// CRM Stage 4C: Resend transport adapter. One HTTP call; never retries. Outcome mapping:
//   2xx with id            -> { id }                       (provider ACCEPTED — not proof the lender received it)
//   4xx (not 408/409/429)  -> { rejected: true, error }    (definite failure)
//   408/409/429/5xx/network/timeout -> throws               (outcome UNKNOWN -> held for Owner reconciliation)
const RESEND_URL = 'https://api.resend.com/emails';
function makeResendTransport({ apiKey, fetchImpl = fetch, timeoutMs = 10000 }) {
  if (!apiKey) throw new Error('resend_api_key_missing');
  return async function transport({ from, to, cc, subject, text, idempotencyKey }) {
    if (!idempotencyKey) throw new Error('idempotency_key_required');
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(RESEND_URL, {
        method: 'POST', signal: ac.signal,
        headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ from, to, cc, subject, text }),
      });
    } finally { clearTimeout(t); }
    let body = null; try { body = await res.json(); } catch (_) {}
    if (res.ok && body && body.id) return { id: body.id };
    if (res.status >= 400 && res.status < 500 && ![408, 409, 429].includes(res.status)) {
      return { rejected: true, error: 'http_' + res.status + (body && body.message ? ': ' + String(body.message).slice(0, 200) : '') };
    }
    throw new Error('outcome_unknown_http_' + res.status);
  };
}
module.exports = { makeResendTransport, RESEND_URL };
