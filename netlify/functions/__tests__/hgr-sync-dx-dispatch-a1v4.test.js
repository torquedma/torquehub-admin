'use strict';
// hgr-sync-dx-dispatch-a1v4.test.js - Security 7c A1 v4 (Chief 1 -048/-049/-050). The hgr-sync -> generate-dx-background
// chain: (1) sends X-Torque-Internal-Secret from TORQUE_INTERNAL_SECRET, never logs or returns it; (2) STOPS DX dispatch
// when the sender secret is missing or < 32 chars while the rest of the sync runs and the stop is exposed; (3) plans at
// most 50 stocks per run (rest DEFERRED, pending) into invocations of <= 10 stocks and <= 2000 URL chars, every distinct
// stock exactly once; (4) isolates per-batch failure and bounds each receipt request; (5) treats ANY unroutable stock as a
// dispatch HOLD with full accounting; (6) records verified insert receipts and retry prestate; (7) sends non-secret run
// correlation (run id, batch i/n) and logs a stock-set digest per batch.
// Runs the REAL hgr-sync handler with the HGR feed, Supabase REST and fetch stubbed. No network, no database.
// Values are synthetic. Run: node --test netlify/functions/__tests__/hgr-sync-dx-dispatch-a1v4.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const HGR_PATH = require.resolve('../hgr-sync.js');
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test';
const SECRET = 'synthetic-internal-secret-value-for-tests-only-0001'; // >= 32 chars
const DX = 'https://hub.torquedma.com/.netlify/functions/generate-dx-background';
const siteParse = (url) => { const v = new URL(url).searchParams.get('stocks'); return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : null; };
const sha = (list) => crypto.createHash('sha256').update(list.slice().sort().join('\n')).digest('hex').slice(0, 16);

function feedXml(units) {
  return '<rss>' + units.map((u) => '<item><stocknumber>' + u + '</stocknumber><year>2024</year>'
    + '<manufacturer>Big Tex</manufacturer><model_name>14GN-25 Gooseneck Dump</model_name><model_type>Dump Trailer</model_type>'
    + '<price>15995</price><usage>New</usage><description>Dump trailer.</description><vin></vin></item>').join('') + '</rss>';
}
const row = (stock, over) => Object.assign({ stock, sold: false, subcategory_locked: false, model_locked: false, vin_locked: false,
  dx_locked: false, status: 'published', completion_state: 'complete', completion_attempts: 0, completion_attempted_at: null, photos: [] }, over);
const retryRow = (stock, attempts) => row(stock, { status: 'draft', completion_state: 'retryable', completion_attempts: attempts || 1, completion_attempted_at: '2026-11-20T06:01:00Z' });

let nextId = 1000;
async function runHgr({ units, rows, secret, fetchFail, insertEcho, fetchOverride }) {
  const fetches = [], logs = [], errors = [], posts = [];
  const origGet = https.get, origReq = https.request, origFetch = global.fetch;
  const had = Object.prototype.hasOwnProperty.call(process.env, 'TORQUE_INTERNAL_SECRET');
  const saved = process.env.TORQUE_INTERNAL_SECRET;
  if (secret === undefined) delete process.env.TORQUE_INTERNAL_SECRET; else process.env.TORQUE_INTERNAL_SECRET = secret;
  https.get = (url, cb) => { const res = new EventEmitter(); setImmediate(() => { cb(res); res.emit('data', feedXml(units)); res.emit('end'); }); return new EventEmitter(); };
  https.request = (opts, cb) => {
    const req = new EventEmitter(); let body = '';
    req.write = (d) => { body += d; };
    req.end = () => setImmediate(() => {
      let out = '[]';
      if (opts.method === 'GET') out = JSON.stringify(rows);
      if (opts.method === 'POST') {
        const sent = JSON.parse(body); posts.push(sent);
        // PostgREST return=representation: the inserted row with DB defaults filled in.
        const rep = sent.map((r) => Object.assign({ id: nextId++, created_at: '2026-11-27T06:00:05Z', sold: false, dx_locked: false,
          description_source: null, completion_attempted_at: null }, r));
        out = JSON.stringify(insertEcho ? insertEcho(rep) : rep);
      }
      const res = new EventEmitter(); res.statusCode = opts.method === 'POST' ? 201 : 200; cb(res); res.emit('data', out); res.emit('end');
    });
    return req;
  };
  global.fetch = fetchOverride ? (url, opts) => { fetches.push({ url: String(url), opts }); return fetchOverride(url, opts); } : async (url, opts) => {
    fetches.push({ url: String(url), opts });
    const n = fetches.length;
    const f = fetchFail && fetchFail[n];
    if (f === 'throw') throw new Error('synthetic network failure');
    if (f === 'timeout') { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }
    return { ok: true, status: f || 202, text: async () => '' };
  };
  const q = [console.log, console.warn, console.error];
  const fmt = (a) => a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.log = console.warn = (...a) => logs.push(fmt(a));
  console.error = (...a) => { const l = fmt(a); logs.push(l); errors.push(l); };
  delete require.cache[HGR_PATH];
  let r;
  try { r = await require(HGR_PATH).handler({}); } finally {
    [console.log, console.warn, console.error] = q;
    https.get = origGet; https.request = origReq; global.fetch = origFetch;
    if (had) process.env.TORQUE_INTERNAL_SECRET = saved; else delete process.env.TORQUE_INTERNAL_SECRET;
  }
  assert.equal(r.statusCode, 200, r.body);
  const body = JSON.parse(r.body);
  return { r, body, fetches, logs, errors, posts, dx: fetches.filter((f) => f.url.startsWith(DX + '?')) };
}
const newUnits = (n, p) => Array.from({ length: n }, (_, i) => (p || 'N') + String(i).padStart(4, '0'));
const hgr = (u) => 'HGR-' + u;
function assertBatchesCover(dx, expected) {
  const seen = [];
  for (const f of dx) {
    const list = siteParse(f.url);
    assert.ok(list.length >= 1 && list.length <= 10, 'batch size ' + list.length);
    assert.ok(f.url.length <= 2000, 'url length ' + f.url.length);
    seen.push(...list);
  }
  assert.equal(new Set(seen).size, seen.length, 'no stock sent twice in one run');
  assert.deepEqual(seen.slice().sort(), expected.slice().sort(), 'every planned stock sent exactly once');
}
function assertAccounting(d) {
  const a = d.accounting;
  assert.equal(a.dispatched + a.undispatched + a.deferred + a.unroutable, a.distinct, 'every distinct stock in exactly one bucket');
}

// ---- secret contract
test('AV-1: sender secret: unset/empty -> not_configured; < 32 -> too_short; >= 32 -> header', () => {
  const { dxTriggerOptions } = require(HGR_PATH);
  assert.deepEqual(dxTriggerOptions({}), { configured: false, reason: 'not_configured', options: null });
  assert.deepEqual(dxTriggerOptions({ TORQUE_INTERNAL_SECRET: '' }), { configured: false, reason: 'not_configured', options: null });
  assert.deepEqual(dxTriggerOptions(undefined), { configured: false, reason: 'not_configured', options: null });
  assert.deepEqual(dxTriggerOptions({ TORQUE_INTERNAL_SECRET: 'x'.repeat(31) }), { configured: false, reason: 'too_short', options: null });
  const ok = 'x'.repeat(32);
  assert.deepEqual(dxTriggerOptions({ TORQUE_INTERNAL_SECRET: ok }), { configured: true, reason: 'ok', options: { headers: { 'X-Torque-Internal-Secret': ok } } });
});

test('AV-2: missing or short sender secret = explicit DX STOP: no DX request, sync work still done, stop exposed', async () => {
  for (const [secret, reason] of [[undefined, 'secret_not_configured'], ['', 'secret_not_configured'], ['y'.repeat(31), 'secret_too_short']]) {
    const out = await runHgr({ units: ['T9', 'T8'], rows: [retryRow('HGR-R1')], secret });
    assert.equal(out.fetches.length, 0, 'no request of any kind to generate-dx');
    assert.equal(out.posts.length, 2, 'the two new HGR rows are still inserted');
    assert.equal(out.body.success, true); assert.equal(out.body.inserted, 2);
    assert.equal(out.body.dx_dispatch_ok, false);
    assert.equal(out.body.dx_dispatch.status, 'stopped'); assert.equal(out.body.dx_dispatch.reason, reason);
    assert.deepEqual(out.body.dx_dispatch.undispatched.sort(), ['HGR-R1', 'HGR-T8', 'HGR-T9']);
    assertAccounting(out.body.dx_dispatch);
    assert.ok(out.errors.some((l) => l.includes('[HGR-DX-DISPATCH-STOP]') && l.includes(reason)), 'stop logged as error');
  }
});

test('AV-3: secret never in logs/result/URL; run id, batch i/n, timeout signal and stock-set digest per batch', async () => {
  const out = await runHgr({ units: newUnits(45), rows: [], secret: SECRET });
  const all = out.logs.join('\n') + out.r.body;
  assert.ok(!all.includes(SECRET), 'secret leaked');
  assert.equal(out.dx.length, 5);
  out.dx.forEach((f, i) => {
    assert.ok(!f.url.includes(SECRET));
    assert.equal(f.opts.headers['X-Torque-Internal-Secret'], SECRET);
    assert.equal(f.opts.headers['X-Torque-Run-Id'], out.body.dx_run_id);
    assert.equal(f.opts.headers['X-Torque-Run-Batch'], (i + 1) + '/5');
    assert.ok(f.opts.signal instanceof AbortSignal, 'receipt request is time-bounded');
    const b = out.body.dx_dispatch.batches[i];
    assert.equal(b.stocks_sha, sha(siteParse(f.url)));
    assert.ok(out.logs.some((l) => l.startsWith('[HGR-DX-BATCH] run=' + out.body.dx_run_id + ' batch=' + (i + 1) + '/5') && l.includes('stocks_sha=' + b.stocks_sha)));
  });
  assert.match(out.body.dx_run_id, /^hgr-\d{4}-\d{2}-\d{2}T\d{9}Z-[0-9a-f]{6}$/);
});

// ---- synthetic volume cases (inserts + retries): <=10 per call, <=50 per run, overflow deferred
for (const [label, nIns, nRetry, expectBatches] of [
  ['0 (nothing)', 0, 0, 0], ['1 insert', 1, 0, 1], ['25 retries', 0, 25, 3], ['25 inserts', 25, 0, 3],
  ['50 = 25 inserts + 25 retries', 25, 25, 5], ['51 = 26 + 25', 26, 25, 5], ['75 = 50 + 25', 50, 25, 5],
  ['high: 180 inserts + 25 retries', 180, 25, 5],
]) {
  test('AV-4 volume ' + label + ': <=10 per call, <=50 per run, rest deferred, full accounting', async () => {
    const units = newUnits(nIns);
    const retryStocks = Array.from({ length: nRetry }, (_, i) => 'HGR-R' + String(i).padStart(3, '0'));
    const rows = retryStocks.map((s) => retryRow(s)).concat([row('HGR-PUB1')]);
    const out = await runHgr({ units: units.concat(['PUB1']), rows, secret: SECRET });
    const order = units.map(hgr).concat(retryStocks);
    assert.equal(out.dx.length, expectBatches);
    assertBatchesCover(out.dx, order.slice(0, 50));
    const d = out.body.dx_dispatch;
    assert.deepEqual(d.deferred, order.slice(50));
    assert.equal(d.intended, Math.min(order.length, 50)); assert.equal(d.dispatched, d.intended);
    assert.equal(d.status, order.length ? 'dispatched' : 'nothing_to_dispatch');
    assert.equal(out.body.dx_dispatch_ok, true); assertAccounting(d);
    if (order.length > 50) assert.ok(out.logs.some((l) => l.startsWith('[HGR-DX-DEFERRED]')));
    if (nIns) assert.deepEqual(siteParse(out.dx[0].url), units.slice(0, Math.min(nIns, 10)).map(hgr), 'inserts first, in feed order');
  });
}

test('AV-5: retry set stays capped at 25 even with 40 eligible', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => retryRow('HGR-R' + String(i).padStart(3, '0')));
  const out = await runHgr({ units: ['R000'], rows, secret: SECRET });
  assert.equal(out.body.dx_retry.length, 25);
  assertBatchesCover(out.dx, rows.slice(0, 25).map((r) => r.stock));
});

// ---- partial failure / timeout / restart
test('AV-6: partial failure isolated: batch 2 throws, batch 3 = 500, batch 4 times out; batches 1 and 5 still sent', async () => {
  const out = await runHgr({ units: newUnits(180), rows: [], secret: SECRET, fetchFail: { 2: 'throw', 3: 500, 4: 'timeout' } });
  assert.equal(out.dx.length, 5);
  const d = out.body.dx_dispatch;
  assert.equal(d.status, 'partial'); assert.equal(out.body.dx_dispatch_ok, false);
  assert.deepEqual(d.batches.map((b) => b.accepted), [true, false, false, false, true]);
  assert.equal(d.batches[1].error, 'synthetic network failure'); assert.equal(d.batches[2].http_status, 500); assert.equal(d.batches[3].error, 'timeout');
  assert.equal(d.dispatched, 20); assert.equal(d.undispatched.length, 30); assert.equal(d.deferred.length, 130);
  assertAccounting(d);
  assert.equal(out.posts.length, 180, 'all inserts still made');
  assert.equal(out.errors.filter((l) => l.startsWith('[HGR-DX-BATCH]')).length, 3, 'failed batches logged as errors');
});

test('AV-7: restart recovery: a STOPped run leaves drafts pending; the next run re-selects them via the retry set', async () => {
  const first = await runHgr({ units: newUnits(30, 'K'), rows: [], secret: undefined });
  assert.equal(first.body.dx_dispatch.status, 'stopped');
  const pendingRows = first.posts.map((p) => row(p[0].stock, { status: p[0].status, completion_state: p[0].completion_state, completion_attempts: p[0].completion_attempts }));
  const again = await runHgr({ units: newUnits(30, 'K'), rows: pendingRows, secret: SECRET });
  assert.equal(again.posts.length, 0, 'no duplicate inserts on restart');
  assert.equal(again.body.dx_retry.length, 25, 'retry cap 25 drains the backlog');
  assertBatchesCover(again.dx, newUnits(25, 'K').map(hgr));
  for (const s of newUnits(25, 'K').map(hgr)) assert.equal(again.body.dx_dispatch.prestate[s].origin, 'retry');
});

// ---- unroutable = HOLD, full accounting
test('AV-8: mixed valid + unroutable: valid stocks dispatched, run dispatch NOT ok (hold), unroutable accounted', async () => {
  const out = await runHgr({ units: ['T1', 'A,B', 'T2'], rows: [], secret: SECRET });
  const d = out.body.dx_dispatch;
  assert.deepEqual(d.unroutable, ['HGR-A,B']); assert.equal(d.unroutable_hold, true);
  assert.equal(d.status, 'dispatched'); assert.equal(d.dispatched, 2);
  assert.equal(out.body.dx_dispatch_ok, false, 'any unroutable stock fails the run dispatch');
  assertAccounting(d); assert.equal(d.accounting.distinct, 3);
  assert.ok(out.errors.some((l) => l.startsWith('[HGR-DX-UNROUTABLE]')));
});

test('AV-9: all-invalid input: no DX request, status failed_unroutable (not nothing_to_dispatch), not ok', async () => {
  const out = await runHgr({ units: ['A,B', 'C,D'], rows: [], secret: SECRET });
  const d = out.body.dx_dispatch;
  assert.equal(out.dx.length, 0); assert.equal(d.status, 'failed_unroutable'); assert.equal(out.body.dx_dispatch_ok, false);
  assert.deepEqual(d.unroutable.sort(), ['HGR-A,B', 'HGR-C,D']); assertAccounting(d);
});

test('AV-10: planner: duplicates collapse; whitespace/comma/empty/null unroutable; deferral after maxPerRun', () => {
  const { planDxBatches } = require(HGR_PATH);
  const p = planDxBatches(['HGR-A', 'HGR-B', 'HGR-A', 'HGR-B', 'HGR-C,D', ' HGR-E', 'HGR-F ', '', null]);
  assert.deepEqual(p.batches, [['HGR-A', 'HGR-B']]); assert.equal(p.duplicates, 2);
  assert.deepEqual(p.unroutable, ['HGR-C,D', ' HGR-E', 'HGR-F ', '', null]);
  const q = planDxBatches(Array.from({ length: 57 }, (_, i) => 'HGR-' + i));
  assert.equal(q.intended, 50); assert.equal(q.batches.length, 5); assert.equal(q.deferred.length, 7);
});

test('AV-11: URL encoding round-trips through the SITE parser; long IDs split by URL length', () => {
  const { planDxBatches } = require(HGR_PATH);
  const odd = ['HGR-A B', 'HGR-A&B', 'HGR-A#1', 'HGR-A?x=1', 'HGR-Ü1', 'HGR-A%20', 'HGR-A+B'];
  const p = planDxBatches(odd);
  assert.equal(p.batches.length, 1);
  assert.deepEqual(siteParse(DX + '?stocks=' + p.batches[0].map(encodeURIComponent).join(',')), odd);
  const long = Array.from({ length: 10 }, (_, i) => 'HGR-' + 'L'.repeat(250) + i);
  const pl = planDxBatches(long);
  assert.ok(pl.batches.length >= 2, 'split on URL length before the 10 cap');
  for (const b of pl.batches) assert.ok((DX + '?stocks=' + b.map(encodeURIComponent).join(',')).length <= 2000);
  assert.deepEqual(pl.batches.flat(), long);
  const huge = 'HGR-' + 'Z'.repeat(2100);
  assert.deepEqual(planDxBatches([huge, 'HGR-OK']).unroutable, [huge]);
});

test('AV-12: planner invariant over random sizes 0..400 (cap 10, URL <= 2000, exact cover incl. deferred, order kept)', () => {
  const { planDxBatches } = require(HGR_PATH);
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let t = 0; t < 200; t++) {
    const n = Math.floor(rnd() * 400);
    const ids = Array.from({ length: n }, () => 'HGR-' + Math.floor(rnd() * 300));
    const uniq = [...new Set(ids)];
    const p = planDxBatches(ids);
    for (const b of p.batches) { assert.ok(b.length >= 1 && b.length <= 10); assert.ok((DX + '?stocks=' + b.join(',')).length <= 2000); }
    assert.deepEqual(p.batches.flat().concat(p.deferred), uniq);
    assert.ok(p.batches.flat().length <= 50);
    assert.equal(p.duplicates, ids.length - uniq.length);
  }
});

// ---- prestate: verified insert receipts and retry snapshot
test('AV-13: new inserts carry a verified receipt (id, created_at, pending/0) from the INSERT result; retries carry this run\'s GET snapshot', async () => {
  const out = await runHgr({ units: ['T1', 'R1'], rows: [retryRow('HGR-R1', 2)], secret: SECRET });
  const pre = out.body.dx_dispatch.prestate;
  assert.equal(pre['HGR-T1'].origin, 'insert'); assert.equal(pre['HGR-T1'].verified, true);
  assert.equal(pre['HGR-T1'].completion_state, 'pending'); assert.equal(pre['HGR-T1'].completion_attempts, 0);
  assert.ok(Number.isInteger(pre['HGR-T1'].id)); assert.equal(pre['HGR-T1'].created_at, '2026-11-27T06:00:05Z');
  assert.deepEqual([pre['HGR-R1'].origin, pre['HGR-R1'].completion_state, pre['HGR-R1'].completion_attempts, pre['HGR-R1'].completion_attempted_at], ['retry', 'retryable', 2, '2026-11-20T06:01:00Z']);
  assert.equal(out.body.dx_evidence_complete, true);
  assert.ok(out.logs.some((l) => l.startsWith('[HGR-DX-PRESTATE] run=' + out.body.dx_run_id) && l.includes('HGR-T1:insert:v:pending:0:-') && l.includes('HGR-R1:retry:v:retryable:2:2026-11-20T06:01:00Z')));
});

test('AV-14: an insert receipt that does not show exactly one pending/0 row is UNVERIFIED and reported; never a fabricated baseline', async () => {
  for (const echo of [(rep) => [], (rep) => rep.map((r) => Object.assign({}, r, { completion_state: null })), (rep) => rep.concat(rep)]) {
    const out = await runHgr({ units: ['T1'], rows: [], secret: SECRET, insertEcho: echo });
    const p = out.body.dx_dispatch.prestate['HGR-T1'];
    assert.equal(p.verified, false); assert.ok(p.reason);
    assert.deepEqual(out.body.dx_dispatch.prestate_unverified, ['HGR-T1']);
    assert.equal(out.body.dx_evidence_complete, false);
    assert.ok(out.errors.some((l) => l.startsWith('[HGR-INSERT-RECEIPT-UNVERIFIED]')));
    assert.ok(out.logs.some((l) => l.includes('HGR-T1:insert:UNVERIFIED')));
  }
});

test('AV-15: the existing-row read now includes completion_attempted_at and description_generated_at (prestate source)', async () => {
  const src = require('fs').readFileSync(HGR_PATH, 'utf8');
  assert.match(src, /select=stock,[^']*completion_attempts,completion_attempted_at,description_generated_at,photos'/);
});

test('AV-16: receipt requests run concurrently (one bounded wait), so dispatch cannot stretch the short scheduled hgr-sync run', async () => {
  let started = 0; let release; const barrier = new Promise((r) => { release = r; });
  const t0 = Date.now();
  const out = await runHgr({ units: newUnits(45), rows: [], secret: SECRET, fetchOverride: () => {
    started++; if (started === 5) release();
    return Promise.race([barrier.then(() => ({ status: 202 })), new Promise((_, rej) => setTimeout(() => rej(new Error('sequential dispatch')), 400))]);
  } });
  assert.equal(out.body.dx_dispatch.status, 'dispatched', JSON.stringify(out.body.dx_dispatch.batches.map((b) => b.error)));
  assert.ok(Date.now() - t0 < 400);
});

test('AV-17: run id from the first line; version token on every evidence line; one machine-readable SUMMARY matching the result', async () => {
  const out = await runHgr({ units: newUnits(23).concat(['A,B']), rows: [retryRow('HGR-R1')], secret: SECRET });
  const id = out.body.dx_run_id;
  const first = out.logs.findIndex((l) => l === '[HGR-RUN-START] run=' + id + ' ver=a1v4');
  assert.ok(first >= 0 && first <= 1, 'run start is logged at the top of the run');
  for (const tag of ['[HGR-DX-BATCH]', '[HGR-DX-PRESTATE]']) {
    const lines = out.logs.filter((l) => l.startsWith(tag));
    assert.equal(lines.length, 3); assert.ok(lines.every((l) => / ver=a1v4 /.test(l)));
  }
  assert.ok(out.logs.some((l) => l.startsWith('[HGR-DX-TRIGGER] run=' + id + ' ver=a1v4 internal secret header: sent')));
  const sums = out.logs.filter((l) => l.startsWith('[HGR-DX-SUMMARY] run=' + id + ' ver=a1v4 '));
  assert.equal(sums.length, 1);
  const j = JSON.parse(sums[0].slice(sums[0].indexOf(' {') + 1));
  const d = out.body.dx_dispatch;
  assert.deepEqual(j.accounting, d.accounting); assert.equal(j.ok, false); assert.deepEqual(j.unroutable, ['HGR-A,B']);
  assert.deepEqual(j.batches.flatMap((b) => b.stocks), d.batches.flatMap((b) => b.stocks));
  assert.equal(j.batches.length, 3); assert.deepEqual(j.retry, ['HGR-R1']); assert.equal(j.inserted.length, 24);
  assert.ok(!sums[0].includes(SECRET));
});
