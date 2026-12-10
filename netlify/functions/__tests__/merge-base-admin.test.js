'use strict';
// merge-base-admin.test.js — Chief 2 88629 ADMIN-A1 (2026-12-10). A successful HTTP read is not a merge base: exactly
// one well-formed matching row (with its id) is required before the adjudication guard runs, and the PATCH is bound
// to that verified id. Zero / several / malformed rows refuse the save with nothing written. Harness and fixtures
// copied from mileage-adjudication-admin.test.js (REAL handler, in-memory PostgREST fake).
// Run: node --test netlify/functions/__tests__/merge-base-admin.test.js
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
function tapFetch(override) {
  const inner = global.fetch; const calls = [];
  global.fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase(); calls.push({ method, url });
    if (override) { const o = override(method, url); if (o) return o; }
    return inner(url, opts);
  };
  return calls;
}
const resp = (json, status = 200) => ({ ok: status < 400, status, json: async () => json, text: async () => JSON.stringify(json) });
const isRead = (m, u) => m === 'GET' && u.includes('/rest/v1/inventory') && u.includes('select=id,stock,dealer,provenance');

test('MB1: zero matching rows -> 409 update_matched_no_row BEFORE any PATCH', async () => {
  const db = makeDb({ inventory: [] }); const calls = tapFetch();
  const r = await callServer('update_inventory', saveAndClose({ price: '1' }));
  assert.equal(r.status, 409); assert.equal(r.body.error, 'update_matched_no_row');
  assert.equal(patchOf(db).length, 0); assert.ok(!calls.some((c) => c.method === 'PATCH'));
});
test('MB2: two matching rows (first unmarked, second MARKED) -> 409 row_identity_ambiguous; nothing written to either', async () => {
  const a = row(UNMARKED, '136358'); a.id = 'row-A';
  const b = row(MARKED(), '136391'); b.id = 'row-B';
  const db = makeDb({ inventory: [a, b] });
  const r = await callServer('update_inventory', saveAndClose({ mileage: '136,358', price: '1' }));
  assert.equal(r.status, 409); assert.equal(r.body.error, 'row_identity_ambiguous');
  assert.equal(patchOf(db).length, 0);
  assert.deepEqual(db.tables.inventory[1].provenance.mileage, MARKED(), 'the uninspected marked row is untouched');
  assert.ok(r.warns.some((w) => /\[ADMIN-MERGE-BASE\].*ambiguous/.test(w)));
});
test('MB3: malformed reads refuse with 503 row_identity_unverified and nothing written (object body / row without id / non-object provenance)', async () => {
  for (const body of [{ not: 'an array' }, [{ provenance: {}, condition: 'Used', mileage: '1', transmission: '' }], [{ id: 'row-7539', stock: 'DBT-7539', dealer: DBT, provenance: 'oops' }], [{ id: { x: 1 }, stock: 'DBT-7539', dealer: DBT, provenance: {} }]]) {
    const db = makeDb({ inventory: [row(MARKED(), '136391')] });
    tapFetch((m, u) => (isRead(m, u) ? resp(body) : null));
    const r = await callServer('update_inventory', saveAndClose({ price: '1' }));
    assert.equal(r.status, 503, JSON.stringify(body)); assert.equal(r.body.error, 'row_identity_unverified');
    assert.equal(patchOf(db).length, 0);
  }
});
test('MB4: exactly one well-formed row -> read selects id and the PATCH is bound to id=eq.<verified id> (plus stock and dealer)', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] }); const calls = tapFetch();
  const r = await callServer('update_inventory', saveAndClose({ price: '43900' }));
  assert.equal(r.status, 200);
  const rd = calls.find((c) => isRead(c.method, c.url)); assert.ok(rd, 'read selects id');
  const p = calls.find((c) => c.method === 'PATCH');
  assert.match(p.url, /[?&]id=eq\.row-7539(&|$)/); assert.match(p.url, /stock=eq\.DBT-7539/); assert.match(p.url, /dealer=eq\./);
  assert.equal(db.tables.inventory[0].price, '43900');
});
test('MB5: if the verified row is replaced between read and write (same stock/dealer, new id), the id-bound PATCH matches nothing -> 409, nothing written', async () => {
  const db = makeDb({ inventory: [row(UNMARKED, '136358')] });
  tapFetch((m, u) => { if (m === 'PATCH') { db.tables.inventory[0].id = 'row-REPLACED'; } return null; });
  const r = await callServer('update_inventory', saveAndClose({ price: '1' }));
  assert.equal(r.status, 409); assert.equal(r.body.error, 'update_matched_no_row');
  assert.equal(db.tables.inventory[0].price, '45000');
});

test('MB6: returned record identity must equal the requested stock and dealer (different stock / different dealer -> 503, nothing written)', async () => {
  for (const over of [{ stock: 'DBT-9999' }, { dealer: 'Some Other Dealer' }]) {
    const db = makeDb({ inventory: [row(MARKED(), '136391')] });
    const bad = Object.assign(clone(row(MARKED(), '136391')), over);
    tapFetch((m, u) => (isRead(m, u) ? resp([bad]) : null));
    const r = await callServer('update_inventory', saveAndClose({ price: '1' }));
    assert.equal(r.status, 503, JSON.stringify(over)); assert.equal(r.body.error, 'row_identity_unverified');
    assert.equal(patchOf(db).length, 0);
  }
});
test('MB7: a valid save affects ONLY the verified row — a same-stock row at another dealer and a different stock at the same dealer are untouched', async () => {
  const target = row(UNMARKED, '136358');
  const otherDealer = Object.assign(row(UNMARKED, '136358'), { id: 'row-OTHER-DEALER', dealer: 'Some Other Dealer', price: '777' });
  const otherStock = Object.assign(row(UNMARKED, '1'), { id: 'row-OTHER-STOCK', stock: 'DBT-1111', price: '888' });
  const db = makeDb({ inventory: [target, otherDealer, otherStock] });
  const r = await callServer('update_inventory', saveAndClose({ price: '43900' }));
  assert.equal(r.status, 200);
  assert.equal(db.tables.inventory[0].price, '43900');
  assert.equal(db.tables.inventory[1].price, '777'); assert.equal(db.tables.inventory[2].price, '888');
  assert.equal(patchOf(db).length, 1);
});

// ---------- 88640 focused amend (Chief 2): provenance presence; every update_inventory identity-bound ----------
test('MB8: returned row OMITS the provenance property (identity fields valid) -> 503 row_identity_unverified, no PATCH', async () => {
  const db = makeDb({ inventory: [row(MARKED(), '136391')] }); const calls = [];
  const partial = { id: 'row-7539', stock: 'DBT-7539', dealer: DBT, condition: 'Used', mileage: '136391', transmission: null };
  tapFetch((m, u) => { calls.push(m); return isRead(m, u) ? resp([partial]) : null; });
  const r = await callServer('update_inventory', saveAndClose({ price: '1' }));
  assert.equal(r.status, 503); assert.equal(r.body.error, 'row_identity_unverified');
  assert.equal(patchOf(db).length, 0); assert.ok(!calls.includes('PATCH'));
});
test('MB9: explicit provenance: null (never-stamped row) -> valid admission; PATCH id-bound; provenance stamped from an empty base', async () => {
  const r0 = row(UNMARKED, '136358'); r0.provenance = null;
  const db = makeDb({ inventory: [r0] }); const calls = tapFetch();
  const r = await callServer('update_inventory', saveAndClose({ price: '43900', mileage: '136,400' }));
  assert.equal(r.status, 200);
  const p = calls.find((c) => c.method === 'PATCH'); assert.match(p.url, /[?&]id=eq\.row-7539(&|$)/);
  assert.equal(patchOf(db)[0].body.provenance.mileage.source, 'human_admin');
  assert.ok(!('adjudication' in patchOf(db)[0].body.provenance.mileage));
});
test('MB10: failed merge-base read (HTTP 500 or network error) -> EVERY save refused 503 provenance_unavailable, no PATCH — guarded and unguarded payloads alike', async () => {
  const unguarded = { filterStock: 'DBT-7539', dealer: DBT, price: '1', notes: 'n' };
  for (const [label, payload] of [['guarded', saveAndClose({ price: '1' })], ['unguarded-only', unguarded]]) {
    for (const fail of ['http500', 'throw']) {
      const db = makeDb({ inventory: [row(UNMARKED, '136358')] });
      tapFetch((m, u) => { if (isRead(m, u)) { if (fail === 'throw') throw new Error('network'); return resp({ message: 'upstream' }, 500); } return null; });
      const r = await callServer('update_inventory', payload);
      assert.equal(r.status, 503, label + '/' + fail); assert.equal(r.body.error, 'provenance_unavailable');
      assert.equal(patchOf(db).length, 0);
    }
  }
});
test('MB11: an update carrying NO provenance facts and NO guarded field (e.g. price + notes only) still reads the merge base and binds the PATCH to the verified id', async () => {
  const db = makeDb({ inventory: [row(UNMARKED, '136358')] }); const calls = tapFetch();
  const r = await callServer('update_inventory', { filterStock: 'DBT-7539', dealer: DBT, price: '43900', notes: 'n' });
  assert.equal(r.status, 200);
  assert.ok(calls.some((c) => isRead(c.method, c.url)), 'merge-base read performed');
  const p = calls.find((c) => c.method === 'PATCH'); assert.match(p.url, /[?&]id=eq\.row-7539(&|$)/);
  assert.equal(db.tables.inventory[0].price, '43900');
});

test('MB12 (88643): valid provenance OBJECT admitted; a valid unrelated edit (description only) is read, id-bound and changes ONLY the verified row; markers untouched', async () => {
  const target = row(MARKED(), '136391');
  const twinOtherDealer = Object.assign(row(MARKED(), '136391'), { id: 'row-OTHER-DEALER', dealer: 'Some Other Dealer', description: 'keep' });
  const db = makeDb({ inventory: [target, twinOtherDealer] }); const calls = tapFetch();
  const r = await callServer('update_inventory', { filterStock: 'DBT-7539', dealer: DBT, description: 'new copy' });
  assert.equal(r.status, 200);
  assert.ok(calls.some((c) => isRead(c.method, c.url)));
  const p = calls.find((c) => c.method === 'PATCH'); assert.match(p.url, /[?&]id=eq\.row-7539(&|$)/);
  assert.equal(db.tables.inventory[0].description, 'new copy'); assert.equal(db.tables.inventory[1].description, 'keep');
  assert.deepEqual(db.tables.inventory[0].provenance.mileage, MARKED()); assert.equal(patchOf(db).length, 1);
});
