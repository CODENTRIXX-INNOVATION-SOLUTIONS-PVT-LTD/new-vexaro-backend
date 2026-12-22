'use strict';

/**
 * READ-ONLY report on COD orders booked before mar gins were settled at booking.
 *
 *   node scripts/check-cod-payouts.js            totals only
 *   node scripts/check-cod-payouts.js --list     also list the affected AWBs
 *
 * It only ever issues find queries, through the plain MongoDB driver: no Mongoose models are
 * loaded, so no index, collection or document can be created, changed or removed.
 * On a live database, still prefer a MongoDB user that only has the "read" role.
 */
require('dotenv').config({ quiet: true });
const { MongoClient } = require('mongoose').mongo;

const BATCH = 500;
const FIND = { maxTimeMS: 30000 };
const money = (value) => Math.round(Number(value || 0) * 100) / 100;

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set.');

  const client = new MongoClient(uri, {
    readPreference: 'secondaryPreferred', monitorCommands: true, serverSelectionTimeoutMS: 10000,
  });
  const commands = new Set();
  client.on('commandStarted', (event) => commands.add(event.commandName));

  const groups = {
    missedMargin: { label: 'Paid out, distributor margin never credited', awbs: [], total: 0 },
    chargedTwice: { label: 'Paid out, merchant paid shipping at booking AND from COD', awbs: [], total: 0 },
    distributorCharged: { label: 'Paid out, distributor also charged at booking', awbs: [], total: 0 },
    upcoming: { label: 'Not paid out yet, merchant would pay shipping twice', awbs: [], total: 0 },
  };
  const add = (key, awb, amount) => { groups[key].awbs.push(awb); groups[key].total += amount; };
  let checked = 0;
  let settledAtBooking = 0;

  const checkBatch = async (db, shipments) => {
    const cods = await db.collection('cods').find({ shipmentId: { $in: shipments.map((s) => s._id) } }, FIND).toArray();
    const codByShipment = new Map(cods.map((cod) => [String(cod.shipmentId), cod]));
    const references = [
      ...shipments.flatMap(({ awb }) => [
        `CREDIT-${awb}-SUPER-ADMIN`, `CHARGE-${awb}-MERCH`, `CHARGE-${awb}-DIST`, `REFUND-${awb}-MERCH`, `REFUND-${awb}-DIST`,
      ]),
      ...cods.flatMap(({ _id }) => [`COD-${_id}`, `COD-MARGIN-${_id}`, `COD-MARGIN-${_id}-DIST`]),
    ];
    const transactions = await db.collection('transactions')
      .find({ reference: { $in: references } }, { ...FIND, projection: { reference: 1, amount: 1, userId: 1 } }).toArray();
    const tx = new Map(transactions.map((t) => [t.reference, t]));

    for (const shipment of shipments) {
      const { awb } = shipment;
      checked += 1;
      if (tx.has(`CREDIT-${awb}-SUPER-ADMIN`)) { settledAtBooking += 1; continue; }

      const cod = codByShipment.get(String(shipment._id));
      const merchantCharge = !tx.has(`REFUND-${awb}-MERCH`) && tx.get(`CHARGE-${awb}-MERCH`);
      const distributorCharge = !tx.has(`REFUND-${awb}-DIST`) && tx.get(`CHARGE-${awb}-DIST`);
      const payout = cod && tx.get(`COD-${cod._id}`);

      if (!payout) {
        const open = !['CANCELLED', 'RTO'].includes(shipment.status) && cod?.status !== 'REMITTED';
        if (open && merchantCharge && shipment.merchantCost > 0) add('upcoming', awb, shipment.merchantCost);
        continue;
      }
      const distributorId = String(cod.distributorId || '');
      const marginPaid = [`COD-MARGIN-${cod._id}`, `COD-MARGIN-${cod._id}-DIST`]
        .some((reference) => tx.has(reference) && String(tx.get(reference).userId) === distributorId);
      if (distributorId && shipment.distributorProfit > 0 && !marginPaid) add('missedMargin', awb, shipment.distributorProfit);

      const deducted = money(cod.codAmount - payout.amount);
      if (merchantCharge && deducted > 0) add('chargedTwice', awb, deducted);
      if (distributorCharge) add('distributorCharged', awb, distributorCharge.amount);
    }
  };

  try {
    await client.connect();
    const db = client.db();
    console.log(`Database: ${db.databaseName} on ${client.options.hosts.join(', ')} (read-only check)`);

    const cursor = db.collection('shipments').find(
      { isCOD: true, isReturn: { $ne: true }, deletedAt: null },
      { projection: { awb: 1, status: 1, merchantCost: 1, distributorProfit: 1 }, batchSize: BATCH },
    );
    let batch = [];
    for await (const shipment of cursor) {
      batch.push(shipment);
      if (batch.length === BATCH) { await checkBatch(db, batch); batch = []; }
    }
    if (batch.length) await checkBatch(db, batch);

    console.log(`COD shipments checked: ${checked} (${settledAtBooking} settled at booking, not affected)\n`);
    for (const { label, awbs, total } of Object.values(groups)) {
      console.log(`${label}: ${awbs.length} orders, ₹${money(total).toFixed(2)}`);
      if (process.argv.includes('--list') && awbs.length) console.log(`  ${awbs.join(', ')}`);
    }
    console.log(`\nDatabase commands used: ${[...commands].join(', ')}`);
  } finally {
    await client.close();
  }
}

main().catch((error) => { console.error(`Check failed: ${error.message}`); process.exitCode = 1; });
