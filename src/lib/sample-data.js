import { today, nowStamp, getSetting, setSetting } from '../db.js'
import { HttpError, badRequest } from './http.js'
import { packAmount, inclusiveTax, roundToRupee } from './money.js'
import { addDays } from './supplier-ledger.js'

// Sample purchases and sales for trying the reports, dashboard and demand suggestions.
// Everything created here carries sample: 1, so removeSampleData can take out exactly that and
// nothing else. Only priced over-the-counter items that never had stock are used.

const HISTORY_DAYS = 60
const COMMON = ['PANADOL', 'BRUFEN', 'DISPRIN', 'CALPOL', 'ARINAC', 'RIGIX', 'SOFTIN', 'GAVISCON', 'MUCAINE', 'SURBEX', 'CAC',
  'ORS', 'HYDRYLLIN', 'PONSTAN', 'NUBEROL', 'RISEK', 'FLAGYL', 'IMODIUM', 'VOLTRAL', 'POLYFAX', 'SANGOBION', 'NEUROBION', 'ZANTAC', 'BUSCOPAN']
// No phone numbers: "WhatsApp" on a demand list must not message a stranger.
const SUPPLIERS = [
  { name: 'City Medicine Traders', address: 'Wholesale Medicine Market', due_days: 30 },
  { name: 'Crescent Pharma Supply', address: 'Industrial Area', due_days: 21 },
  { name: 'Unity Surgical & Medical', address: 'Main Market', due_days: 15 },
]
const TAGGED = ['sales', 'sale_items', 'purchases', 'purchase_items', 'supplier_payments', 'stock_movements']

const rand = (min, max) => min + Math.floor(Math.random() * (max - min + 1))
const pick = (list) => list[rand(0, list.length - 1)]
const shuffle = (list) => {
  for (let i = list.length - 1; i > 0; i--) {
    const j = rand(0, i)
    ;[list[i], list[j]] = [list[j], list[i]]
  }
  return list
}
const pad = (n) => String(n).padStart(2, '0')

export async function sampleStatus(db) {
  const real = { sample: { $ne: 1 } }
  const [loadedAt, sales, purchases, realSales, realPurchases] = await Promise.all([
    getSetting(db, 'sample_data'),
    db.col('sales').countDocuments({ sample: 1 }), db.col('purchases').countDocuments({ sample: 1 }),
    db.col('sales').countDocuments(real), db.col('purchases').countDocuments(real),
  ])
  return { loaded_at: loadedAt || null, sales, purchases, real_sales: realSales, real_purchases: realPurchases }
}

// Up to `n` items, everyday medicines first.
async function chooseProducts(db, n) {
  const stocked = await db.col('batches').distinct('product_id')
  const usable = {
    _id: { $nin: stocked }, active: 1, schedule: 'otc', pack_price: { $gte: 1000, $lte: 300000 }, no_reorder: { $ne: 1 },
    pack_size: { $gte: 1, $lte: 100 },
  }
  const common = await db.all('products', { ...usable, name_lc: { $regex: `^(${COMMON.join('|').toLowerCase()})\\b` } }, { limit: 200 })
  const chosen = shuffle(common).slice(0, n)
  if (chosen.length < n) {
    const have = new Set(chosen.map((p) => p.id))
    const more = await db.all('products', usable, { limit: n * 4 })
    chosen.push(...more.filter((p) => !have.has(p.id)).slice(0, n - chosen.length))
  }
  return shuffle(chosen)
}

export async function loadSampleData(db, userId, { mix = false } = {}) {
  if (!mix) {
    const s = await sampleStatus(db)
    if (s.real_sales || s.real_purchases) {
      throw new HttpError(409, `This pharmacy already has ${s.real_sales} real sales and ${s.real_purchases} real purchases. Confirm that sample data may be mixed in.`)
    }
  }
  return db.tx(async () => {
    if (await getSetting(db, 'sample_data')) throw new HttpError(409, 'Sample data is already loaded. Remove it first.')
    // Written first, so two loads at the same moment collide here instead of both running.
    await setSetting(db, 'sample_data', nowStamp())

    const t = today()
    const now = nowStamp()
    const day = (ago) => addDays(t, -ago)
    const products = await chooseProducts(db, 36)
    if (!products.length) throw badRequest('Add products with prices first; sample data uses your own item list')

    // Most items run low (suggested), some are well stocked, some have not sold for over 90 days (idle).
    const plans = products.map((p, i) => {
      const kind = i % 6 === 5 ? 'idle' : i % 4 === 3 ? 'plenty' : 'low'
      const ps = p.pack_size || 1
      const qty = () => (p.allow_loose && ps >= 4 && Math.random() < 0.25 ? Math.round(ps / 2) : ps * pick([1, 1, 1, 2]))
      const chance = 0.4 + Math.random() * 0.5
      const sold = []
      if (kind === 'idle') for (const ago of [138, 127, 116, 104]) sold.push({ ago, qty: qty() })
      else for (let ago = HISTORY_DAYS; ago >= 0; ago--) if (Math.random() < chance) sold.push({ ago, qty: qty() })
      return { p, ps, kind, sold, supplier: i % SUPPLIERS.length }
    })

    const supplierIds = []
    for (const s of SUPPLIERS) {
      supplierIds.push(await db.insert('suppliers', { ...s, opening_balance: 0, active: 1, created_at: `${day(151)} 09:30:00`, sample: 1 }))
    }

    // Deliveries: one old one for idle items, then two per supplier covering the sales period.
    const deliveries = new Map()
    const deliver = (plan, round, ago, packs, expiryDays) => {
      const key = `${round}:${plan.supplier}`
      if (!deliveries.has(key)) deliveries.set(key, { supplier: plan.supplier, ago, round, lines: [] })
      const batch = { plan, packs, left: packs * plan.ps, expiry: addDays(t, expiryDays), batch_no: `${pick(['A', 'B', 'K', 'L', 'M'])}${rand(1000, 9999)}${round}` }
      deliveries.get(key).lines.push(batch)
      plan.batches.push(batch)
    }
    const reorder = []
    for (const plan of plans) {
      const { ps, sold, kind, supplier } = plan
      plan.batches = []
      const sum = (list) => list.reduce((s, x) => s + x.qty, 0)
      let left
      if (kind === 'idle') {
        const packs = Math.ceil(sum(sold) / ps) + 1
        deliver(plan, 0, 150 - supplier, packs, rand(200, 400))
        left = packs * ps - sum(sold)
      } else {
        const secondAgo = 31 - supplier
        const daily = sum(sold.filter((x) => x.ago <= 30)) / 30
        const target = kind === 'plenty' ? Math.ceil(daily * 40) : Math.floor(daily * Math.random() * 3)
        const first = Math.ceil(sum(sold.filter((x) => x.ago >= secondAgo)) / ps) + 1
        const second = Math.max(1, Math.ceil((sum(sold) + target) / ps) - first)
        deliver(plan, 1, 62 + supplier, first, rand(240, 420))
        deliver(plan, 2, secondAgo, second, rand(480, 760))
        left = (first + second) * ps - sum(sold)
      }
      if (!plan.p.reorder_level) reorder.push({ id: plan.p.id, level: kind === 'idle' ? left + ps : Math.max(ps * 2, 5) })
    }

    // Everything is built in memory in time order, then inserted in bulk with running ids.
    const events = []
    for (const d of deliveries.values()) events.push({ at: `${day(d.ago)} 08:${pad(rand(10, 55))}:00`, delivery: d })
    const byDay = new Map()
    for (const plan of plans) for (const s of plan.sold) byDay.set(s.ago, [...(byDay.get(s.ago) || []), { plan, qty: s.qty }])
    for (const [ago, lines] of byDay) {
      shuffle(lines)
      while (lines.length) {
        const at = `${day(ago)} ${pad(rand(9, 21))}:${pad(rand(0, 59))}:${pad(rand(0, 59))}`
        const items = lines.splice(0, pick([1, 1, 2, 2, 3, 4]))
        if (at <= now) events.push({ at, items }) // later today has not happened yet
      }
    }
    events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))

    const docs = { batches: [], purchases: [], purchase_items: [], sales: [], sale_items: [], stock_movements: [], supplier_payments: [] }
    const add = (name, doc) => {
      docs[name].push({ ...doc, sample: 1 })
      return docs[name].at(-1)
    }
    const move = (batch, change, reason, ref, at) => {
      batch.doc.qty_on_hand += change
      add('stock_movements', { batch: batch.doc, product_id: batch.plan.p.id, change, balance: batch.doc.qty_on_hand, reason, ref, user_id: userId, note: null, created_at: at })
    }
    for (const ev of events) {
      if (ev.delivery) {
        const d = ev.delivery
        const date = ev.at.slice(0, 10)
        const purchase = add('purchases', {
          supplier_id: supplierIds[d.supplier], invoice_no: String(rand(10000, 99999)), invoice_date: date, payment_type: 'credit',
          due_date: addDays(date, SUPPLIERS[d.supplier].due_days), gross: 0, discount: 0, total: 0, notes: null, user_id: userId,
          purchase_order_id: null, created_at: ev.at,
        })
        for (const b of d.lines) {
          const { p, ps } = b.plan
          const packCost = roundToRupee(p.pack_price * 0.85)
          const cost = Math.round(packCost / ps)
          b.doc = add('batches', {
            product_id: p.id, batch_no: b.batch_no, expiry_date: b.expiry, cost_price: cost, sale_price: Math.round(p.pack_price / ps),
            pack_price: p.pack_price, pack_size: ps, qty_on_hand: 0, created_at: ev.at,
          })
          add('purchase_items', {
            purchase, batch: b.doc, qty: b.packs * ps, cost_price: cost, line_total: b.packs * packCost, packs: b.packs, loose_qty: 0,
            bonus_qty: 0, pack_cost: packCost, discount_bps: 0, pack_price: p.pack_price, created_at: ev.at,
          })
          purchase.gross += b.packs * packCost
          move(b, b.packs * ps, 'purchase', purchase, ev.at)
        }
        purchase.total = purchase.gross
        // Older bills are paid; the latest ones are still owed.
        if (d.round < 2) {
          add('supplier_payments', {
            supplier_id: purchase.supplier_id, amount: purchase.total, method: 'bank', reference: null, paid_on: purchase.due_date, purchase,
            till_session_id: null, note: null, user_id: userId, created_at: `${purchase.due_date} 12:00:00`,
          })
        }
        continue
      }
      const sale = add('sales', {
        user_id: userId, customer_name: null, customer_phone: null, customer_id: null, account_due_date: null, loyalty_redeemed: 0,
        loyalty_discount: 0, prescription_id: null, subtotal: 0, discount: 0, tax: 0, round_off: 0, total: 0,
        payment_method: pick(['cash', 'cash', 'cash', 'cash', 'card', 'wallet']), till_session_id: null, has_controlled: 0, created_at: ev.at,
      })
      for (const { plan, qty } of ev.items) {
        const { p, ps } = plan
        let need = qty
        for (const b of plan.batches) {
          const take = b.doc ? Math.min(need, b.doc.qty_on_hand) : 0
          if (!take) continue
          need -= take
          const net = packAmount(take, p.pack_price, ps)
          const tax = inclusiveTax(net, p.gst_rate_bps || 0)
          add('sale_items', {
            sale, product_id: p.id, batch: b.doc, qty: take, unit_price: b.doc.sale_price, unit_cost: b.doc.cost_price, discount_bps: 0,
            discount: 0, gst_rate_bps: p.gst_rate_bps || 0, tax, line_total: net, returned_qty: 0, pack_size: ps, created_at: ev.at,
          })
          sale.subtotal += net
          sale.tax += tax
          move(b, -take, 'sale', sale, ev.at)
        }
      }
      sale.total = roundToRupee(sale.subtotal)
      sale.round_off = sale.total - sale.subtotal
      sale.amount_paid = sale.payment_method === 'cash' ? Math.ceil(sale.total / 10000) * 10000 : sale.total
      sale.change_due = sale.amount_paid - sale.total
    }

    for (const name of Object.keys(docs)) {
      if (!docs[name].length) continue
      const first = await db.reserveIds(name, docs[name].length)
      docs[name].forEach((d, i) => { d._id = d.id = first + i })
    }
    for (const s of docs.sales) s.invoice_no = `INV-${String(s.id).padStart(6, '0')}`
    // Links between records become ids now that every record has one.
    const LINKS = { batch: 'batch_id', sale: 'sale_id', purchase: 'purchase_id', ref: 'ref_id' }
    for (const [name, list] of Object.entries(docs)) {
      if (!list.length) continue
      await db.col(name).insertMany(list.map((d) => Object.fromEntries(
        Object.entries(d).map(([k, v]) => (LINKS[k] ? [LINKS[k], v.id] : [k, v])),
      )))
    }
    if (reorder.length) {
      await db.col('products').bulkWrite(reorder.map(({ id, level }) => ({
        updateOne: { filter: { _id: id }, update: { $set: { reorder_level: level, sample_reorder_level: level } } },
      })))
    }
    return { products: products.length, suppliers: supplierIds.length, purchases: docs.purchases.length, sales: docs.sales.length }
  })
}

// Takes out everything tagged sample, plus returns made against sample sales. Real records are never
// deleted: a sample batch or supplier they point to stays, holding only the real stock (if any).
export async function removeSampleData(db) {
  return db.tx(async () => {
    const sales = await db.col('sales').distinct('id', { sample: 1 })
    const batches = await db.col('batches').distinct('id', { sample: 1 })
    const suppliers = await db.col('suppliers').distinct('id', { sample: 1 })
    const returns = await db.col('returns').distinct('id', { sale_id: { $in: sales } })
    const returnMoves = { reason: 'return', ref_id: { $in: returns } }

    // What each batch holds once the sample movements are gone.
    const moved = await db.col('stock_movements').aggregate([
      { $match: { batch_id: { $in: batches }, $or: [{ sample: 1 }, returnMoves] } },
      { $group: { _id: '$batch_id', change: { $sum: '$change' } } },
    ]).toArray()
    const sampleChange = new Map(moved.map((m) => [m._id, m.change]))
    const removed = { sales: sales.length, purchases: await db.col('purchases').countDocuments({ sample: 1 }) }
    await db.col('return_items').deleteMany({ return_id: { $in: returns } })
    await db.col('returns').deleteMany({ _id: { $in: returns } })
    await db.col('stock_movements').deleteMany(returnMoves)
    for (const name of TAGGED) await db.col(name).deleteMany({ sample: 1 })

    const usedBatches = await db.col('stock_movements').distinct('batch_id', { batch_id: { $in: batches } })
    for (const b of await db.all('batches', { _id: { $in: usedBatches } })) {
      const qty = Math.max(0, b.qty_on_hand - (sampleChange.get(b.id) || 0))
      await db.col('batches').updateOne({ _id: b.id }, { $set: { qty_on_hand: qty }, $unset: { sample: '' } })
    }
    await db.col('batches').deleteMany({ sample: 1 })

    const usedSuppliers = new Set()
    for (const name of ['purchases', 'supplier_payments', 'purchase_orders', 'demand_lists']) {
      for (const id of await db.col(name).distinct('supplier_id', { supplier_id: { $in: suppliers } })) usedSuppliers.add(id)
    }
    await db.col('suppliers').updateMany({ _id: { $in: [...usedSuppliers] } }, { $set: { active: 0 }, $unset: { sample: '' } })
    await db.col('suppliers').deleteMany({ sample: 1 })

    // Reorder levels go back to none, unless someone has changed them since.
    await db.col('products').updateMany(
      { sample_reorder_level: { $exists: true }, $expr: { $eq: ['$reorder_level', '$sample_reorder_level'] } }, { $set: { reorder_level: 0 } },
    )
    await db.col('products').updateMany({ sample_reorder_level: { $exists: true } }, { $unset: { sample_reorder_level: '' } })
    await setSetting(db, 'sample_data', '')
    return { ...removed, kept_batches: usedBatches.length, kept_suppliers: usedSuppliers.size }
  })
}
