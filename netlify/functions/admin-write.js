'use strict';

const SUPABASE_URL = 'https://bxsikkmqasydosmblzov.supabase.co';
const { stampFacts, readAdjudication } = require('./lib/provenance');
const retreaver = require('./lib/retreaver');

// ---------------------------------------------------------------------------
// FIELD ALLOWLISTS — only these fields may reach Supabase for each operation.
// ---------------------------------------------------------------------------
const INVENTORY_CREATE_FIELDS = [
  'stock', 'dealer', 'year', 'make', 'model', 'trim', 'price', 'days',
  'condition', 'fuel', 'mileage', 'hours', 'engine', 'engine_description',
  'transmission', 'transmission_description', 'drivetrain', 'video_url',
  'vin', 'category', 'subcategory', 'featured', 'description', 'notes',
  'prod_status', 'status', 'photos', 'sold',
  // GIP (PPS public location): structured unit locality — City/ST/ZIP only, never a street.
  // Shape is enforced by CHECK constraints on inventory; public only via inventory_public_detail.
  'location_city', 'location_state', 'location_zip',
];

// Fields Admin never writes on a row carrying a governed Owner-adjudication marker. Mirrors the receiver's
// ADJUDICATED_GUARD_FIELDS (torque-hub-site sync-truckpaper-background.js). 'hours' is not here: update_inventory
// cannot write hours (not in INVENTORY_UPDATE_FIELDS). 'transmission' added 2026-12-09 (Chief 1 88620): the editor
// sends it on every Save & Close, so without it an ordinary save would erase a governed transmission marker.
const ADMIN_ADJUDICATED_GUARD_FIELDS = Object.freeze(['condition', 'mileage', 'transmission']);
const ADJUDICATION_NORMALIZE = Object.freeze({
  condition:    (v) => String(v).trim(),
  mileage:      (v) => String(v).replace(/[\s,]/g, ''),
  transmission: (v) => String(v).trim(),
});

const INVENTORY_UPDATE_FIELDS = [
  // filterStock and dealer are used as URL filters only — not forwarded to body.
  // stock IS included: caller may be changing the stock# (rename case).
  'year', 'make', 'model', 'trim', 'price', 'stock', 'days', 'condition',
  'fuel', 'mileage', 'engine', 'transmission', 'drivetrain',
  'engine_description', 'transmission_description', 'video_url', 'vin',
  'category', 'featured', 'subcategory', 'description', 'notes', 'status',
  'prod_status', 'model_locked', 'dx_locked', 'subcategory_locked',
  'raw_description',
  'location_city', 'location_state', 'location_zip',
];

const MARK_SOLD_FIELDS = [
  // sold is forced true server-side — caller provides sale metadata only.
  'sold_type', 'sold_price', 'sale_price', 'sold_date', 'sold_at', 'public_sold',
];

const DEALER_FIELDS = ['name', 'category', 'status'];

const DEALER_UPDATE_FIELDS = [
  'phone', 'address', 'city', 'state', 'zip',
  'website', 'site_url', 'status', 'category',
];

const CONTACT_FIELDS = ['name', 'phone', 'email', 'notes'];
// Admin manual lead entry (P2.1, CRM v1.2). Operational fields only: no finance/credit
// field can be written through this operation. Source is a closed set; status is forced.
const LEAD_CREATE_FIELDS = ['customer_name', 'customer_phone', 'customer_email', 'dealer_name', 'message'];
const LEAD_MANUAL_SOURCES = {
  phone: 'admin_phone', text: 'admin_text', email: 'admin_email', form: 'admin_form', manual: 'admin_manual',
};

// Walkaround review queue — restricted enums for the review op.
const WALKAROUND_REVIEW_STATUSES = new Set(['approved', 'rejected']);
// Supported Walkaround engines, oldest → newest (must equal WA_ENGINE_ORDER in index.html;
// a test enforces parity). Only the newest supported generation for a stock may publish.
const WALKAROUND_ENGINE_ORDER = [
  'walkaround-v1.2-text',
  'walkaround-v1.3-text',
  'walkaround-v1.4.2-fable-5-1-ep',
  'walkaround-v1.4.3-fable-5-1-ep',
  'walkaround-v1.5-opus-5-5-geb',
  'walkaround-v1.4-manual-adjudicated',
];
const WALKAROUND_REVIEW_OUTCOMES = new Set([
  'published_unchanged',
  'minor_wording_edit',
  'buyer_insight_changed',
  'wrong_factual_assumption',
  'feed_data_error',
  'wrong_uncertainty_selected',
  'abstain_should_have_generated',
  'generated_should_have_abstained',
]);

// ---------------------------------------------------------------------------
// OPERATIONS ALLOWLIST — add handler here to enable an operation.
// ---------------------------------------------------------------------------
const OPERATIONS = {
  toggle_featured:        handleToggleFeatured,
  create_inventory:       handleCreateInventory,
  update_inventory:       handleUpdateInventory,
  set_vin_lock:           handleSetVinLock,
  save_walkaround:        handleSaveWalkaround,
  patch_inventory_photos: handlePatchInventoryPhotos,
  mark_sold:              handleMarkSold,
  unmark_sold:            handleUnmarkSold,
  remove_inventory:       handleRemoveInventory,
  csv_import_inventory:   handleCsvImportInventory,
  add_dealer:             handleAddDealer,
  rename_dealer:          handleRenameDealer,
  remove_dealer:          handleRemoveDealer,
  update_dealer:          handleUpdateDealer,
  create_lead:            handleCreateLead,
  save_contact:           handleSaveContact,
  delete_contact:         handleDeleteContact,
  review_walkaround:      handleReviewWalkaround,
  publish_walkaround:     handlePublishWalkaround,
  unpublish_walkaround:   handleUnpublishWalkaround,
  // Call-tracking governance — every decision lives in lib/retreaver.js (server-side gates; UI is not authority)
  tracking_verify:        ({ data, svcKey })            => retreaver.verify(svcKey, String(data.key || '')).then(r => ({ status: 200, body: r })),
  tracking_provision:     ({ data, svcKey, userEmail }) => retreaver.provision(svcKey, data || {}, userEmail).then(r => ({ status: r.ok ? 200 : 409, body: r })),
  tracking_optout:        ({ data, svcKey, userEmail }) => retreaver.optOut(svcKey, String(data.dealer_id || ''), String(data.direct_phone || ''), userEmail).then(r => ({ status: r.ok ? 200 : 409, body: r })),
  tracking_pause_private: ({ data, svcKey, userEmail }) => retreaver.pausePrivate(svcKey, String(data.key || ''), userEmail).then(r => ({ status: r.ok ? 200 : 409, body: r })),
  tracking_release:       ({ data, svcKey, userEmail }) => retreaver.release(svcKey, String(data.key || ''), userEmail).then(r => ({ status: r.ok ? 200 : 409, body: r })),
  tracking_reconcile:     ({ data, svcKey, userEmail }) => retreaver.reconcile(svcKey, String(data.key || ''), userEmail).then(r => ({ status: r.ok ? 200 : 409, body: r })),
};

// ---------------------------------------------------------------------------
// MAIN HANDLER
// ---------------------------------------------------------------------------
exports.handler = async function (event) {
  // 1. Method gate
  if (event.httpMethod !== 'POST') {
    return respond(405, { error: 'Method not allowed' });
  }

  const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!svcKey) {
    console.error('[admin-write] SUPABASE_SERVICE_ROLE_KEY not set');
    return respond(500, { error: 'Server misconfiguration' });
  }

  // 2. Extract bearer token
  const authHeader = (event.headers && event.headers['authorization']) || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return respond(401, { error: 'Missing Authorization header' });
  }

  // 3. Verify token with Supabase — proves it is a real, non-expired session token
  let userEmail;
  try {
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        'apikey':        svcKey,
        'Authorization': 'Bearer ' + token,
      },
    });
    if (!userRes.ok) {
      return respond(401, { error: 'Invalid or expired session' });
    }
    const userData = await userRes.json();
    if (!userData || !userData.email) {
      return respond(401, { error: 'Invalid or expired session' });
    }
    userEmail = userData.email.toLowerCase().trim();
  } catch (err) {
    console.error('[admin-write] Auth check failed:', err.message);
    return respond(401, { error: 'Auth check failed' });
  }

  // 4. Authorization — verified Supabase user must also be in ADMIN_EMAILS allowlist
  const adminEmailsRaw = process.env.ADMIN_EMAILS || '';
  const adminEmails = adminEmailsRaw
    .split(',')
    .map(e => e.toLowerCase().trim())
    .filter(Boolean);

  // Fail closed: if ADMIN_EMAILS is unset or empty, reject everyone
  if (adminEmails.length === 0) {
    console.warn('[admin-write] ADMIN_EMAILS not configured — rejecting all');
    return respond(403, { error: 'Forbidden' });
  }
  if (!adminEmails.includes(userEmail)) {
    console.warn('[admin-write] Unauthorized email attempted write:', userEmail);
    return respond(403, { error: 'Forbidden' });
  }

  // Parse request body
  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return respond(400, { error: 'Invalid JSON body' });
  }

  const { operation, data } = body;
  if (!operation || typeof operation !== 'string') {
    return respond(400, { error: 'Missing operation' });
  }

  const handler = OPERATIONS[operation];
  if (!handler) {
    return respond(400, { error: `Unknown operation: ${operation}` });
  }

  // Dispatch
  // userEmail flows from the L3-verified Bearer-token check (line 99 above) so
  // handlers that need the actor identity (e.g. publish_walkaround → published_by)
  // get it without trusting any caller-supplied value. Existing handlers ignore it.
  try {
    const result = await handler({ data: data || {}, svcKey, userEmail });
    return respond(result.status, result.body);
  } catch (err) {
    console.error(`[admin-write] Operation "${operation}" threw:`, err.message);
    return respond(500, { error: 'Internal error' });
  }
};

// ---------------------------------------------------------------------------
// OPERATION: toggle_featured
// PATCH /rest/v1/inventory?stock=eq.{stock}  body: { featured }
// ---------------------------------------------------------------------------
async function handleToggleFeatured({ data, svcKey }) {
  const stock = typeof data.stock === 'string' ? data.stock.trim() : '';
  if (!stock) {
    return { status: 400, body: { error: 'data.stock is required and must be a non-empty string' } };
  }
  if (!('featured' in data)) {
    return { status: 400, body: { error: 'data.featured is required' } };
  }

  // Field allowlist — only stock (used as filter) and featured are accepted;
  // any other fields in data are silently dropped here and never forwarded.
  const payload = { featured: data.featured };

  const url = `${SUPABASE_URL}/rest/v1/inventory?stock=eq.${encodeURIComponent(stock)}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=minimal',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }

  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: create_inventory
// POST /rest/v1/inventory  Prefer: return=representation (caller needs the id)
// ---------------------------------------------------------------------------
async function handleCreateInventory({ data, svcKey, userEmail }) {
  let err;
  err = requireString(data, 'stock');  if (err) return { status: 400, body: { error: err } };
  err = requireString(data, 'dealer'); if (err) return { status: 400, body: { error: err } };

  const row = pickFields(data, INVENTORY_CREATE_FIELDS);
  if (!('sold' in row)) row.sold = false;

  // Provenance (T1.1-c call site 3): server-side stamp. Client cannot send trust/provenance
  // (not in allowlist). All admin-write creates are human_admin/attributed for now.
  const provFactKeys = ['year','make','model','trim','mileage','vin','engine','transmission','drivetrain','hours','fuel','condition'];
  const provFacts = {};
  for (const k of provFactKeys) {
    if (row[k] !== undefined && row[k] !== null && row[k] !== '') provFacts[k] = row[k];
  }
  if (Object.keys(provFacts).length > 0) {
    row.provenance = stampFacts(null, provFacts, { source: 'human_admin', trust: 'attributed', actor: userEmail, mode: 'overwrite' });
  }

  const res = await fetch(`${SUPABASE_URL}/rest/v1/inventory`, {
    method: 'POST',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=representation',
    },
    body: JSON.stringify([row]),
  });

  const text = await res.text();
  if (!res.ok) return { status: res.status, body: { error: text } };

  let inserted;
  try { inserted = JSON.parse(text); } catch { inserted = []; }
  const id = Array.isArray(inserted) && inserted[0] ? inserted[0].id || null : null;
  return { status: 200, body: { ok: true, id } };
}

// ---------------------------------------------------------------------------
// OPERATION: update_inventory
// PATCH /rest/v1/inventory?stock=eq.{filterStock}&dealer=eq.{dealer}
// filterStock = original stock to match on (stock in body may differ if renamed)
// dealer guard added here — current browser code filtered stock-only on update
// ---------------------------------------------------------------------------
async function handleUpdateInventory({ data, svcKey, userEmail }) {
  let err;
  err = requireString(data, 'filterStock'); if (err) return { status: 400, body: { error: err } };
  err = requireString(data, 'dealer');      if (err) return { status: 400, body: { error: err } };

  // filterStock and dealer are URL-filter values only — strip from body payload
  const payload = pickFields(data, INVENTORY_UPDATE_FIELDS);

  // Provenance (T1.1-c call site 3): fetch existing provenance as the MERGE BASE so an edit
  // only changes provenance for the fields actually submitted; untouched fields keep theirs.
  const provFactKeys = ['year','make','model','trim','mileage','vin','engine','transmission','drivetrain','hours','fuel','condition'];
  const provFacts = {};
  for (const k of provFactKeys) {
    if (payload[k] !== undefined && payload[k] !== null && payload[k] !== '') provFacts[k] = payload[k];
  }
  // Fetch existing provenance as the MERGE BASE. FAIL-SAFE: if this fetch fails, we must NOT
  // write provenance at all — writing from a null base on an UPDATE would replace the whole
  // provenance object with just the edited fields, clobbering untouched (incl. verified) facts.
  // It is also the base for the adjudication guard below. ADMIN-A1 (88640 amend): it runs for EVERY update_inventory,
  // so every PATCH is bound to a verified row identity; a failed or unverifiable read refuses the save.
  let existingProv = null;
  const existingCols = {};
  let existingProvFetchOk = false;
  // ADMIN-A1 (Chief 2 88629; Chief 1 88640): a successful HTTP read is not a merge base. Exactly one well-formed row
  // is required, carrying a valid immutable id, the SAME stock and dealer that were requested, and an explicitly
  // present provenance property (an explicit null = a never-stamped row, valid; a missing property = unverified);
  // zero, several, mismatched or malformed rows - and a failed read - refuse the save with nothing written, and the
  // PATCH below is bound to the verified id as well as stock and dealer. Binding to the id does not remove concurrent-modification risk (no database
  // mileage/transmission guard; GAP-A HOLD) - it only guarantees the guarded row is the row written.
  let baseState = 'unread';   // unread | ok | none | ambiguous | malformed
  let verifiedRowId = null;
  {
    try {
      const getUrl = `${SUPABASE_URL}/rest/v1/inventory`
        + `?select=id,stock,dealer,provenance,${ADMIN_ADJUDICATED_GUARD_FIELDS.join(',')}`
        + `&stock=eq.${encodeURIComponent(data.filterStock.trim())}`
        + `&dealer=eq.${encodeURIComponent(data.dealer.trim())}`;
      const getRes = await fetch(getUrl, {
        headers: {
          'apikey':        svcKey,
          'Authorization': 'Bearer ' + svcKey,
          'Accept':        'application/json',
        },
      });
      if (getRes.ok) {
        const rows = await getRes.json();
        const r0 = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
        if (!Array.isArray(rows)) baseState = 'malformed';
        else if (rows.length === 0) baseState = 'none';
        else if (rows.length > 1) baseState = 'ambiguous';
        else if (!r0 || typeof r0 !== 'object' || Array.isArray(r0) || r0.id == null || r0.id === ''
                 || (typeof r0.id !== 'string' && typeof r0.id !== 'number')
                 || String(r0.stock == null ? '' : r0.stock) !== data.filterStock.trim()
                 || String(r0.dealer == null ? '' : r0.dealer) !== data.dealer.trim()
                 || !Object.prototype.hasOwnProperty.call(r0, 'provenance')
                 || (r0.provenance !== null && (typeof r0.provenance !== 'object' || Array.isArray(r0.provenance)))) baseState = 'malformed';
        else {
          baseState = 'ok';
          verifiedRowId = r0.id;
          existingProv = r0.provenance || null;
          for (const f of ADMIN_ADJUDICATED_GUARD_FIELDS) existingCols[f] = r0[f] != null ? String(r0[f]) : null;
          existingProvFetchOk = true;
        }
      }
    } catch (e) { existingProvFetchOk = false; }
  }
  if (!existingProvFetchOk && baseState === 'unread') {
    console.warn(`[ADMIN-MERGE-BASE] admin-write update_inventory refused for stock=${data.filterStock} dealer=${data.dealer}: existing-row read failed`);
    return { status: 503, body: { error: 'provenance_unavailable', message: 'This listing could not be read to verify the record being saved, so nothing was saved. Please try again.' } };
  }
  if (baseState === 'none') {
    return { status: 409, body: { error: 'update_matched_no_row',
      message: `${data.filterStock} was not found for ${data.dealer} (it may have been renamed or removed after it was opened). Nothing was saved.` } };
  }
  if (baseState === 'ambiguous' || baseState === 'malformed') {
    console.warn(`[ADMIN-MERGE-BASE] admin-write update_inventory refused for stock=${data.filterStock} dealer=${data.dealer}: existing-row read was ${baseState}`);
    return { status: baseState === 'ambiguous' ? 409 : 503, body: { error: baseState === 'ambiguous' ? 'row_identity_ambiguous' : 'row_identity_unverified',
      message: `${data.filterStock} could not be matched to exactly one listing record, so nothing was saved. Please reopen the listing and try again.` } };
  }

  // ADJUDICATION GUARD (condition: Chief BIQ DATA FIRST amendment, 2026-10-11; mileage: Chief 1 88594, 2026-12-09,
  // same rule, mirroring the receiver's ADJUDICATED_GUARD_FIELDS). provenance[f].adjudication is created and released
  // ONLY by governed, Owner-authorized SQL (see readAdjudication in lib/provenance.js). An ordinary save can never
  // create it (provenance is not in the allowlists; stampFacts never emits it), and must never destroy it: an
  // overwrite stamp that outranks or equals the stored trust replaces the whole provenance[f] object. So on a marked
  // row (the key is present: valid, inconsistent or malformed, an explicit null included) Admin never writes that
  // field. A submitted value that is blank, equals the held value, or equals the stored column (the value the editor
  // loaded) is not a change and is dropped; a different value - higher or lower - is refused (409) with nothing
  // written. If the base cannot be read the marker cannot be checked, so a save carrying a guarded field is refused
  // (503) instead of being written unguarded. For condition this is the friendly path; the database guard
  // (fn_inventory_condition_adjudication_guard) is the control that also covers a marker created, changed or released
  // after the read above. Mileage has no database twin (GAP-A HOLD). Mileage compares digits only: the editor
  // formats the field with thousands separators ("136,391") while the column and marker hold "136391".
  for (const f of ADMIN_ADJUDICATED_GUARD_FIELDS) {
    if (!(f in payload)) continue;
    const label = f === 'condition' ? 'condition' : f === 'mileage' ? 'Mileage' : 'Transmission';
    const adj = readAdjudication(existingProv && existingProv[f]);
    if (adj.state === 'none') continue;
    const norm = ADJUDICATION_NORMALIZE[f];
    const fact = existingProv[f];
    const held = adj.state === 'malformed' ? (fact.value == null ? '' : String(fact.value)) : adj.marker.value;
    const existingCol = existingCols[f];
    const incoming = payload[f] == null ? '' : norm(payload[f]);
    if (incoming !== '' && incoming !== norm(held) && (existingCol == null || incoming !== norm(existingCol))) {
      console.warn(`[ADJUDICATED-${f.toUpperCase()}] admin-write refused stock=${data.filterStock} dealer=${data.dealer}: ${f} is held (${adj.state}); incoming "${incoming}"`);
      const message = adj.state === 'valid'
        ? `${label.charAt(0).toUpperCase() + label.slice(1)} on ${data.filterStock} is Owner-adjudicated as "${held}" and can only be changed by a governed release. Nothing was saved.`
        : `${label.charAt(0).toUpperCase() + label.slice(1)} on ${data.filterStock} is held for a governed reconcile of its Owner-adjudication marker and can only be changed by governed SQL. Nothing was saved.`;
      return { status: 409, body: { error: `${f}_adjudicated`, adjudicated_value: held, adjudication_state: adj.state, message } };
    }
    if (adj.state !== 'valid') {
      console.warn(`[ADJUDICATION-${adj.state.toUpperCase()}] admin-write stock=${data.filterStock} dealer=${data.dealer}: ${adj.reason}; ${f} held, governed reconcile required`);
    } else if (existingCol !== held) {
      console.warn(`[ADJUDICATION-INCONSISTENT] admin-write stock=${data.filterStock} dealer=${data.dealer}: column "${existingCol}" is not the adjudicated "${held}"; ${f} held, governed reconcile required`);
    }
    delete payload[f];
    delete provFacts[f];
  }

  if (Object.keys(provFacts).length > 0) {
    // Merge from the verified base (existingProv may legitimately be null for a never-stamped row -
    // that's a genuine first-write, which is correct). A failed or unverified read never reaches here (refused above).
    payload.provenance = stampFacts(existingProv, provFacts, { source: 'human_admin', trust: 'attributed', actor: userEmail, mode: 'overwrite' });
  }

  const url = `${SUPABASE_URL}/rest/v1/inventory`
    + `?stock=eq.${encodeURIComponent(data.filterStock.trim())}`
    + `&dealer=eq.${encodeURIComponent(data.dealer.trim())}`
    + `&id=eq.${encodeURIComponent(String(verifiedRowId))}`   // ADMIN-A1 (88643): always bound; an unverified base never reaches here
    + `&select=stock`;

  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=representation',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    // The database condition-adjudication guard rejects a write computed from a condition / provenance.condition
    // the row no longer has (a governed marker create, change or release landed after the read above) with SQLSTATE
    // PT409, which PostgREST answers as HTTP 409. The statement is rejected whole: nothing was written.
    let code = null;
    try { code = JSON.parse(errText).code; } catch (e) { code = null; }
    if (res.status === 409 && code === 'PT409') {
      console.warn(`[ADJUDICATION-GUARD] admin-write update_inventory refused by the database for stock=${data.filterStock} dealer=${data.dealer}: ${errText}`);
      return { status: 409, body: { error: 'condition_adjudication_changed',
        message: `${data.filterStock} changed while it was open (its Owner-adjudicated condition was set, changed or released by a governed update). Nothing was saved. Reopen the listing and save again.` } };
    }
    return { status: res.status, body: { error: errText } };
  }
  let rows = null;
  try { rows = await res.json(); } catch (e) { rows = null; }
  // Exactly one row. (stock, dealer) is UNIQUE (inventory_stock_dealer_unique, a full unique index), so the database
  // itself allows at most one. Zero means nothing was written (the row was renamed or removed after it was opened):
  // report it, never succeed silently.
  if (!Array.isArray(rows) || rows.length === 0) {
    return { status: 409, body: { error: 'update_matched_no_row',
      message: `${data.filterStock} was not found for ${data.dealer} (it may have been renamed or removed after it was opened). Nothing was saved.` } };
  }
  if (rows.length !== 1) {
    // Unreachable while the unique index exists. Never report success for an unexpected row count.
    console.error(`[UPDATE-ROWCOUNT] admin-write update_inventory stock=${data.filterStock} dealer=${data.dealer} affected ${rows.length} rows`);
    return { status: 500, body: { error: 'update_row_count', message: `The save affected ${rows.length} rows instead of 1. Report this listing to the operator.` } };
  }
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: set_vin_lock   (2026-10-01 P4 Stage 1, Chief)
// PATCH /rest/v1/inventory?stock=eq.{stock}&dealer=eq.{dealer}   body: { vin_locked }
// The ONLY Admin path that writes vin_locked. It is deliberately NOT in
// INVENTORY_UPDATE_FIELDS or INVENTORY_CREATE_FIELDS, so an ordinary listing save can
// never lock or unlock a VIN decision, even from a stale client copy. The lock binds
// automated writers only; a human VIN edit through update_inventory is always allowed.
// ---------------------------------------------------------------------------
async function handleSetVinLock({ data, svcKey }) {
  const stock  = typeof data.stock  === 'string' ? data.stock.trim()  : '';
  const dealer = typeof data.dealer === 'string' ? data.dealer.trim() : '';
  if (!stock || !dealer) {
    return { status: 400, body: { error: 'data.stock and data.dealer are required' } };
  }
  if (typeof data.vin_locked !== 'boolean') {
    return { status: 400, body: { error: 'data.vin_locked must be true or false' } };
  }
  const url = `${SUPABASE_URL}/rest/v1/inventory`
    + `?stock=eq.${encodeURIComponent(stock)}`
    + `&dealer=eq.${encodeURIComponent(dealer)}`
    + `&select=stock,vin_locked`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=representation',
    },
    body: JSON.stringify({ vin_locked: data.vin_locked }),
  });
  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  const rows = await res.json();
  // (stock, dealer) is UNIQUE, so 0 or 1 rows. 0 = nothing written: report it, never succeed silently.
  if (!Array.isArray(rows) || rows.length !== 1) {
    return { status: 409, body: { error: `set_vin_lock matched ${Array.isArray(rows) ? rows.length : 0} rows (expected 1)` } };
  }
  return { status: 200, body: { ok: true, stock: rows[0].stock, vin_locked: rows[0].vin_locked === true } };
}

// ---------------------------------------------------------------------------
// OPERATION: save_walkaround   (2026-10-01 Owner requirement; Chief recut ruling)
// PATCH /rest/v1/inventory?id=eq.{id}&buyer_intelligence=eq.{expected}   body: { buyer_intelligence }
// The listing editor's "Save Walkaround". Writes exactly one column on one row, and only while the
// live value still equals what the editor loaded (buyer_intelligence_expected) — a stale edit
// matches no row and writes nothing. Edits an existing live Walkaround only: never creates one
// (live NULL never matches a non-null expected) and never clears one. buyer_intelligence is not in
// INVENTORY_UPDATE_FIELDS, so Save & Close stays BI-blind; this op never sends a listing field and
// never reads or writes walkaround_review_queue.
// ---------------------------------------------------------------------------
async function handleSaveWalkaround({ data, svcKey }) {
  const id = typeof data.id === 'string' ? data.id.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return { status: 400, body: { error: 'data.id must be a UUID' } };
  }
  const next = data.buyer_intelligence;
  const expected = data.buyer_intelligence_expected;
  if (next == null) {
    return { status: 400, body: { error: 'walkaround_clear_not_supported', detail: 'The listing editor cannot remove a Walkaround.' } };
  }
  if (expected == null || typeof expected !== 'object' || Array.isArray(expected)) {
    return { status: 400, body: { error: 'walkaround_create_not_supported', detail: 'The listing editor only edits an existing live Walkaround.' } };
  }
  const shapeErrs = validateWalkaroundPayload(next);
  if (shapeErrs.length) {
    return { status: 400, body: { error: 'walkaround_invalid', details: shapeErrs } };
  }
  const url = `${SUPABASE_URL}/rest/v1/inventory`
    + `?id=eq.${id}`
    + `&buyer_intelligence=eq.${encodeURIComponent(JSON.stringify(expected))}`
    + `&select=id,buyer_intelligence`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=representation',
    },
    body: JSON.stringify({ buyer_intelligence: next }),
  });
  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  const rows = await res.json();
  // id is the primary key, so 0 or 1 rows. 0 = the live Walkaround (or the row) changed: nothing written.
  if (!Array.isArray(rows) || rows.length === 0) {
    return { status: 409, body: { error: 'walkaround_changed', detail: 'The live Walkaround changed after this listing was opened.' } };
  }
  return { status: 200, body: { ok: true, id: rows[0].id, buyer_intelligence: rows[0].buyer_intelligence } };
}

// ---------------------------------------------------------------------------
// OPERATION: patch_inventory_photos
// PATCH /rest/v1/inventory?stock=eq.{stock}&dealer=eq.{dealer}
// dealer guard added here — current browser code filtered stock-only (collision risk)
// ---------------------------------------------------------------------------
async function handlePatchInventoryPhotos({ data, svcKey }) {
  let err;
  err = requireString(data, 'stock');  if (err) return { status: 400, body: { error: err } };
  err = requireString(data, 'dealer'); if (err) return { status: 400, body: { error: err } };
  if (!Array.isArray(data.photos)) {
    return { status: 400, body: { error: 'data.photos is required and must be an array' } };
  }
  // Defense in depth: an empty array replaces the whole gallery (and zeroes the
  // generated photo_count / first_photo). Only an explicit, intentional delete-all
  // from the client may do that.
  if (data.photos.length === 0 && data.allow_empty !== true) {
    return { status: 409, body: { error: 'Refusing to replace photos with an empty list without allow_empty' } };
  }

  const url = `${SUPABASE_URL}/rest/v1/inventory`
    + `?stock=eq.${encodeURIComponent(data.stock.trim())}`
    + `&dealer=eq.${encodeURIComponent(data.dealer.trim())}`;

  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=minimal',
    },
    body: JSON.stringify({ photos: data.photos }),
  });

  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: mark_sold
// PATCH /rest/v1/inventory?stock=eq.{stock}&dealer=eq.{dealer}
// ---------------------------------------------------------------------------
async function handleMarkSold({ data, svcKey }) {
  let err;
  err = requireString(data, 'stock');  if (err) return { status: 400, body: { error: err } };
  err = requireString(data, 'dealer'); if (err) return { status: 400, body: { error: err } };

  const payload = pickFields(data, MARK_SOLD_FIELDS);
  payload.sold = true; // always forced — caller cannot override

  const url = `${SUPABASE_URL}/rest/v1/inventory`
    + `?stock=eq.${encodeURIComponent(data.stock.trim())}`
    + `&dealer=eq.${encodeURIComponent(data.dealer.trim())}`;

  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=minimal',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }

  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: unmark_sold
// PATCH /rest/v1/inventory?stock=eq.{stock}&dealer=eq.{dealer}
// All sale fields are hardcoded server-side — no caller-supplied values used.
// ---------------------------------------------------------------------------
async function handleUnmarkSold({ data, svcKey }) {
  let err;
  err = requireString(data, 'stock');  if (err) return { status: 400, body: { error: err } };
  err = requireString(data, 'dealer'); if (err) return { status: 400, body: { error: err } };

  const payload = {
    sold:        false,
    sold_type:   null,
    sold_price:  null,
    sale_price:  null,
    sold_date:   null,
    sold_at:     null,
    public_sold: false,
  };

  const url = `${SUPABASE_URL}/rest/v1/inventory`
    + `?stock=eq.${encodeURIComponent(data.stock.trim())}`
    + `&dealer=eq.${encodeURIComponent(data.dealer.trim())}`;

  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=minimal',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }

  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: remove_inventory
// DELETE /rest/v1/inventory?stock=eq.{stock}&dealer=eq.{dealer}
// dealer guard added here — current browser code filtered stock-only (debt #23)
// ---------------------------------------------------------------------------
async function handleRemoveInventory({ data, svcKey }) {
  let err;
  err = requireString(data, 'stock');  if (err) return { status: 400, body: { error: err } };
  err = requireString(data, 'dealer'); if (err) return { status: 400, body: { error: err } };

  const url = `${SUPABASE_URL}/rest/v1/inventory`
    + `?stock=eq.${encodeURIComponent(data.stock.trim())}`
    + `&dealer=eq.${encodeURIComponent(data.dealer.trim())}`;

  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }

  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: csv_import_inventory
// POST /rest/v1/inventory  Prefer: return=representation (return inserted ids)
// data: { rows: [...] } — caller may pre-batch at 50/req; gateway accepts any size
// All rows validated before any insert — rejects the whole request if any row fails
// ---------------------------------------------------------------------------
async function handleCsvImportInventory({ data, svcKey }) {
  if (!Array.isArray(data.rows) || data.rows.length === 0) {
    return { status: 400, body: { error: 'data.rows is required and must be a non-empty array' } };
  }

  // Validate all rows before touching Supabase
  for (let i = 0; i < data.rows.length; i++) {
    const row = data.rows[i];
    if (!row || typeof row !== 'object') {
      return { status: 400, body: { error: `rows[${i}] is not an object` } };
    }
    if (typeof row.stock !== 'string' || row.stock.trim() === '') {
      return { status: 400, body: { error: `rows[${i}].stock is required and must be a non-empty string` } };
    }
    if (typeof row.dealer !== 'string' || row.dealer.trim() === '') {
      return { status: 400, body: { error: `rows[${i}].dealer is required and must be a non-empty string` } };
    }
  }

  const rows = data.rows.map(row => {
    const r = pickFields(row, INVENTORY_CREATE_FIELDS);
    if (!('sold' in r)) r.sold = false;
    return r;
  });

  const res = await fetch(`${SUPABASE_URL}/rest/v1/inventory`, {
    method: 'POST',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=representation',
    },
    body: JSON.stringify(rows),
  });

  const text = await res.text();
  if (!res.ok) return { status: res.status, body: { error: text } };

  let inserted;
  try { inserted = JSON.parse(text); } catch { inserted = []; }
  const ids = Array.isArray(inserted) ? inserted.map(r => r.id || null) : [];
  return { status: 200, body: { ok: true, ids } };
}

// ---------------------------------------------------------------------------
// OPERATION: add_dealer
// POST /rest/v1/dealers
// ---------------------------------------------------------------------------
async function handleAddDealer({ data, svcKey }) {
  const err = requireString(data, 'name');
  if (err) return { status: 400, body: { error: err } };

  const row = pickFields(data, DEALER_FIELDS);
  if (!row.status) row.status = 'Active';

  const res = await fetch(`${SUPABASE_URL}/rest/v1/dealers`, {
    method: 'POST',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=minimal',
    },
    body: JSON.stringify([row]),
  });

  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: update_dealer
// PATCH /rest/v1/dealers?name=eq.{name}
// data: { name, phone?, city?, state?, zip?, address?, website?, site_url?,
//         status?, category? }
// name is required (URL filter only — not written; use rename_dealer to change name).
// ---------------------------------------------------------------------------
async function handleUpdateDealer({ data, svcKey }) {
  const err = requireString(data, 'name');
  if (err) return { status: 400, body: { error: err } };

  const row = pickFields(data, DEALER_UPDATE_FIELDS);
  if (Object.keys(row).length === 0) {
    return { status: 400, body: { error: 'No updatable fields provided' } };
  }
  // A tracked dealer's buyer-facing phone may only be its Retreaver Number (governed invariant, checked live).
  if (Object.prototype.hasOwnProperty.call(row, 'phone')) {
    const chk = await retreaver.assertDealerPhoneAllowed(svcKey, data.name.trim(), row.phone);
    if (!chk.ok) return { status: 409, body: { error: chk.code, expected: chk.expected || null } };
  }

  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/dealers?name=eq.${encodeURIComponent(data.name.trim())}`,
    {
      method: 'PATCH',
      headers: {
        'apikey':        svcKey,
        'Authorization': 'Bearer ' + svcKey,
        'Content-Type':  'application/json',
        'Prefer':        'return=minimal',
      },
      body: JSON.stringify(row),
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: rename_dealer
// PATCH /rest/v1/dealers   then   PATCH /rest/v1/inventory (cascade)
// data: { oldName, newName }
// Step 1 must succeed before step 2 runs — no cross-table transaction available.
// ---------------------------------------------------------------------------
async function handleRenameDealer({ data, svcKey }) {
  let err;
  err = requireString(data, 'oldName'); if (err) return { status: 400, body: { error: err } };
  err = requireString(data, 'newName'); if (err) return { status: 400, body: { error: err } };

  if (data.oldName.trim() === data.newName.trim()) {
    return { status: 400, body: { error: 'oldName and newName are identical' } };
  }

  const headers = {
    'apikey':        svcKey,
    'Authorization': 'Bearer ' + svcKey,
    'Content-Type':  'application/json',
    'Prefer':        'return=minimal',
  };

  // Step 1: rename the dealers row
  const r1 = await fetch(
    `${SUPABASE_URL}/rest/v1/dealers?name=eq.${encodeURIComponent(data.oldName)}`,
    { method: 'PATCH', headers, body: JSON.stringify({ name: data.newName }) }
  );
  if (!r1.ok) {
    const errText = await r1.text();
    return { status: r1.status, body: { error: errText } };
  }

  // Step 2: cascade rename to all inventory rows
  const r2 = await fetch(
    `${SUPABASE_URL}/rest/v1/inventory?dealer=eq.${encodeURIComponent(data.oldName)}`,
    { method: 'PATCH', headers, body: JSON.stringify({ dealer: data.newName }) }
  );
  if (!r2.ok) {
    const errText = await r2.text();
    return { status: r2.status, body: { error: 'Dealer renamed but inventory cascade failed: ' + errText } };
  }

  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: remove_dealer
// Hard refuse if any inventory exists for this dealer — no cascade, no exceptions.
// data: { name }
// ---------------------------------------------------------------------------
async function handleRemoveDealer({ data, svcKey }) {
  const err = requireString(data, 'name');
  if (err) return { status: 400, body: { error: err } };

  const headers = {
    'apikey':        svcKey,
    'Authorization': 'Bearer ' + svcKey,
  };

  // Step 1: count this dealer's inventory server-side (never trust the client count)
  const countRes = await fetch(
    `${SUPABASE_URL}/rest/v1/inventory?dealer=eq.${encodeURIComponent(data.name)}&select=id`,
    {
      method: 'GET',
      headers: { ...headers, 'Prefer': 'count=exact', 'Range': '0-0' },
    }
  );
  if (!countRes.ok) {
    const errText = await countRes.text();
    return { status: countRes.status, body: { error: 'Could not verify dealer inventory: ' + errText } };
  }

  // Parse count from Content-Range header (format: '0-0/N' or '*/N')
  let count = 0;
  const contentRange = countRes.headers.get('content-range') || '';
  const rangeMatch = contentRange.match(/\/(\d+)$/);
  if (rangeMatch) {
    count = parseInt(rangeMatch[1], 10);
  } else {
    // Fallback: count returned array
    try { const rows = await countRes.json(); count = Array.isArray(rows) ? rows.length : 0; } catch { count = 0; }
  }

  // Step 2: refuse if any inventory exists
  if (count > 0) {
    return {
      status: 409,
      body: { error: "Cannot remove this dealer while inventory exists. Remove or reassign that dealer's listings first.", count },
    };
  }

  // Step 3: delete the dealers row (count === 0 confirmed above)
  const delRes = await fetch(
    `${SUPABASE_URL}/rest/v1/dealers?name=eq.${encodeURIComponent(data.name)}`,
    { method: 'DELETE', headers }
  );
  if (!delRes.ok) {
    const errText = await delRes.text();
    return { status: delRes.status, body: { error: errText } };
  }
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: create_lead (P2.1)
// POST /rest/v1/leads  Prefer: return=representation (id only)
// data: { customer_name, customer_phone?, customer_email?, dealer_name?, message?, channel }
// Name plus at least one of phone/email is required. Unknown fields are dropped.
// status is always 'new'; source is mapped from the closed channel set; nothing is notified.
// ---------------------------------------------------------------------------
async function handleCreateLead({ data, svcKey, userEmail }) {
  const err = requireString(data, 'customer_name');
  if (err) return { status: 400, body: { error: err } };
  const row = {};
  for (const f of LEAD_CREATE_FIELDS) {
    if (typeof data[f] === 'string' && data[f].trim() !== '') row[f] = data[f].trim().slice(0, 4000);
  }
  if (!row.customer_phone && !row.customer_email) {
    return { status: 400, body: { error: 'customer_phone or customer_email is required' } };
  }
  const channel = typeof data.channel === 'string' ? data.channel.trim().toLowerCase() : 'manual';
  const source = LEAD_MANUAL_SOURCES[channel];
  if (!source) return { status: 400, body: { error: 'channel must be one of ' + Object.keys(LEAD_MANUAL_SOURCES).join(', ') } };
  row.source = source;
  row.status = 'new';

  const res = await fetch(`${SUPABASE_URL}/rest/v1/leads?select=id`, {
    method: 'POST',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=representation',
    },
    body: JSON.stringify(row),
  });
  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  const out = await res.json();
  const id = Array.isArray(out) && out[0] ? out[0].id : null;
  console.log('[admin-write] create_lead by', userEmail, 'id', id, 'source', source);
  return { status: 200, body: { ok: true, id } };
}

// ---------------------------------------------------------------------------
// OPERATION: save_contact
// POST /rest/v1/contacts  Prefer: return=minimal
// data: { name, phone, email, dealer_name, notes } — only these fields accepted.
// ---------------------------------------------------------------------------
async function handleSaveContact({ data, svcKey }) {
  const err = requireString(data, 'name');
  if (err) return { status: 400, body: { error: err } };

  const row = pickFields(data, CONTACT_FIELDS);

  const res = await fetch(`${SUPABASE_URL}/rest/v1/contacts`, {
    method: 'POST',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=minimal',
    },
    body: JSON.stringify(row),
  });

  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: delete_contact
// DELETE /rest/v1/contacts?id=eq.{data.id}
// data: { id } — required.
// ---------------------------------------------------------------------------
async function handleDeleteContact({ data, svcKey }) {
  if (!data.id) {
    return { status: 400, body: { error: 'data.id is required' } };
  }

  const url = `${SUPABASE_URL}/rest/v1/contacts?id=eq.${encodeURIComponent(data.id)}`;

  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// OPERATION: review_walkaround
// PATCH /rest/v1/walkaround_review_queue?id=eq.{id}
// data: { id, status, review_outcome }
//   - status must be 'approved' or 'rejected'
//   - review_outcome must be one of the 8 taxonomy values
//   - an already-approved row only gains a missing review_outcome (status/reviewed_at kept);
//     a different outcome on top of a recorded one is rejected (409)
// Uses Prefer: return=representation so we can confirm exactly one row updated.
// ---------------------------------------------------------------------------
async function handleReviewWalkaround({ data, svcKey }) {
  if (data.id == null || data.id === '') {
    return { status: 400, body: { error: 'data.id is required' } };
  }
  if (!WALKAROUND_REVIEW_STATUSES.has(data.status)) {
    return { status: 400, body: { error: "data.status must be 'approved' or 'rejected'" } };
  }
  if (!WALKAROUND_REVIEW_OUTCOMES.has(data.review_outcome)) {
    return { status: 400, body: { error: 'data.review_outcome is missing or not in the 8 allowed taxonomy values' } };
  }

  const rowUrl = `${SUPABASE_URL}/rest/v1/walkaround_review_queue?id=eq.${encodeURIComponent(data.id)}`;
  const readHeaders = { 'apikey': svcKey, 'Authorization': 'Bearer ' + svcKey };
  const curRes = await fetch(`${rowUrl}&select=id,status,review_outcome`, { headers: readHeaders });
  if (!curRes.ok) {
    return { status: 500, body: { error: 'queue row read failed' } };
  }
  const cur = await curRes.json();
  if (!Array.isArray(cur) || cur.length === 0) {
    return { status: 404, body: { error: 'queue row not found' } };
  }
  if (cur.length > 1) {
    return { status: 500, body: { error: 'multiple queue rows matched the id — data integrity issue' } };
  }

  // Already approved (Chief 2026-09-30): the approval event already happened, so status and
  // reviewed_at are never rewritten. A missing outcome is recorded (outcome only); an
  // existing outcome is never silently overwritten.
  if (cur[0].status === 'approved' && data.status === 'approved') {
    const existing = cur[0].review_outcome;
    if (existing != null) {
      if (existing === data.review_outcome) return { status: 200, body: { ok: true, id: cur[0].id } };
      return { status: 409, body: { error: `review_outcome is already recorded as '${existing}' — not overwritten` } };
    }
    const setRes = await fetch(`${rowUrl}&status=eq.approved&review_outcome=is.null`, {
      method: 'PATCH',
      headers: { ...readHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
      body: JSON.stringify({ review_outcome: data.review_outcome }),
    });
    if (!setRes.ok) {
      const errText = await setRes.text();
      return { status: setRes.status, body: { error: errText } };
    }
    const set = await setRes.json();
    if (!Array.isArray(set) || set.length !== 1) {
      return { status: 409, body: { error: 'queue row changed while recording review_outcome — reload and retry' } };
    }
    return { status: 200, body: { ok: true, id: set[0].id } };
  }

  // Allowlist enforced: only these three columns travel to Supabase.
  const payload = {
    status:         data.status,
    review_outcome: data.review_outcome,
    reviewed_at:    new Date().toISOString(),
  };

  const url = rowUrl;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey':        svcKey,
      'Authorization': 'Bearer ' + svcKey,
      'Content-Type':  'application/json',
      'Prefer':        'return=representation',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errText = await res.text();
    return { status: res.status, body: { error: errText } };
  }
  const updated = await res.json();
  if (!Array.isArray(updated) || updated.length === 0) {
    return { status: 404, body: { error: 'queue row not found' } };
  }
  if (updated.length > 1) {
    return { status: 500, body: { error: 'multiple queue rows matched the id — data integrity issue' } };
  }
  return { status: 200, body: { ok: true, id: updated[0].id } };
}

// ---------------------------------------------------------------------------
// OPERATION: publish_walkaround
// Ported from netlify/functions/publish-walkaround.js in the sister site repo.
// Deterministic governance: no AI, no generation, no editing.
//
// WRITE BOUNDARY: this handler writes to `inventory` in EXACTLY ONE place
// (step 6), and the only column it touches there is `buyer_intelligence`.
// All other writes target walkaround_review_queue.
//
// data: { id }  OR  { stock, engine_version }
// ---------------------------------------------------------------------------
async function handlePublishWalkaround({ data, svcKey, userEmail }) {
  const idParam = data.id ? String(data.id).trim() : '';
  const stockParam = data.stock ? String(data.stock).trim() : '';
  const evParam = data.engine_version ? String(data.engine_version).trim() : '';
  const haveId = !!idParam;
  const haveStockPair = !!stockParam && !!evParam;
  if (!haveId && !haveStockPair) {
    return { status: 400, body: { error: 'Provide data.id or data.stock + data.engine_version' } };
  }

  const headers = {
    'apikey':        svcKey,
    'Authorization': 'Bearer ' + svcKey,
    'Content-Type':  'application/json',
  };

  // 1. Fetch queue row
  let queueUrl = `${SUPABASE_URL}/rest/v1/walkaround_review_queue?select=*`;
  if (haveId) {
    queueUrl += `&id=eq.${encodeURIComponent(idParam)}`;
  } else {
    queueUrl += `&stock=eq.${encodeURIComponent(stockParam)}`;
    queueUrl += `&engine_version=eq.${encodeURIComponent(evParam)}`;
  }
  const qRes = await fetch(queueUrl, { headers });
  if (!qRes.ok) {
    const errText = await qRes.text();
    return { status: 500, body: { ok: false, error: 'queue fetch failed: ' + errText } };
  }
  const queueRows = await qRes.json();
  if (!Array.isArray(queueRows) || queueRows.length === 0) {
    return { status: 404, body: { ok: false, error: 'queue row not found' } };
  }
  if (queueRows.length > 1) {
    return { status: 500, body: { ok: false, error: 'multiple queue rows matched the input — data integrity issue' } };
  }
  const row = queueRows[0];

  // 2. Hard gate (no writes have happened yet)
  if (row.status !== 'approved') {
    return { status: 400, body: { ok: false, error: `only approved rows can be published (status='${row.status}')` } };
  }
  // Fail closed without a recorded review outcome (Chief 2026-09-30): every publication
  // carries one of the eight taxonomy values. Nothing is written on this rejection.
  if (!WALKAROUND_REVIEW_OUTCOMES.has(row.review_outcome)) {
    return { status: 409, body: { ok: false, error: row.review_outcome == null
      ? 'review_outcome_missing: record a review outcome before publishing'
      : `review_outcome_invalid: '${row.review_outcome}' is not one of the 8 taxonomy values` } };
  }
  if (row.generated_bi == null && row.edited_bi == null) {
    return { status: 400, body: { ok: false, error: 'both generated_bi and edited_bi are null — nothing to publish' } };
  }

  // 3. Payload selection: edited_bi wins if present, else generated_bi
  const usedField = row.edited_bi != null ? 'edited_bi' : 'generated_bi';
  const payload = row.edited_bi != null ? row.edited_bi : row.generated_bi;

  // 4. Payload shape validation (reject abstain, require required keys)
  const shapeErrs = validateWalkaroundPayload(payload);
  if (shapeErrs.length) {
    return { status: 400, body: { ok: false, error: 'payload failed shape validation', details: shapeErrs, used: usedField } };
  }

  // 5. Snapshot existing inventory.buyer_intelligence for rollback. READ only.
  //    Also reads status/sold for the publish-safety gate (5b).
  const snapUrl = `${SUPABASE_URL}/rest/v1/inventory?select=buyer_intelligence,status,sold&stock=eq.${encodeURIComponent(row.stock)}`;
  const sRes = await fetch(snapUrl, { headers });
  if (!sRes.ok) {
    const errText = await sRes.text();
    await recordWalkaroundPublishError(svcKey, row.id, 'snapshot read failed: ' + errText);
    return { status: 500, body: { ok: false, error: 'snapshot read failed' } };
  }
  const snapRows = await sRes.json();
  if (!Array.isArray(snapRows) || snapRows.length === 0) {
    await recordWalkaroundPublishError(svcKey, row.id, `inventory has no row for stock='${row.stock}'`);
    return { status: 500, body: { ok: false, error: `inventory has no row for stock='${row.stock}'` } };
  }
  if (snapRows.length > 1) {
    await recordWalkaroundPublishError(svcKey, row.id, `inventory has ${snapRows.length} rows for stock='${row.stock}' (expected 1)`);
    return { status: 500, body: { ok: false, error: 'snapshot ambiguous' } };
  }
  const snapshot = snapRows[0].buyer_intelligence; // may be null — that is the correct rollback value

  // 5b. PUBLISH-SAFETY GATE (Chief 2026-09-25) — fail closed, no writes.
  //     Publishing never overwrites live Buyer Intelligence, never targets a sold or
  //     unpublished unit, and never publishes a unit under a governed hold. A future
  //     replacement workflow must be separately governed.
  const unit = snapRows[0];
  if (unit.status !== 'published') {
    return { status: 409, body: { ok: false, error: 'unit_not_published', stock: row.stock, unit_status: unit.status } };
  }
  if (unit.sold !== false) {
    return { status: 409, body: { ok: false, error: 'unit_sold', stock: row.stock } };
  }
  if (snapshot != null) {
    return { status: 409, body: { ok: false, error: 'unit_has_live_bi', stock: row.stock } };
  }
  const holdUrl = `${SUPABASE_URL}/rest/v1/bi_publication_hold?select=stock,reason&stock=eq.${encodeURIComponent(row.stock)}`;
  const hRes = await fetch(holdUrl, { headers });
  if (!hRes.ok) {
    return { status: 500, body: { ok: false, error: 'hold check failed' } };
  }
  const holds = await hRes.json();
  if (!Array.isArray(holds)) {
    return { status: 500, body: { ok: false, error: 'hold check failed' } };
  }
  if (holds.length) {
    return { status: 409, body: { ok: false, error: 'unit_held', stock: row.stock, reason: holds[0].reason } };
  }

  // 5c. SUPERSESSION GATE (Chief 2026-09-25) — only the newest supported generation for a
  //     stock may publish. Any newer supported generation (any status, including an
  //     abstention) supersedes this row. Unsupported engines and unreadable siblings fail closed.
  const reqRank = WALKAROUND_ENGINE_ORDER.indexOf(row.engine_version);
  if (reqRank < 0) {
    return { status: 409, body: { ok: false, error: 'unsupported_engine', stock: row.stock, engine_version: row.engine_version || null } };
  }
  const sibUrl = `${SUPABASE_URL}/rest/v1/walkaround_review_queue?select=id,engine_version,status&stock=eq.${encodeURIComponent(row.stock)}`;
  const sibRes = await fetch(sibUrl, { headers });
  if (!sibRes.ok) {
    return { status: 500, body: { ok: false, error: 'generation check failed' } };
  }
  const siblings = await sibRes.json();
  if (!Array.isArray(siblings)) {
    return { status: 500, body: { ok: false, error: 'generation check failed' } };
  }
  const newer = siblings
    .filter(x => x && x.id !== row.id && WALKAROUND_ENGINE_ORDER.indexOf(x.engine_version) > reqRank)
    .sort((a, b) => WALKAROUND_ENGINE_ORDER.indexOf(b.engine_version) - WALKAROUND_ENGINE_ORDER.indexOf(a.engine_version));
  if (newer.length) {
    return { status: 409, body: { ok: false, error: 'unit_generation_superseded', stock: row.stock, engine_version: row.engine_version, newer_engine: newer[0].engine_version } };
  }

  // 6. THE ONLY WRITE TO `inventory` IN THIS HANDLER.
  // Updates exactly one column (buyer_intelligence). Prefer: return=representation
  // gives us back the affected rows so we can confirm exactly 1.
  // The write itself re-asserts the gate (published, unsold, no live BI) so a state
  // change between the read and the write cannot slip through.
  const invUrl = `${SUPABASE_URL}/rest/v1/inventory?stock=eq.${encodeURIComponent(row.stock)}`
    + `&status=eq.published&sold=eq.false&buyer_intelligence=is.null`;
  const updRes = await fetch(invUrl, {
    method: 'PATCH',
    headers: { ...headers, 'Prefer': 'return=representation' },
    body: JSON.stringify({ buyer_intelligence: payload }),
  });
  if (!updRes.ok) {
    const errText = await updRes.text();
    await recordWalkaroundPublishError(svcKey, row.id, 'inventory update failed: ' + errText);
    return { status: 500, body: { ok: false, error: 'inventory update failed' } };
  }
  const updated = await updRes.json();
  if (!Array.isArray(updated) || updated.length === 0) {
    // Gate re-asserted at write time: the unit changed state after the read. Nothing written.
    return { status: 409, body: { ok: false, error: 'unit_state_changed', stock: row.stock } };
  }
  if (updated.length > 1) {
    await recordWalkaroundPublishError(svcKey, row.id, `inventory update affected ${updated.length} rows for stock='${row.stock}'`);
    return { status: 500, body: { ok: false, error: 'inventory update affected multiple rows' } };
  }

  // 7. Mark the queue row published. published_by = the L3-verified user email
  // (the TODO from the site-repo standalone version is now resolved).
  const publishedAt = new Date().toISOString();
  const queuePatchUrl = `${SUPABASE_URL}/rest/v1/walkaround_review_queue?id=eq.${encodeURIComponent(row.id)}`;
  const qPatchRes = await fetch(queuePatchUrl, {
    method: 'PATCH',
    headers: { ...headers, 'Prefer': 'return=minimal' },
    body: JSON.stringify({
      status:                      'published',
      published_at:                publishedAt,
      previous_buyer_intelligence: snapshot,           // null is a valid snapshot
      published_by:                userEmail || null,  // L3-verified, never caller-supplied
      publish_error:               null,
    }),
  });
  if (!qPatchRes.ok) {
    const errText = await qPatchRes.text();
    // Inventory is already updated, so we can't cleanly roll back from here.
    // Surface the failure loudly; an operator may need to manually reconcile.
    return { status: 500, body: {
      ok: false,
      error: 'inventory updated but queue write failed — queue row needs manual reconciliation',
      detail: errText,
      stock: row.stock,
      id: row.id,
    } };
  }

  // 8. Success
  return { status: 200, body: {
    ok: true,
    stock: row.stock,
    id: row.id,
    published_at: publishedAt,
    used: usedField,
  } };
}

// ---------------------------------------------------------------------------
// OPERATION: unpublish_walkaround
// Withdraw a published Walkaround (Chief ruling 2026-09-25, rollback integrity).
// Inverse of publish_walkaround: publish may only place BI onto a null slot, so
// unpublish may only take THIS row's publication back off — inventory BI → null.
//
//   - Fails closed (409 unit_bi_not_this_publication, zero writes) unless live
//     inventory.buyer_intelligence equals this row's published payload
//     (edited_bi ?? generated_bi — the same selection publish uses). A stale
//     superseded row, or a row whose live BI was corrected/replaced out of band,
//     can never overwrite or delete the BI that is actually live.
//   - The equality is re-asserted in the inventory write's own filter, so a BI
//     change between the read and the write cannot slip through.
//   - previous_buyer_intelligence is NEVER written back to inventory. It is
//     historical/audit material only, and this handler leaves it untouched.
//
// WRITE BOUNDARY: this handler writes to `inventory` in EXACTLY ONE place
// (step 5), and the only column it touches there is `buyer_intelligence` (→ null).
//
// data: { id }
// ---------------------------------------------------------------------------
async function handleUnpublishWalkaround({ data, svcKey }) {
  const idParam = data.id ? String(data.id).trim() : '';
  if (!idParam) {
    return { status: 400, body: { error: 'data.id is required' } };
  }

  const headers = {
    'apikey':        svcKey,
    'Authorization': 'Bearer ' + svcKey,
    'Content-Type':  'application/json',
  };

  // 1. Fetch queue row
  const queueUrl = `${SUPABASE_URL}/rest/v1/walkaround_review_queue?select=*&id=eq.${encodeURIComponent(idParam)}`;
  const qRes = await fetch(queueUrl, { headers });
  if (!qRes.ok) {
    const errText = await qRes.text();
    return { status: 500, body: { ok: false, error: 'queue fetch failed: ' + errText } };
  }
  const queueRows = await qRes.json();
  if (!Array.isArray(queueRows) || queueRows.length === 0) {
    return { status: 404, body: { ok: false, error: 'queue row not found' } };
  }
  if (queueRows.length > 1) {
    return { status: 500, body: { ok: false, error: 'multiple queue rows matched the id — data integrity issue' } };
  }
  const row = queueRows[0];

  // 2. Hard gate — only published rows can be unpublished.
  if (row.status !== 'published') {
    return { status: 400, body: { ok: false, error: `only published rows can be unpublished (status='${row.status}')` } };
  }

  // 3. The payload this row published (same selection rule as publish_walkaround).
  const payload = row.edited_bi != null ? row.edited_bi : row.generated_bi;
  if (payload == null) {
    return { status: 409, body: { ok: false, error: 'unit_bi_not_this_publication', stock: row.stock, id: row.id } };
  }

  // 4. CURRENCY GATE — READ only. Live BI must be exactly this row's publication.
  const readUrl = `${SUPABASE_URL}/rest/v1/inventory?select=buyer_intelligence&stock=eq.${encodeURIComponent(row.stock)}`;
  const rRes = await fetch(readUrl, { headers });
  if (!rRes.ok) {
    return { status: 500, body: { ok: false, error: 'inventory read failed' } };
  }
  const invRows = await rRes.json();
  if (!Array.isArray(invRows) || invRows.length !== 1) {
    return { status: 500, body: { ok: false, error: `inventory must have exactly 1 row for stock='${row.stock}'` } };
  }
  if (!walkaroundJsonEqual(invRows[0].buyer_intelligence, payload)) {
    return { status: 409, body: { ok: false, error: 'unit_bi_not_this_publication', stock: row.stock, id: row.id } };
  }

  // 5. THE ONLY WRITE TO `inventory` IN THIS HANDLER: withdraw to null.
  // The filter re-asserts the currency gate at the write boundary (jsonb equality),
  // so the write lands only if live BI is still exactly this row's payload.
  const invUrl = `${SUPABASE_URL}/rest/v1/inventory?stock=eq.${encodeURIComponent(row.stock)}`
    + `&buyer_intelligence=eq.${encodeURIComponent(JSON.stringify(payload))}`;
  const updRes = await fetch(invUrl, {
    method: 'PATCH',
    headers: { ...headers, 'Prefer': 'return=representation' },
    body: JSON.stringify({ buyer_intelligence: null }),
  });
  if (!updRes.ok) {
    const errText = await updRes.text();
    await recordWalkaroundPublishError(svcKey, row.id, 'inventory withdraw failed: ' + errText);
    return { status: 500, body: { ok: false, error: 'inventory withdraw failed' } };
  }
  const updated = await updRes.json();
  if (!Array.isArray(updated) || updated.length === 0) {
    // Live BI changed between the read and the write. Nothing written.
    return { status: 409, body: { ok: false, error: 'unit_bi_not_this_publication', stock: row.stock, id: row.id } };
  }
  if (updated.length > 1) {
    await recordWalkaroundPublishError(svcKey, row.id, `inventory update affected ${updated.length} rows for stock='${row.stock}'`);
    return { status: 500, body: { ok: false, error: 'inventory update affected multiple rows' } };
  }

  // 6. Revert the queue row to approved. previous_buyer_intelligence is left
  // untouched (audit only); a later publish records its own snapshot.
  const queuePatchUrl = `${SUPABASE_URL}/rest/v1/walkaround_review_queue?id=eq.${encodeURIComponent(row.id)}`;
  const qPatchRes = await fetch(queuePatchUrl, {
    method: 'PATCH',
    headers: { ...headers, 'Prefer': 'return=minimal' },
    body: JSON.stringify({
      status:        'approved',
      published_at:  null,
      publish_error: null,
    }),
  });
  if (!qPatchRes.ok) {
    const errText = await qPatchRes.text();
    return { status: 500, body: {
      ok: false,
      error: 'inventory withdrawn but queue write failed — queue row needs manual reconciliation',
      detail: errText,
      stock: row.stock,
      id: row.id,
    } };
  }

  // 7. Success
  return { status: 200, body: { ok: true, stock: row.stock, id: row.id, withdrawn: true } };
}

// walkaroundJsonEqual — structural equality of two JSON values (object key order
// ignored, array order significant), matching jsonb equality for Walkaround payloads.
function walkaroundJsonEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((x, i) => walkaroundJsonEqual(x, b[i]));
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length
    && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && walkaroundJsonEqual(a[k], b[k]));
}

// validateWalkaroundPayload — returns an array of error strings; empty = OK.
// v1.4 contract (Foreman rulings 2026-09-18) — the stored object is EXACTLY what
// the live Walkaround cards consume:
//   torque_take[]           1..3 non-empty paragraph strings, display order, NO placeholder slot
//   decision_factors{}      makes_it_a_yes: 0..N non-empty strings — no count quota (Owner rule 2026-10-01: the
//                           evidence decides how many checks belong; 0 is valid and the VDP then omits the card);
//                           makes_it_a_yes_footer: optional; when present a non-empty string, and only with >= 1 item
//   uncertainty_type        optional: term|config|business|system|condition|ownership (or null)
//   buyer_question          optional non-empty string
//   version                 optional; when present must be "1.4"
//   title                   optional non-empty string (renderer default is "Torque Take")
// Rejected: abstain objects; obsolete v1.2/v1.3 keys (meet, meet_title, identity,
// buyer_checklist) — Card 1 is the governed DX and Buyer Intelligence does not
// recreate identity; a legacy-shaped payload must be re-generated, not republished.
const WALKAROUND_UNCERTAINTY_TYPES = new Set(['term', 'config', 'business', 'system', 'condition', 'ownership']);
function validateWalkaroundPayload(payload) {
  const errs = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    errs.push('payload is not an object');
    return errs;
  }
  if (payload.abstain === true) errs.push('cannot publish an abstain object');
  for (const k of ['meet', 'meet_title', 'identity', 'buyer_checklist']) {
    if (Object.prototype.hasOwnProperty.call(payload, k)) errs.push(`obsolete key "${k}" — not a v1.4 payload; regenerate under walkaround-v1.4-text`);
  }
  if (payload.version != null && payload.version !== '1.4') errs.push(`version "${payload.version}" is not "1.4"`);
  if (payload.title != null && (typeof payload.title !== 'string' || !payload.title.trim())) errs.push('title, when present, must be a non-empty string');

  const tt = payload.torque_take;
  if (!Array.isArray(tt)) {
    errs.push('torque_take is not an array');
  } else {
    if (tt.length < 1 || tt.length > 3) errs.push(`torque_take must hold 1 to 3 paragraphs (got ${tt.length})`);
    tt.forEach((s, i) => { if (typeof s !== 'string' || !s.trim() || /^\(unused/i.test(s.trim())) errs.push(`torque_take[${i}] is not a real paragraph`); });
  }

  const df = payload.decision_factors;
  if (!df || typeof df !== 'object' || Array.isArray(df)) {
    errs.push('missing decision_factors object');
  } else {
    const yes = df.makes_it_a_yes;
    if (!Array.isArray(yes)) errs.push('decision_factors.makes_it_a_yes is not an array');
    else {
      yes.forEach((s, i) => { if (typeof s !== 'string' || !s.trim()) errs.push(`decision_factors.makes_it_a_yes[${i}] is empty`); });
    }
    const footer = df.makes_it_a_yes_footer;
    if (footer != null) {
      if (typeof footer !== 'string' || !footer.trim()) errs.push('decision_factors.makes_it_a_yes_footer, when present, must be a non-empty string');
      else if (!Array.isArray(yes) || yes.length === 0) errs.push('decision_factors.makes_it_a_yes_footer requires at least one checklist item');
    }
  }

  if (payload.uncertainty_type != null && !WALKAROUND_UNCERTAINTY_TYPES.has(payload.uncertainty_type)) errs.push(`uncertainty_type "${payload.uncertainty_type}" is not an allowed value`);
  if (payload.buyer_question != null && (typeof payload.buyer_question !== 'string' || !payload.buyer_question.trim())) errs.push('buyer_question, when present, must be a non-empty string');
  return errs;
}

// Best-effort: write a publish_error breadcrumb on the queue row WITHOUT
// touching status. Used by both publish and unpublish failure paths so the
// queue row carries enough information for a reviewer to retry or escalate.
async function recordWalkaroundPublishError(svcKey, queueId, message) {
  try {
    await fetch(
      `${SUPABASE_URL}/rest/v1/walkaround_review_queue?id=eq.${encodeURIComponent(queueId)}`,
      {
        method: 'PATCH',
        headers: {
          'apikey':        svcKey,
          'Authorization': 'Bearer ' + svcKey,
          'Content-Type':  'application/json',
          'Prefer':        'return=minimal',
        },
        body: JSON.stringify({ publish_error: message }),
      }
    );
  } catch (e) {
    console.error(`[admin-write] failed to record publish_error on id=${queueId}: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------

// Copies only keys in allowedFields from obj — any other keys are dropped.
function pickFields(obj, allowedFields) {
  const result = {};
  for (const key of allowedFields) {
    if (key in obj) result[key] = obj[key];
  }
  return result;
}

// Returns an error string if field is missing/empty, null if valid.
function requireString(data, field) {
  const val = data[field];
  if (typeof val !== 'string' || val.trim() === '') {
    return `data.${field} is required and must be a non-empty string`;
  }
  return null;
}

function respond(statusCode, bodyObj) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyObj),
  };
}
