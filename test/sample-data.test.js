import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { testStore, stopTestStore } from './helpers/mongo.js'
import { createApp } from '../src/app.js'

let server, base, db
const tokens = {}
const pw = { current_password: 'ownerpass1' }

before(async () => {
  db = await testStore()
  server = createApp(db).listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}/api`
  await call('POST', '/auth/setup', { username: 'owner', full_name: 'Owner', password: 'ownerpass1' })
  tokens.owner = (await call('POST', '/auth/login', { username: 'owner', password: 'ownerpass1' })).body.token
  await call('POST', '/users', { username: 'admin2', full_name: 'Admin Two', role: 'admin', password: 'adminpass1' })
  tokens.admin2 = (await call('POST', '/auth/login', { username: 'admin2', password: 'adminpass1' })).body.token
  const rows = Array.from({ length: 45 }, (_, i) => ({ barcode: `ph${i}`, name: `ITEM ${i}`, pack_size: [1, 10, 14, 30][i % 4], pack_price: 5000 + i * 500 }))
  rows.push({ barcode: 'rx1', name: 'RX ITEM', pack_size: 10, pack_price: 9000, schedule: 'rx' }, { barcode: 'np', name: 'NO PRICE', pack_size: 10 })
  await call('POST', '/products/import', { rows })
})
after(async () => {
  server.close()
  await stopTestStore()
})

async function call(method, path, body, as = 'owner') {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(tokens[as] ? { authorization: `Bearer ${tokens[as]}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, body: await res.json() }
}
const COLLECTIONS = ['sales', 'sale_items', 'purchases', 'purchase_items', 'supplier_payments', 'stock_movements', 'batches', 'suppliers', 'returns', 'return_items']
const counts = async () => Object.fromEntries(await Promise.all(COLLECTIONS.map(async (c) => [c, await db.col(c).countDocuments({})])))

test('only the owner, with the password, can load sample data', async () => {
  assert.equal((await call('POST', '/owner/sample-data', { current_password: 'adminpass1' }, 'admin2')).status, 403)
  assert.equal((await call('POST', '/owner/sample-data', { current_password: 'nope' })).status, 403)
  assert.equal((await counts()).sales, 0)
})

test('sample data is consistent and gives demand suggestions', async () => {
  // Two clicks at once load it once.
  const both = await Promise.all([call('POST', '/owner/sample-data', pw), call('POST', '/owner/sample-data', pw)])
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409])
  assert.equal((await call('GET', '/settings')).body.sample_data, undefined)

  const s = (await call('GET', '/demand/suggestions')).body
  assert.ok(s.suggestions.length >= 15, `suggestions: ${s.suggestions.length}`)
  assert.equal(new Set(s.suggestions.map((x) => x.supplier_name)).size, 3)
  assert.ok(s.idle.length >= 3, `idle: ${s.idle.length}`)

  // Stock equals the sum of its movements, never went negative, and every sale adds up.
  const moves = await db.all('stock_movements')
  assert.ok(moves.every((m) => m.balance >= 0 && m.ref_id > 0))
  for (const b of await db.all('batches')) assert.equal(b.qty_on_hand, moves.filter((m) => m.batch_id === b.id).reduce((t, m) => t + m.change, 0))
  const items = await db.all('sale_items')
  for (const sale of await db.all('sales')) {
    const own = items.filter((i) => i.sale_id === sale.id)
    assert.equal(sale.subtotal, own.reduce((t, i) => t + i.line_total, 0))
    assert.equal(sale.total, sale.subtotal + sale.round_off)
  }
  const sold = await db.all('products', { id: { $in: items.map((i) => i.product_id) } })
  assert.ok(sold.every((p) => p.schedule === 'otc'))
  const one = (await db.all('sales', {}, { limit: 1 }))[0]
  assert.equal((await call('GET', `/sales/${one.id}`)).body.items.length, items.filter((i) => i.sale_id === one.id).length)
  for (const path of ['/dashboard', '/suppliers', '/purchases', '/reports/low-stock']) assert.equal((await call('GET', path)).status, 200, path)
})

test('removing it keeps real records and only the real stock', async () => {
  await call('POST', '/tills/open', { opening_cash: 0 })
  const batch = (await db.all('batches', { qty_on_hand: { $gte: 30 } }))[0]
  // Real activity on sample records: a sale from a sample batch, a return of a sample sale, a delivery into a sample batch.
  const real = await call('POST', '/sales', { items: [{ product_id: batch.product_id, qty: batch.pack_size }], payment_method: 'card' })
  assert.equal(real.status, 201)
  const sampleItem = (await db.all('sale_items', { sample: 1 }))[0]
  assert.equal((await call('POST', `/sales/${sampleItem.sale_id}/returns`, { reason: 'test', items: [{ sale_item_id: sampleItem.id, qty: 1 }] })).status, 201)
  const topped = (await db.all('batches', { sample: 1, product_id: { $ne: batch.product_id } }))[0]
  const supplier = (await db.all('suppliers', { sample: 1 }))[0]
  const bought = await call('POST', '/purchases', { supplier_id: supplier.id, items: [
    { product_id: topped.product_id, batch_no: topped.batch_no, expiry_date: topped.expiry_date, packs: 5, pack_cost: 1000 }] })
  assert.equal(bought.status, 201)

  const r = await call('POST', '/owner/sample-data/remove', pw)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const left = await counts()
  assert.deepEqual([left.sales, left.purchases, left.returns, left.return_items, left.supplier_payments], [1, 1, 0, 0, 0])
  assert.equal((await db.get('batches', topped.id)).qty_on_hand, 5 * topped.pack_size)
  assert.ok((await db.all('batches', { id: { $ne: topped.id } })).every((b) => b.qty_on_hand === 0))
  assert.equal((await db.get('suppliers', supplier.id)).active, 0)
  assert.equal(left.suppliers, 1)
  assert.equal(await db.col('products').countDocuments({ $or: [{ reorder_level: { $gt: 0 } }, { sample_reorder_level: { $exists: true } }] }), 0)
  assert.equal((await call('GET', `/sales/${real.body.id}`)).body.items.length, 1)
})

test('loading next to real sales needs an explicit yes', async () => {
  assert.equal((await call('POST', '/owner/sample-data', pw)).status, 409)
  assert.equal((await call('POST', '/owner/sample-data', { ...pw, mix: true })).status, 201)
  const status = (await call('GET', '/owner/sample-data')).body
  assert.ok(status.loaded_at && status.sales > 100 && status.real_sales === 1)
})
