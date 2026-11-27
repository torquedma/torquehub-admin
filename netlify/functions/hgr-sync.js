const https = require('https');
const crypto = require('crypto');
const { generateDescription } = require('./lib/generate-description');
const { CANONICAL_SUBCATEGORIES, SUBCATEGORY_ALIASES, canonicalize } = require('./lib/taxonomy.generated.js');
const { preserveCuratedPhotoOrder } = require('./lib/preserve-photo-order');

const SUPABASE_URL = 'https://bxsikkmqasydosmblzov.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DEALER = "HGR's Truck and Trailer";
const FEED_URL = 'https://www.hgrstrailer.com/unitinventory_univ.xml';

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

function supabaseFetch(path, method, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const options = {
      hostname: 'bxsikkmqasydosmblzov.supabase.co',
      path,
      method,
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// HGR-COMPLETION (2026-09-21) — pure helper: retry set for the chained
// generate-dx-background call. Rows must be draft, not sold, not dx_locked,
// completion_state in ('pending','retryable'), and completion_attempts < 3.
// 'hold' is never retried; completion_state NULL (legacy) is never selected.
// Result is stock-sorted and capped. Callers pass rows already dealer-scoped
// by the existingRows GET.
function selectRetryStocks(rows, cap) {
  const c = typeof cap === 'number' ? cap : 25;
  return (rows || [])
    .filter(r =>
      r.sold === false &&
      r.status === 'draft' &&
      r.dx_locked === false &&
      (r.completion_state === 'pending' || r.completion_state === 'retryable') &&
      (Number(r.completion_attempts) || 0) < 3
    )
    .map(r => normalizeHgrStock(r.stock))
    .filter(Boolean)
    .sort()
    .slice(0, c);
}

function normalizeHgrStock(s) {
  if (!s) return s;
  const prefixed = s.startsWith('HGR') ? s : 'HGR' + s;
  return prefixed.length > 3 && prefixed[3] !== '-'
    ? prefixed.slice(0, 3) + '-' + prefixed.slice(3)
    : prefixed;
}

function parseXml(xml) {
  const items = [];
  const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/g);
  for (const match of itemMatches) {
    const item = match[1];
    const get = (tag) => {
      const m = item.match(new RegExp('<' + tag + '[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/' + tag + '>|<' + tag + '[^>]*>([^<]*)<\\/' + tag + '>'));
      if (!m) return '';
      return (m[1] || m[2] || '').trim();
    };
    const getAttr = (name) => {
      const pattern = new RegExp('<name>' + name + '<\/name>\\s*<value>([^<]*)<\/value>', 'i');
      const m = item.match(pattern);
      return m ? m[1].trim() : '';
    };
    const rawStock = get('stocknumber');
    if (!rawStock) continue;
    const stock = normalizeHgrStock(rawStock);
    const photos = [];
    const imgMatches = item.matchAll(/<imageurl>([^<]+)<\/imageurl>/g);
    for (const img of imgMatches) photos.push({ url: img[1].trim(), name: img[1].trim().split('/').pop() });
    const rawPrice = get('price');
    const priceNum = parseFloat(rawPrice);
    const price = priceNum > 0 ? '$' + priceNum.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 }) : 'Call';
    const condition = get('usage') === 'New' ? 'New' : 'Used';
    const desc = get('description').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim();
    const modelType = get('model_type').toLowerCase();
    let category = 'Trailers';
    if (modelType.includes('trailer')) category = 'Trailers';
    else if (modelType.includes('truck')) category = 'Trucks';
    else if (modelType.includes('equipment') || modelType.includes('construction')) category = 'Construction';
    else if (modelType.includes('farm') || modelType.includes('agri')) category = 'Farm';
    const rawDesc = get('description').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim();
    const rawModelType = get('model_type') || '';
    const canonicalSubcategory = canonicalize(rawModelType) || null;
    items.push({
      stock,
      year: get('year') || null,
      make: (function() {
        var mfr = get('manufacturer');
        var mn = get('model_name');
        if (mfr === 'Wildwood') return 'Forest River';
        if (mfr && mfr.toLowerCase() === 'other') {
          return mn.trim().split(/\s+/)[0] || mfr;
        }
        return mfr;
      })(),
      model: (function() {
        var modelName = get('model_name');
        var rawType = get('model_type');
        if (rawType) {
          var tailPat = rawType
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            .replace(/\s*\/\s*/g, '\\s*/\\s*')
            .replace(/\s+/g, '\\s+');
          modelName = modelName.replace(new RegExp('\\s*' + tailPat + 's?\\s*$', 'i'), '').trim();
          // Also strip the ABBREVIATED type tail: HGR model_name often carries
          // a condensed form (e.g. "Car/Racing") while model_type is the full
          // phrase ("Car / Racing Trailer"), so the full-phrase strip above misses it.
          var abbrevType = rawType
            .replace(new RegExp('\\s*/?\\s*[Tt]railer\\s*$'), '')
            .replace(new RegExp('\\s*/\\s*', 'g'), '/')
            .trim();
          if (abbrevType) {
            var abbrevPat = abbrevType
              .replace(new RegExp('[.*+?^${}()|[\\]\\\\]', 'g'), '\\$&')
              .replace(new RegExp('\\s*/\\s*', 'g'), '\\s*/\\s*');
            modelName = modelName.replace(new RegExp('\\s*' + abbrevPat + 's?\\s*$', 'i'), '').trim();
          }
        }

        // --- SIZE ---
        // Try NxM format first (must check before feet-only)
        var size = '';
        var nxm = modelName.match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)/i);
        var feet = modelName.match(/(\d+(?:\.\d+)?)'(?!\s*x)/);
        var plusFt = modelName.match(/(\d+\+\d+)/);
        if (nxm) {
          var w = parseFloat(nxm[1]);
          var l = parseFloat(nxm[2]);
          if (l >= 60) {
            size = nxm[1] + 'ft x ' + nxm[2] + 'in';
          } else if (w > 53) {
            size = nxm[1] + 'in x ' + nxm[2] + 'ft';
          } else {
            size = nxm[1] + 'ft x ' + nxm[2] + 'ft';
          }
        } else if (plusFt) {
          size = plusFt[1] + 'ft';
        } else if (feet) {
          size = feet[1] + 'ft';
        }

        // --- DESCRIPTORS ---
        var keepers = ['gooseneck','tandem','aluminum','vnose','tilt','dovetail','telescoping','deckover'];
        var descs = [];
        modelName.toLowerCase().split(/\s+/).forEach(function(w) {
          var clean = w.replace(/[^a-z]/g,'');
          if (keepers.indexOf(clean) !== -1) descs.push(clean.charAt(0).toUpperCase() + clean.slice(1));
        });

        // --- TYPE ---
        if (rawType.toLowerCase() === 'other trailer') {
          if (/camper|rv|travel/i.test(modelName)) rawType = 'Camper';
          else if (/aerial|tower|bucket/i.test(modelName)) rawType = 'Aerial';
          else rawType = '';
        }
        var typeMap = {
          'car / racing trailer': 'Car/Racing',
          'cargo / enclosed trailer': 'Cargo/Enclosed',
          'equipment trailer': 'Equipment',
          'dump trailer': 'Dump',
          'utility trailer': 'Utility',
          'vending / concession trailer': 'Vending/Concession',
          'landscape': 'Landscape',
          'motorcycle trailer': 'Motorcycle'
        };
        var type = typeMap[rawType.toLowerCase()] || rawType
          .replace(/\s*\/\s*[Tt]railer\s*$/,'').replace(/\s*[Tt]railer\s*$/,'')
          .replace(/\s*\/\s*/g,'/').trim();

        // --- MODEL CODE FALLBACK (only if no size found) ---
        var code = '';
        if (!size) {
          var codeMatch = modelName.match(/\b([A-Z]?\d+[A-Z]+\d*|[A-Z]+\d+)\b/);
          if (codeMatch) code = codeMatch[1];
        }

        // --- ASSEMBLE ---
        var parts = [];
        if (size) parts.push(size);
        else if (code) parts.push(code); // only use code if no size
        if (descs.length) parts.push(descs.join(' '));
        return parts.length ? parts.join(' ') : modelName.split(/\s+/).slice(0,3).join(' ');
      })(),

      price,
      condition,
      vin: get('vin') || null,
      raw_description: rawDesc,
      // DX-owned fields land NULL for HGR intake. The chained
      // generate-dx-background invocation after the loop populates
      // description and description_source and promotes status.
      description: null,
      torque_hub_dx: null,
      description_source: null,
      category,
      trim: canonicalSubcategory || '',
      subcategory: canonicalSubcategory,
      fuel: null,
      dealer: DEALER,
      sold: false,
      featured: 0,
      photos
    });
    // DX generation is retired from this parser. Fresh rows land as drafts
    // (see INSERT branch) and are canonicalized by generate-dx-background
    // via a post-loop chained trigger. buildTorqueHubDX was the legacy
    // VN.NET-shaped envelope with a stale hard-coded phone number; it has
    // no cross-file callers and its definition is deleted below.
  }
  return items;
}

// Testable helper for HGR-COMPLETION T6. Exported alongside the handler so
// the retry-set logic can be exercised without invoking the full Netlify
// function. Runtime behavior unchanged.
exports.selectRetryStocks = selectRetryStocks;

// SECURITY 7c A1 v2 (2026-11-26, Chief 1 -048). The chained call to the site's generate-dx-background
// carries the shared internal secret (header X-Torque-Internal-Secret, value from this site's
// TORQUE_INTERNAL_SECRET) so the legitimate HGR chain keeps working once the DX generator requires it
// (SITE R2). The value is never logged or returned. A missing or invalid sender secret is an explicit
// STOP for DX dispatch only: no DX request is sent, the stop is logged as an error and returned in the
// result, and the rest of the HGR sync (inserts/updates) is unaffected. Unsent drafts keep
// completion_state='pending' and are re-selected by the retry set on a later run.
const DX_ENDPOINT = 'https://hub.torquedma.com/.netlify/functions/generate-dx-background';
// A1 v3 (Chief 1 -049) runtime bounds. One SITE invocation processes its list sequentially inside a 900 s background
// limit; SITE R2 v3.1 stops starting new stocks after 600 s and bounds each model call at 120 s. 10 stocks per call keeps
// a typical invocation far inside that deadline (see HST -049 §4). SITE still accepts up to 50 (R2 v3 cap); ADMIN <= SITE.
const MAX_DX_STOCKS_PER_CALL = 10;      // per invocation (<= SITE MAX_DX_STOCKS = 50)
const MAX_DX_STOCKS_PER_RUN = 50;       // per HGR run: spend/concurrency ceiling (<= 5 parallel SITE invocations)
const MAX_DX_URL_LENGTH = 2000;         // conservative full-URL bound per invocation
const MIN_INTERNAL_SECRET_LENGTH = 32;  // = SITE lib/internal-auth.js minimum (fail-closed)
const DX_DISPATCH_TIMEOUT_MS = 5000;
const DX_EVIDENCE_VERSION = 'a1v4';     // version token on every evidence line (pinned by the HST -050 classifier)    // per receipt request; hgr-sync is a scheduled (short) function

function dxTriggerOptions(env) {
  const secret = env && env.TORQUE_INTERNAL_SECRET;
  if (typeof secret !== 'string' || secret.length === 0) return { configured: false, reason: 'not_configured', options: null };
  if (secret.length < MIN_INTERNAL_SECRET_LENGTH) return { configured: false, reason: 'too_short', options: null };
  return { configured: true, reason: 'ok', options: { headers: { 'X-Torque-Internal-Secret': secret } } };
}

// A stock can be carried in ?stocks= only if the SITE parser (split on ',', trim, drop empty) gives it back
// unchanged as exactly one entry.
function dxStockRoutable(s) {
  return typeof s === 'string' && s.length > 0 && s === s.trim() && !s.includes(',');
}

function dxBatchUrl(batch) {
  return DX_ENDPOINT + '?stocks=' + batch.map(encodeURIComponent).join(',');
}

// Non-secret correlation digest of a batch's stock set; SITE R2 v3.1 logs the same digest for what it received.
function dxStocksSha(batch) {
  return crypto.createHash('sha256').update(batch.slice().sort().join('\n')).digest('hex').slice(0, 16);
}

// Pure planner. Keeps every distinct routable stock exactly once, in first-seen order (inserts before
// retries); the first maxPerRun are planned into invocations of at most maxStocks entries whose full URL is at
// most maxUrl; the rest are DEFERRED (they stay pending in the database for a later run and are reported).
function planDxBatches(stocks, opts) {
  const maxStocks = (opts && opts.maxStocks) || MAX_DX_STOCKS_PER_CALL;
  const maxPerRun = (opts && opts.maxPerRun) || MAX_DX_STOCKS_PER_RUN;
  const maxUrl = (opts && opts.maxUrl) || MAX_DX_URL_LENGTH;
  const seen = new Set();
  const unique = [];
  const unroutable = [];
  let duplicates = 0;
  for (const s of stocks || []) {
    if (seen.has(s)) { duplicates++; continue; }
    seen.add(s);
    if (!dxStockRoutable(s) || dxBatchUrl([s]).length > maxUrl) { unroutable.push(s); continue; }
    unique.push(s);
  }
  const deferred = unique.slice(maxPerRun);
  const planned = unique.slice(0, maxPerRun);
  const batches = [];
  let cur = [];
  for (const s of planned) {
    if (cur.length > 0 && (cur.length >= maxStocks || dxBatchUrl(cur.concat([s])).length > maxUrl)) { batches.push(cur); cur = []; }
    cur.push(s);
  }
  if (cur.length) batches.push(cur);
  return { batches, unroutable, duplicates, deferred, intended: planned.length };
}

function newHgrRunId() {
  return 'hgr-' + new Date().toISOString().replace(/[:.]/g, '') + '-' + crypto.randomBytes(3).toString('hex');
}

// Sends every batch (concurrently, one bounded wait). One batch failing (throw, timeout or non-2xx) does not affect the others. A 2xx from a
// background function is RECEIPT ONLY; it is not evidence that DX was generated or persisted.
// Full accounting: every distinct input stock ends in exactly one of dispatched / undispatched / deferred / unroutable.
// ANY unroutable stock makes the run's dispatch NOT ok (hold), even when every routable stock was accepted.
async function dispatchDx({ insertedStocks, retryStocks, env, fetchImpl, runId, prestate }) {
  const plan = planDxBatches([].concat(insertedStocks || [], retryStocks || []));
  const report = { run_id: runId, intended: plan.intended, duplicates: plan.duplicates, unroutable: plan.unroutable,
    deferred: plan.deferred, batch_count: plan.batches.length, dispatched: 0, undispatched: [], batches: [],
    status: 'nothing_to_dispatch', ok: false };
  const finish = () => {
    if (plan.unroutable.length && plan.intended === 0) report.status = 'failed_unroutable';
    report.unroutable_hold = plan.unroutable.length > 0;
    report.ok = !report.unroutable_hold && (report.status === 'dispatched' || report.status === 'nothing_to_dispatch');
    report.accounting = { distinct: plan.intended + plan.deferred.length + plan.unroutable.length, dispatched: report.dispatched,
      undispatched: report.undispatched.length, deferred: plan.deferred.length, unroutable: plan.unroutable.length };
    return report;
  };
  if (plan.unroutable.length) console.error('[HGR-DX-UNROUTABLE] run=' + runId + ' ' + plan.unroutable.length + ' stock(s) cannot be carried in ?stocks= (dispatch HOLD): ' + plan.unroutable.map((x) => JSON.stringify(x)).join(', '));
  if (plan.deferred.length) console.warn('[HGR-DX-DEFERRED] run=' + runId + ' ' + plan.deferred.length + ' stock(s) over the per-run cap ' + MAX_DX_STOCKS_PER_RUN + ' stay pending: ' + plan.deferred.join(','));
  if (plan.intended === 0) return finish();
  const trigger = dxTriggerOptions(env);
  if (!trigger.configured) {
    report.status = 'stopped';
    report.reason = 'secret_' + trigger.reason;
    report.undispatched = plan.batches.flat();
    console.error('[HGR-DX-DISPATCH-STOP] run=' + runId + ' reason=secret_' + trigger.reason + '; 0 of ' + plan.intended + ' stock(s) dispatched; drafts stay pending for a later run');
    return finish();
  }
  console.log('[HGR-DX-TRIGGER] run=' + runId + ' ver=' + DX_EVIDENCE_VERSION + ' internal secret header: sent; ' + plan.intended + ' stock(s) in ' + plan.batches.length + ' batch(es) of <=' + MAX_DX_STOCKS_PER_CALL);
  const pre = prestate || {};
  // All receipt requests start together (one bounded wait for the whole set): hgr-sync is a short scheduled function,
  // so dispatch adds at most DX_DISPATCH_TIMEOUT_MS to its run time however many batches there are.
  const entries = plan.batches.map((batch, i) => {
    const tag = (i + 1) + '/' + plan.batches.length;
    console.log('[HGR-DX-PRESTATE] run=' + runId + ' batch=' + tag + ' ver=' + DX_EVIDENCE_VERSION + ' ' + batch.map((s) => {
      const p = pre[s];
      if (!p) return s + ':NONE';
      if (!p.verified) return s + ':' + p.origin + ':UNVERIFIED:' + (p.reason || 'unknown');
      return s + ':' + p.origin + ':v:' + p.completion_state + ':' + p.completion_attempts + ':' + (p.completion_attempted_at || '-');
    }).join(','));
    const entry = { batch: i + 1, of: plan.batches.length, tag, count: batch.length, stocks: batch, stocks_sha: dxStocksSha(batch),
      http_status: null, accepted: false, sent_at: new Date().toISOString() };
    let pending;
    try {
      pending = Promise.resolve(fetchImpl(dxBatchUrl(batch), {
        headers: Object.assign({}, trigger.options.headers, { 'X-Torque-Run-Id': runId, 'X-Torque-Run-Batch': tag }),
        signal: AbortSignal.timeout(DX_DISPATCH_TIMEOUT_MS),
      }));
    } catch (err) { pending = Promise.reject(err); }
    return { entry, pending };
  });
  const settled = await Promise.allSettled(entries.map((e) => e.pending));
  settled.forEach((res, i) => {
    const { entry } = entries[i];
    if (res.status === 'fulfilled') {
      entry.http_status = res.value && res.value.status;
      entry.accepted = typeof entry.http_status === 'number' && entry.http_status >= 200 && entry.http_status < 300;
    } else {
      const err = res.reason;
      entry.error = String((err && (err.name === 'TimeoutError' ? 'timeout' : err.message)) || err);
    }
    if (entry.accepted) report.dispatched += entry.count; else report.undispatched.push(...entry.stocks);
    const line = '[HGR-DX-BATCH] run=' + runId + ' batch=' + entry.tag + ' ver=' + DX_EVIDENCE_VERSION + ' count=' + entry.count + ' stocks_sha=' + entry.stocks_sha
      + ' http=' + entry.http_status + (entry.error ? ' error=' + entry.error : '') + ' accepted(receipt-only)=' + entry.accepted + ' stocks=' + entry.stocks.join(',');
    if (entry.accepted) console.log(line); else console.error(line);
    delete entry.tag;
    report.batches.push(entry);
  });
  report.status = report.dispatched === plan.intended ? 'dispatched' : (report.dispatched === 0 ? 'failed' : 'partial');
  return finish();
}

// Verified initial values of a freshly inserted HGR row, from the INSERT's return=representation body.
function insertReceipt(stock, body) {
  let rows;
  try { rows = JSON.parse(body); } catch (e) { return { origin: 'insert', verified: false, reason: 'unparseable_insert_body' }; }
  if (!Array.isArray(rows) || rows.length !== 1) return { origin: 'insert', verified: false, reason: 'insert_rows_' + (Array.isArray(rows) ? rows.length : 'none') };
  const r = rows[0];
  const ok = r.stock === stock && r.status === 'draft' && r.completion_state === 'pending' && Number(r.completion_attempts) === 0
    && r.sold === false && r.dx_locked === false && (r.description_source === null || r.description_source === undefined)
    && (r.completion_attempted_at === null || r.completion_attempted_at === undefined);
  return { origin: 'insert', verified: ok, reason: ok ? null : 'initial_values_mismatch', id: r.id === undefined ? null : r.id,
    created_at: r.created_at || null, completion_state: r.completion_state, completion_attempts: r.completion_attempts,
    completion_attempted_at: r.completion_attempted_at || null, dx_locked: r.dx_locked, sold: r.sold };
}

// Prestate of a retry row, from this run's own pre-dispatch GET of the dealer's rows.
function retryPrestate(row) {
  return { origin: 'retry', verified: true, completion_state: row.completion_state, completion_attempts: Number(row.completion_attempts) || 0,
    completion_attempted_at: row.completion_attempted_at || null, description_generated_at: row.description_generated_at || null,
    dx_locked: row.dx_locked, sold: row.sold, status: row.status };
}

exports.dxTriggerOptions = dxTriggerOptions;
exports.planDxBatches = planDxBatches;
exports.dxStockRoutable = dxStockRoutable;
exports.dispatchDx = dispatchDx;
exports.dxStocksSha = dxStocksSha;
exports.insertReceipt = insertReceipt;
exports.MAX_DX_STOCKS_PER_RUN = MAX_DX_STOCKS_PER_RUN;
exports.MAX_DX_STOCKS_PER_CALL = MAX_DX_STOCKS_PER_CALL;
exports.MAX_DX_URL_LENGTH = MAX_DX_URL_LENGTH;

exports.handler = async (event) => {
  console.log('HGR sync started');
  // A1 v4 (Chief 1 -050): the run id exists from the first line, so a run cut off before DX dispatch is visible.
  const runId = newHgrRunId();
  console.log('[HGR-RUN-START] run=' + runId + ' ver=' + DX_EVIDENCE_VERSION);
  if (!SUPABASE_KEY) {
    console.error('HGR sync aborted: SUPABASE_SERVICE_ROLE_KEY not set');
    return { statusCode: 500, body: JSON.stringify({ error: 'Missing SUPABASE_SERVICE_ROLE_KEY' }) };
  }
  try {
    const xml = await fetchUrl(FEED_URL);
    const feedItems = parseXml(xml);
    console.log('Parsed ' + feedItems.length + ' items');
    if (!feedItems.length) return { statusCode: 200, body: JSON.stringify({ error: 'No items parsed' }) };

    const existing = await supabaseFetch('/rest/v1/inventory?dealer=eq.' + encodeURIComponent(DEALER) + '&select=stock,subcategory_locked,model_locked,vin_locked,sold,dx_locked,status,completion_state,completion_attempts,completion_attempted_at,description_generated_at,photos', 'GET');
    const existingRows = JSON.parse(existing.body);
    const existingStocks = new Set(existingRows.map(r => normalizeHgrStock(r.stock)));
    // soldStocks is LOAD-BEARING: already-sold rows never reappear in the feed, so without
    // excluding them from toDelete they get re-PATCHed and sold_date restamped to today on
    // EVERY run (nightly sold_date corruption). Fixed 2026-07-06. Do not remove this guard.
    const soldStocks = new Set(existingRows.filter(r => r.sold === true).map(r => normalizeHgrStock(r.stock)));
    const lockedStocks = new Set(existingRows.filter(r => r.subcategory_locked).map(r => normalizeHgrStock(r.stock)));
    const modelLockedStocks = new Set(existingRows.filter(r => r.model_locked).map(r => normalizeHgrStock(r.stock)));
    const vinLockedStocks = new Set(existingRows.filter(r => r.vin_locked).map(r => normalizeHgrStock(r.stock)));
    // dxLockedStocks is LOAD-BEARING: this sync writes its own legacy buildTorqueHubDX
    // output into `description`, the buyer-facing SSOT. ONLY generate-dx-background
    // guards on dx_locked (documented 2026-06-20), so without this set every nightly
    // run silently overwrites human-approved Canonical DX on locked rows — which is
    // exactly what erased 163 reviewed Overviews on 2026-08-31. Do not remove.
    const dxLockedStocks = new Set(existingRows.filter(r => r.dx_locked).map(r => normalizeHgrStock(r.stock)));
    // 2026-11-11 CURATED PHOTO ORDER (Chief 1 -398/-401, HST -324): stored gallery per stock, so an
    // update keeps an Owner-curated order for the photos the feed still carries (see PATCH below).
    const storedPhotosByStock = new Map(existingRows.map(r => [normalizeHgrStock(r.stock), r.photos]));
    const feedStocks = new Set(feedItems.map(i => i.stock));
    const toDelete = [...existingStocks].filter(s => !feedStocks.has(s) && !soldStocks.has(s));

    const markSoldSafe = !(feedStocks.size < existingStocks.size * 0.5 && existingStocks.size >= 10);
    if (!markSoldSafe) {
      console.error('ABORT mark-sold: feed has ' + feedStocks.size + ' stocks vs ' + existingStocks.size + ' existing (<50%, existing>=10). Skipping ' + toDelete.length + ' deletes to protect against partial-scrape failure.');
    }
    // 2026-09-04 INVENTORY AUTHORITY FREEZE. HGR is in the freeze set: the XML
    // feed at unitinventory_univ.xml is the correct MECHANISM (dealer-hosted) but
    // its COMPLETENESS versus the dealer website has not been authenticated.
    // Do not let feed absence set sold_type='feed_removed' until the XML has been
    // shown to contain every unit the dealer website advertises. Remove this
    // constant only after that authentication is on file.
    const FREEZE_MARK_SOLD = true;
    let markedSoldCount = 0, errors = 0;
    if (FREEZE_MARK_SOLD) {
      console.warn('FREEZE ' + DEALER + ': mark-sold loop skipped entirely (0 units mark-sold this run). ' + toDelete.length + ' rows would have been mark-sold.');
    } else if (markSoldSafe) {
      for (const stock of toDelete) {
        const r = await supabaseFetch(
          '/rest/v1/inventory?stock=eq.' + encodeURIComponent(stock) + '&dealer=eq.' + encodeURIComponent(DEALER),
          'PATCH',
          { sold: true, sold_date: new Date().toISOString().split('T')[0], sold_type: 'feed_removed' }
        );
        if (r.status >= 400) { console.error('mark-sold error', r.status, r.body.slice(0, 200)); errors++; } else markedSoldCount++;
      }
    }

    const apiKey = process.env.ANTHROPIC_API_KEY;
    let inserted = 0, updated = 0;
    const insertedStocks = [];
    const dxPrestate = {};
    for (const item of feedItems) {
      // Description generation skipped — too slow for 60s scheduled timeout (140 items × ~1s/call)
      // if (apiKey) {
      //   try {
      //     if (desc) {
      //       item.description = desc;
      //       item.torque_hub_dx = desc;
      //     }
      //   } catch (err) {
      //     console.error('Description generation failed for', item.stock, ':', err.message);
      //   }
      // }
      if (existingStocks.has(item.stock)) {
        let patchPayload = item;
        if (lockedStocks.has(item.stock) || modelLockedStocks.has(item.stock) || dxLockedStocks.has(item.stock)) {
          patchPayload = Object.assign({}, item);
          if (lockedStocks.has(item.stock)) {
            delete patchPayload.subcategory;
            delete patchPayload.trim;
            delete patchPayload.category;
          }
          if (modelLockedStocks.has(item.stock)) {
            delete patchPayload.make;
            delete patchPayload.model;
          }
          if (dxLockedStocks.has(item.stock)) {
            // REDUNDANT since 2026-09-13: the unconditional DX ownership strip below
            // removes these fields for EVERY existing row, locked or not.
            // Kept only as defence in depth. dx_locked is NOT the governing
            // protection for DX and must not be treated as the ownership boundary.
            delete patchPayload.description;
            delete patchPayload.description_source;
          }
        }
        // 2026-09-13 DX FIELD OWNERSHIP. The feed owns evidence and facts;
        // the Canonical DX pipeline owns the buyer-facing description.
        // buildTorqueHubDX legacy output is written into description and
        // torque_hub_dx at parse (~221). On the measured 2026-09-13 locked
        // buyer-live population, all 174 rows had longer Canonical
        // descriptions (~1405 chars) while torque_hub_dx held shorter legacy
        // output (~571 chars). dx_locked previously guarded only the first
        // two fields and only on locked rows, which is why torque_hub_dx had
        // degraded on 174/174 and why the 2026-08-31 event erased 163
        // reviewed Overviews. Ownership is now structural, not per-row.
        // raw_description is Evidence Layer and MUST keep flowing.
        // The INSERT path below is separately draft-then-canonicalize
        // (2026-09-14). New rows land as status='draft' with description
        // and description_source NULL; a post-loop chained invocation of
        // site generate-dx-background canonicalizes them and promotes
        // status to 'published' on success. Legacy buildTorqueHubDX is
        // retired for HGR.
        patchPayload = Object.assign({}, patchPayload);
        delete patchPayload.description;
        delete patchPayload.description_source;
        delete patchPayload.torque_hub_dx;
        // 2026-10-01 P4 STAGE 1 (Chief): HGR honors the same human VIN adjudication as the
        // receiver. A vin_locked row never takes vin from the feed, and a blank/missing feed VIN
        // is absence, not evidence: it never PATCHes NULL over a stored VIN.
        if (vinLockedStocks.has(item.stock) || patchPayload.vin == null || String(patchPayload.vin).trim() === '') delete patchPayload.vin;
        // 2026-09-13 FREEZE SYMMETRY (RC-1c). While FREEZE_MARK_SOLD is
        // active the mark-sold loop cannot BURY a row — but this PATCH path
        // could still RESURRECT one. existingStocks (~356) is built with no
        // sold filter, and every feed item carries sold:false (~207), so a
        // sold row whose stock reappeared in the XML was flipped live here
        // with sold_type and sold_date left intact. 67 buyer-live rows carry
        // that signature. Lifecycle is ONE UNIT: under the freeze this writer
        // touches none of it. Content fields are unaffected.
        if (FREEZE_MARK_SOLD) {
          patchPayload = Object.assign({}, patchPayload);
          delete patchPayload.sold;
          delete patchPayload.sold_type;
          delete patchPayload.sold_date;
        }
        // 2026-11-11 CURATED PHOTO ORDER: keep the stored order for photos the feed still carries, drop
        // photos the feed removed, append new feed photos. first_photo/photo_count are generated from photos.
        const storedPhotos = storedPhotosByStock.get(item.stock);
        if (Array.isArray(storedPhotos) && Array.isArray(patchPayload.photos)) {
          patchPayload = Object.assign({}, patchPayload, { photos: preserveCuratedPhotoOrder(storedPhotos, patchPayload.photos) });
        }
        const r = await supabaseFetch('/rest/v1/inventory?stock=eq.' + encodeURIComponent(item.stock) + '&dealer=eq.' + encodeURIComponent(DEALER), 'PATCH', patchPayload);
        if (r.status >= 400) { console.error('PATCH error', r.status, r.body.slice(0,200)); errors++; } else updated++;
      } else {
        // Fresh HGR rows land as drafts. status='draft' set on INSERT only
        // (not on UPDATE — a copy is made so the shared item object is not
        // mutated for any subsequent code that reads it). HGR-COMPLETION
        // (2026-09-21): also stamp completion_state='pending' and reset
        // completion_attempts=0 so the chained generate-dx-background walks
        // the lifecycle branch on this row.
        const draftItem = Object.assign({}, item, {
          status: 'draft',
          completion_state: 'pending',
          completion_attempts: 0,
        });
        const r = await supabaseFetch('/rest/v1/inventory', 'POST', [draftItem]);
        if (r.status >= 400) {
          console.error('POST error', r.status, r.body.slice(0,200));
          errors++;
        } else {
          inserted++;
          insertedStocks.push(item.stock);
          dxPrestate[item.stock] = insertReceipt(item.stock, r.body);
        }
      }
    }

    // 2026-09-14 CANONICALIZATION TRIGGER. Chain to the site's canonical
    // DX generator for newly-inserted HGR drafts. generate-dx-background is
    // a Netlify BACKGROUND function (filename ends -background): the fetch
    // returns 202 empty and the work runs asynchronously — do NOT try to
    // read a response body.
    //
    // ★ BANKED CONSTRAINT — ?stocks= bypasses the D6 VIN bounded-wait
    //   (generate-dx-background.js:80, by design per its comment at 76-77).
    //   Safe HERE only because HGR carries no VINs: 174/174 live HGR rows
    //   have no VIN column value and VIN enrichment is not part of HGR's
    //   intake contract. This ?stocks= trigger pattern must NOT be copied
    //   for VIN-bearing dealers without a different D6 story.
    // HGR-COMPLETION (2026-09-21): chain to generate-dx-background with the
    // UNION of this run's inserts and a retry set. Retry set = HGR draft rows
    // where completion_state IN ('pending','retryable') AND completion_attempts < 3,
    // ordered by stock, capped at 25. 'hold' is never retried; rows with
    // completion_state NULL (legacy) are never selected.
    const retryStocks = selectRetryStocks(existingRows, 25);

    console.log('[HGR-DX-TRIGGER] run=' + runId + ' inserted stocks (' + insertedStocks.length + '): ' + (insertedStocks.join(', ') || '(none)'));
    console.log('[HGR-DX-TRIGGER] run=' + runId + ' retry stocks ('    + retryStocks.length    + '): ' + (retryStocks.join(', ')    || '(none)'));
    const existingByStock = new Map(existingRows.map((r) => [normalizeHgrStock(r.stock), r]));
    for (const s of retryStocks) if (!dxPrestate[s] && existingByStock.has(s)) dxPrestate[s] = retryPrestate(existingByStock.get(s));
    const unverifiedInserts = insertedStocks.filter((s) => !(dxPrestate[s] && dxPrestate[s].verified));
    if (unverifiedInserts.length) console.error('[HGR-INSERT-RECEIPT-UNVERIFIED] run=' + runId + ' ' + unverifiedInserts.map((s) => s + ':' + ((dxPrestate[s] && dxPrestate[s].reason) || 'missing')).join(','));
    const dx = await dispatchDx({ insertedStocks, retryStocks, env: process.env, fetchImpl: (u, o) => fetch(u, o), runId, prestate: dxPrestate });
    dx.prestate = dxPrestate;
    dx.prestate_unverified = unverifiedInserts;
    // One machine-readable terminal line for the DX side of the run (no secret; stock ids and counts only).
    console.log('[HGR-DX-SUMMARY] run=' + runId + ' ver=' + DX_EVIDENCE_VERSION + ' ' + JSON.stringify({
      status: dx.status, ok: dx.ok, intended: dx.intended, batch_count: dx.batch_count, accounting: dx.accounting,
      batches: dx.batches.map((b) => ({ batch: b.batch, of: b.of, count: b.count, stocks_sha: b.stocks_sha, accepted: b.accepted, stocks: b.stocks })),
      deferred: dx.deferred, unroutable: dx.unroutable, undispatched: dx.undispatched, prestate_unverified: unverifiedInserts,
      inserted: insertedStocks, retry: retryStocks }));

    const result = { success: true, inserted, updated, deleted: markedSoldCount, errors, total: feedItems.length,
      dx_run_id: runId, dx_dispatch_ok: dx.ok, dx_evidence_complete: dx.ok && unverifiedInserts.length === 0, dx_dispatch: dx,
      dx_inserted: insertedStocks, dx_retry: retryStocks };
    console.log('Done:', result);
    return { statusCode: 200, body: JSON.stringify(result) };
  } catch (err) {
    console.error('Error:', err.message);
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
