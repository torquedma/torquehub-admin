'use strict';
// transmission-adjudication-admin.test.js — Chief 1 88620 (2026-12-09). The ADMIN adjudication guard (88594 package)
// extended to transmission: an ordinary Save & Close never writes or erases a governed transmission marker; a different
// value is refused 409 with nothing written; same/blank/loaded values are dropped. Harness and fixtures copied from
// mileage-adjudication-admin.test.js. Markers carry SYNTHETIC TEST values.
// Run: node --test netlify/functions/__tests__/transmission-adjudication-admin.test.js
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

const DBT = 'DeBary Truck Sales';
const MARKER = { v: 1, value: '136391', authority: 'owner', authorized_by: 'TEST-ONLY', authorized_on: '1970-01-01',
  basis: 'owner_confirmation', evidence: [{ kind: 'odometer_photo', ref: 'TEST-ONLY' }, { kind: 'owner_ruling', ref: 'TEST-ONLY' }],
  ruling: 'TEST-ONLY', recorded_by: 'governed_sql', recorded_at: '1970-01-01T00:00:00Z' };
const MILES_REV2 = { as_of: '2026-12-09', trust: 'confirmed', value: '136391', source: 'human_admin', notes: ['TEST-ONLY 88586'],
  claims: [{ value: '136358', source: 'sandhills_direct', trust: 'attributed', relation: 'disputes' },
           { value: '136000', source: 'seller_text', trust: 'attributed', relation: 'contextualizes' }] };
const MARKED = (over) => Object.assign(clone(MILES_REV2), { adjudication: clone(MARKER) }, over || {});
const UNMARKED = { as_of: '2026-12-01', trust: 'attributed', value: '136358', source: 'sandhills_direct' };
const COND = { as_of: '2026-12-01', trust: 'attributed', value: 'Used', source: 'sandhills_direct' };
const row = (miles, col, condFact) => ({ id: 'row-7539', stock: 'DBT-7539', dealer: DBT, condition: 'Used', mileage: col, price: '45000',
  engine: '', description: 'd', provenance: { mileage: clone(miles), condition: clone(condFact || COND) } });
const saveAndClose = (over) => Object.assign({ filterStock: 'DBT-7539', dealer: DBT, year: '2020', make: 'Isuzu', model: 'NPR',
  trim: '', price: '45000', stock: 'DBT-7539', days: '0', condition: 'Used', fuel: 'Diesel', mileage: '136391', engine: '',
  transmission: '', drivetrain: '', engine_description: '', transmission_description: '', video_url: '', vin: 'JALC4W163L7010541',
  category: 'Truck', featured: 0, subcategory: 'Box Truck', description: 'd', notes: '', status: 'published', prod_status: null,
  model_locked: false, dx_locked: false, subcategory_locked: false, raw_description: null }, over || {});
const patchOf = (db) => db.writes.filter((w) => w.method === 'PATCH' && w.table === 'inventory');
const { readAdjudication } = require('../lib/provenance');
const TX = 'Allison 3000 Automatic';
const TMARK = Object.assign(clone(MARKER), { value: TX });
const TX_MARKED = (over) => Object.assign({ as_of: '2026-12-09', trust: 'attributed', value: TX, source: 'human_admin', adjudication: clone(TMARK) }, over || {});
const txRow = (fact, col) => { const r = row(UNMARKED, '136358'); r.transmission = col; r.provenance.transmission = clone(fact); return r; };
const save = (over) => saveAndClose(Object.assign({ mileage: '136358', transmission: TX }, over || {}));

test('TR1: MARKED transmission — unrelated price edit saves; transmission not in PATCH; marker byte-stable and valid', async () => {
  const db = makeDb({ inventory: [txRow(TX_MARKED(), TX)] });
  const r = await callServer('update_inventory', save({ price: '43900' }));
  assert.equal(r.status, 200);
  const [w] = patchOf(db);
  assert.equal(w.body.price, '43900'); assert.ok(!('transmission' in w.body));
  assert.deepEqual(db.tables.inventory[0].provenance.transmission, TX_MARKED());
  assert.equal(readAdjudication(db.tables.inventory[0].provenance.transmission).state, 'valid');
});
test('TR2: MARKED — same value with surrounding spaces / blank are no-op drops', async () => {
  let db = makeDb({ inventory: [txRow(TX_MARKED(), TX)] });
  let r = await callServer('update_inventory', save({ transmission: '  ' + TX + ' ' }));
  assert.equal(r.status, 200); assert.ok(!('transmission' in patchOf(db)[0].body));
  db = makeDb({ inventory: [txRow(TX_MARKED(), TX)] });
  r = await callServer('update_inventory', save({ transmission: '' }));
  assert.equal(r.status, 200); assert.ok(!('transmission' in patchOf(db)[0].body));
});
test('TR3: MARKED — a different transmission is refused 409 transmission_adjudicated; nothing written', async () => {
  const db = makeDb({ inventory: [txRow(TX_MARKED(), TX)] });
  const r = await callServer('update_inventory', save({ transmission: 'Manual - Eaton Fuller 10 Speed', price: '1' }));
  assert.equal(r.status, 409); assert.equal(r.body.error, 'transmission_adjudicated');
  assert.equal(r.body.adjudicated_value, TX); assert.match(r.body.message, /^Transmission on DBT-7539 is Owner-adjudicated/);
  assert.equal(patchOf(db).length, 0);
});
test('TR4: MALFORMED transmission marker — fail closed (different value 409; loaded value dropped + logged)', async () => {
  const bad = TX_MARKED({ adjudication: null });
  let db = makeDb({ inventory: [txRow(bad, TX)] });
  let r = await callServer('update_inventory', save({ transmission: 'Manual' }));
  assert.equal(r.status, 409); assert.equal(r.body.adjudication_state, 'malformed');
  db = makeDb({ inventory: [txRow(bad, TX)] });
  r = await callServer('update_inventory', save({ price: '44000' }));
  assert.equal(r.status, 200); assert.ok(!('transmission' in patchOf(db)[0].body));
  assert.ok(r.warns.some((x) => /\[ADJUDICATION-MALFORMED\].*transmission held/.test(x)));
});
test('TR5: UNMARKED transmission — Admin edit written and stamped exactly as before', async () => {
  const db = makeDb({ inventory: [txRow({ as_of: '2026-12-01', trust: 'attributed', value: TX, source: 'sandhills_direct' }, TX)] });
  const r = await callServer('update_inventory', save({ transmission: 'Manual - Eaton Fuller 10 Speed' }));
  assert.equal(r.status, 200);
  assert.equal(patchOf(db)[0].body.transmission, 'Manual - Eaton Fuller 10 Speed');
  assert.equal(patchOf(db)[0].body.provenance.transmission.source, 'human_admin');
});
test('TR6: mileage and condition guards unchanged alongside — mileage-marked row still refuses a different mileage', async () => {
  const r0 = txRow(TX_MARKED(), TX); r0.mileage = '136391'; r0.provenance.mileage = MARKED();
  const db = makeDb({ inventory: [r0] });
  const r = await callServer('update_inventory', save({ mileage: '136,358' }));
  assert.equal(r.status, 409); assert.equal(r.body.error, 'mileage_adjudicated'); assert.equal(patchOf(db).length, 0);
});
