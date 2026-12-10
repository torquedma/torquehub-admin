'use strict';
// mileage-adjudication-admin.test.js — Chief 1 88594 (2026-12-09). The existing ADMIN adjudication guard extended to
// mileage: an ordinary Admin save never writes, replaces or erases a governed mileage marker; a different value (lower or
// higher) is refused 409 with nothing written; same/blank/loaded values are dropped. Harness copied from
// condition-adjudication-admin.test.js (REAL handler, in-memory PostgREST fake). Markers carry SYNTHETIC TEST values
// except the DBT-7539 REV2 fact shape (trust 'confirmed', value 136391, claims 136358/136000).
// Run: node --test netlify/functions/__tests__/mileage-adjudication-admin.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

process.env.SUPABASE_SERVICE_ROLE_KEY = 'svc';
process.env.ADMIN_EMAILS = 'ryan@example.com';
const clone = (x) => JSON.parse(JSON.stringify(x));
const quietly = async (fn) => {
  const q = [console.log, console.warn, console.error]; const warns = [];
  console.log = console.error = () => {}; console.warn = (...a) => warns.push(a.join(' '));
  try { return Object.assign(await fn(), { warns }); } finally { [console.log, console.warn, console.error] = q; }
};

function makeDb(tables, { failGet = false, patchError = null } = {}) {
  const db = { tables: clone(tables), writes: [] };
  const match = (row, filters) => filters.every(([k, op, v]) => op === 'eq' && row[k] != null && String(row[k]) === v);
  global.fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const res = (json, status = 200) => ({ ok: status < 400, status, json: async () => json, text: async () => JSON.stringify(json) });
    if (url.includes('/auth/v1/user')) return res({ email: 'ryan@example.com' });
    const m = url.match(/\/rest\/v1\/([a-z_]+)(?:\?(.*))?$/);
    if (!m) return res({ error: 'unexpected url ' + url }, 500);
    const [, table, qs = ''] = m; const filters = [];
    for (const part of qs.split('&').filter(Boolean)) {
      const i = part.indexOf('='); const k = part.slice(0, i), val = part.slice(i + 1);
      if (k === 'select') continue;
      const d = val.indexOf('.'); filters.push([k, val.slice(0, d), decodeURIComponent(val.slice(d + 1))]);
    }
    const rows = (db.tables[table] || []).filter((r) => match(r, filters));
    if (method === 'GET') return failGet ? res({ message: 'upstream unavailable' }, 500) : res(clone(rows));
    if (method === 'PATCH') {
      const body = JSON.parse(opts.body); db.writes.push({ method, table, body, prefer: (opts.headers && opts.headers.Prefer) || '' });
      if (patchError) return res(patchError.body, patchError.status);
      for (const r of rows) Object.assign(r, clone(body));
      // As PostgREST: Prefer return=representation answers with the affected rows, projected to ?select=.
      if (/return=representation/.test((opts.headers && opts.headers.Prefer) || '')) {
        const sel = (qs.split('&').find((x) => x.startsWith('select=')) || 'select=*').slice(7).split(',');
        return res(rows.map((r) => (sel[0] === '*' ? clone(r) : Object.fromEntries(sel.map((c) => [c, r[c] === undefined ? null : r[c]])))));
      }
      return res(null);
    }
    if (method === 'POST') {
      const body = JSON.parse(opts.body); db.writes.push({ method, table, body });
      for (const r of body) (db.tables[table] = db.tables[table] || []).push(Object.assign({ id: 'new-1' }, clone(r)));
      return res(body.map((r) => Object.assign({ id: 'new-1' }, r)));
    }
    return res({ error: 'unexpected method' }, 500);
  };
  return db;
}
async function callServer(operation, data) {
  delete require.cache[require.resolve('../admin-write.js')];
  const { handler } = require('../admin-write.js');
  const r = await quietly(() => handler({ httpMethod: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ operation, data }) }));
  return { status: r.statusCode, body: JSON.parse(r.body), warns: r.warns };
}

// ---------- fixtures ----------
const DBT = 'DeBary Truck Sales';
const MARKER = { v: 1, value: '136391', authority: 'owner', authorized_by: 'TEST-ONLY', authorized_on: '1970-01-01',
  basis: 'owner_confirmation', evidence: [{ kind: 'odometer_photo', ref: 'TEST-ONLY' }, { kind: 'owner_ruling', ref: 'TEST-ONLY' }],
  ruling: 'TEST-ONLY', recorded_by: 'governed_sql', recorded_at: '1970-01-01T00:00:00Z' };
// REV2 fact shape: source human_admin, trust 'confirmed' (not a TRUST_LEVEL -> rank 0, the 88592 defect).
const MILES_REV2 = { as_of: '2026-12-09', trust: 'confirmed', value: '136391', source: 'human_admin', notes: ['TEST-ONLY 88586'],
  claims: [{ value: '136358', source: 'sandhills_direct', trust: 'attributed', relation: 'disputes' },
           { value: '136000', source: 'seller_text', trust: 'attributed', relation: 'contextualizes' }] };
const MARKED = (over) => Object.assign(clone(MILES_REV2), { adjudication: clone(MARKER) }, over || {});
const UNMARKED = { as_of: '2026-12-01', trust: 'attributed', value: '136358', source: 'sandhills_direct' };
const COND = { as_of: '2026-12-01', trust: 'attributed', value: 'Used', source: 'sandhills_direct' };
const row = (miles, col, condFact) => ({ id: 'row-7539', stock: 'DBT-7539', dealer: DBT, condition: 'Used', mileage: col, price: '45000',
  engine: '', description: 'd', provenance: { mileage: clone(miles), condition: clone(condFact || COND) } });
// Save & Close as index.html sends it: mileage prefilled from the row (edit-mileage), condition from the select.
const saveAndClose = (over) => Object.assign({ filterStock: 'DBT-7539', dealer: DBT, year: '2020', make: 'Isuzu', model: 'NPR',
  trim: '', price: '45000', stock: 'DBT-7539', days: '0', condition: 'Used', fuel: 'Diesel', mileage: '136391', engine: '',
  transmission: '', drivetrain: '', engine_description: '', transmission_description: '', video_url: '', vin: 'JALC4W163L7010541',
  category: 'Truck', featured: 0, subcategory: 'Box Truck', description: 'd', notes: '', status: 'published', prod_status: null,
  model_locked: false, dx_locked: false, subcategory_locked: false, raw_description: null }, over || {});
const patchOf = (db) => db.writes.filter((w) => w.method === 'PATCH' && w.table === 'inventory');
const { readAdjudication } = require('../lib/provenance');

test('M1 control: UNMARKED row — Admin mileage edit writes and stamps exactly as before; no marker created', async () => {
  const db = makeDb({ inventory: [row(UNMARKED, '136358')] });
  const r = await callServer('update_inventory', saveAndClose({ mileage: '140,000' }));
  assert.equal(r.status, 200);
  const [w] = patchOf(db);
  assert.equal(w.body.mileage, '140,000');
  assert.equal(w.body.provenance.mileage.source, 'human_admin');
  assert.ok(!('adjudication' in w.body.provenance.mileage));
});

test('M2: MARKED (REV2 shape, trust confirmed) — unrelated price edit saves; mileage not in PATCH; marker byte-stable and still valid', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] });
  const r = await callServer('update_inventory', saveAndClose({ price: '43900' }));
  assert.equal(r.status, 200);
  const [w] = patchOf(db);
  assert.equal(w.body.price, '43900');
  assert.ok(!('mileage' in w.body));
  assert.deepEqual(w.body.provenance.mileage, MARKED());
  assert.equal(readAdjudication(db.tables.inventory[0].provenance.mileage).state, 'valid');
});

test('M3: MARKED — same value submitted with thousands separator ("136,391") is a no-op drop, 200', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] });
  const r = await callServer('update_inventory', saveAndClose({ mileage: '136,391' }));
  assert.equal(r.status, 200);
  assert.ok(!('mileage' in patchOf(db)[0].body));
  assert.equal(db.tables.inventory[0].mileage, '136391');
  assert.deepEqual(db.tables.inventory[0].provenance.mileage, MARKED());
});

test('M4: MARKED — blank mileage (stale form) dropped, not written', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] });
  const r = await callServer('update_inventory', saveAndClose({ mileage: '' }));
  assert.equal(r.status, 200);
  assert.ok(!('mileage' in patchOf(db)[0].body));
  assert.equal(db.tables.inventory[0].mileage, '136391');
});

test('M5: MARKED — LOWER conflicting Admin input (136,358) refused 409; nothing written (price edit too)', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] });
  const r = await callServer('update_inventory', saveAndClose({ mileage: '136,358', price: '1' }));
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'mileage_adjudicated');
  assert.equal(r.body.adjudicated_value, '136391');
  assert.match(r.body.message, /governed release/);
  assert.equal(patchOf(db).length, 0);
  assert.equal(db.tables.inventory[0].price, '45000');
});

test('M6: MARKED — HIGHER conflicting Admin input (136,500) refused 409; higher-wins is applied only through the governed path', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] });
  const r = await callServer('update_inventory', saveAndClose({ mileage: '136500' }));
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'mileage_adjudicated');
  assert.equal(patchOf(db).length, 0);
});

test('M7: MARKED — description edit and photo replacement remain functional; marker untouched', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] });
  let r = await callServer('update_inventory', saveAndClose({ description: 'new copy' }));
  assert.equal(r.status, 200);
  assert.equal(db.tables.inventory[0].description, 'new copy');
  r = await callServer('patch_inventory_photos', { stock: 'DBT-7539', filterStock: 'DBT-7539', dealer: DBT, photos: ['https://x/1.jpg'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(db.tables.inventory[0].photos, ['https://x/1.jpg']);
  assert.deepEqual(db.tables.inventory[0].provenance.mileage, MARKED());
});

test('M8: MALFORMED marker (adjudication: null) — fail-closed: different value 409; loaded value dropped with a log', async () => {
  const bad = MARKED({ adjudication: null });
  let db = makeDb({ inventory: [row(bad, '136391')] });
  let r = await callServer('update_inventory', saveAndClose({ mileage: '150000' }));
  assert.equal(r.status, 409);
  assert.equal(r.body.adjudication_state, 'malformed');
  assert.match(r.body.message, /governed reconcile/);
  db = makeDb({ inventory: [row(bad, '136391')] });
  r = await callServer('update_inventory', saveAndClose({ price: '44000' }));
  assert.equal(r.status, 200);
  assert.ok(!('mileage' in patchOf(db)[0].body));
  assert.deepEqual(db.tables.inventory[0].provenance.mileage, bad);
  assert.ok(r.warns.some((x) => /\[ADJUDICATION-MALFORMED\].*mileage held/.test(x)));
});

test('M9: INCONSISTENT (column 136358 ≠ marker 136391) — loaded column value dropped, held, logged; no write moves either', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136358')] });
  const r = await callServer('update_inventory', saveAndClose({ mileage: '136358', price: '44000' }));
  assert.equal(r.status, 200);
  assert.ok(!('mileage' in patchOf(db)[0].body));
  assert.equal(db.tables.inventory[0].mileage, '136358');
  assert.deepEqual(db.tables.inventory[0].provenance.mileage, MARKED());
  assert.ok(r.warns.some((x) => /\[ADJUDICATION-INCONSISTENT\].*mileage held/.test(x)));
});

test('M10: provenance unreadable + mileage in payload — 503, nothing written', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] }, { failGet: true });
  const r = await callServer('update_inventory', saveAndClose({ condition: undefined }));
  assert.equal(r.status, 503);
  assert.equal(patchOf(db).length, 0);
});

test('M11: condition protection preserved alongside mileage — condition change on a condition-marked row still 409 condition_adjudicated', async () => {
  const condMarked = Object.assign(clone(COND), { value: 'Salvaged', source: 'human_admin',
    adjudication: Object.assign(clone(MARKER), { value: 'Salvaged' }) });
  const r0 = row(MARKED(), '136391', condMarked); r0.condition = 'Salvaged';
  const db = makeDb({ inventory: [r0] });
  let r = await callServer('update_inventory', saveAndClose({ condition: 'Used' }));
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'condition_adjudicated');
  r = await callServer('update_inventory', saveAndClose({ condition: 'Salvaged', price: '40000' }));
  assert.equal(r.status, 200);
  const w = patchOf(db)[0].body;
  assert.ok(!('condition' in w) && !('mileage' in w));
  assert.deepEqual(db.tables.inventory[0].provenance.condition, r0.provenance.condition);
  assert.deepEqual(db.tables.inventory[0].provenance.mileage, r0.provenance.mileage);
});

test('M12: governed correction remains available — after governed SQL moves marker+column to 136500, Admin save with the loaded value is a no-op 200', async () => {
  const gov = MARKED({ value: '136500', adjudication: Object.assign(clone(MARKER), { value: '136500' }) });
  const db = makeDb({ inventory: [row(gov, '136500')] });
  const r = await callServer('update_inventory', saveAndClose({ mileage: '136,500', price: '44500' }));
  assert.equal(r.status, 200);
  assert.equal(db.tables.inventory[0].price, '44500');
  assert.equal(readAdjudication(db.tables.inventory[0].provenance.mileage).state, 'valid');
});

test('M13: an ordinary save cannot create or release a mileage marker (provenance never forwarded)', async () => {
  const db = makeDb({ inventory: [row(UNMARKED, '136358')] });
  const forged = { mileage: Object.assign(clone(UNMARKED), { adjudication: clone(MARKER) }) };
  const r = await callServer('update_inventory', saveAndClose({ mileage: '136358', provenance: forged }));
  assert.equal(r.status, 200);
  assert.ok(!('adjudication' in db.tables.inventory[0].provenance.mileage));
});
