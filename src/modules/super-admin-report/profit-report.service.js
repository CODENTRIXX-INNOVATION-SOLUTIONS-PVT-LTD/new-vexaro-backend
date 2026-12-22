'use strict';

const mongoose = require('mongoose');
const { Shipment } = require('../shipments/shipment.model');
const { User } = require('../users/user.model');
const { Transaction } = require('../finance/finance.model');
const { UserRole, ShipmentStatus, TransactionType } = require('../../constants');
const { getPaginationParams } = require('../../utils/pagination');

/**
 * Profit & Margin report (Super Admin only).
 *
 * All figures are "booking profit": the split stored on the shipment when it was
 * booked. Cancelled shipments are excluded because their charges are refunded, and
 * reverse shipments because they are booked at zero cost. RTO and weight-dispute
 * wallet charges are not part of a shipment's stored profit, so they are returned
 * separately under `adjustments`.
 */

const IST_OFFSET = '+05:30';
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RANGE_DAYS = 30;
const MAX_DAILY_TREND_DAYS = 62;
const BREAKDOWN_LIMIT = 10;

const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;
const marginPercent = (profit, revenue) => (revenue > 0 ? roundMoney((profit / revenue) * 100) : 0);
const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** YYYY-MM-DD of a moment on the Indian calendar. */
const toIstDate = (date) => new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** Resolves the requested dates (whole IST days, both inclusive); defaults to the last 30 days. */
const resolveRange = (query, now = new Date()) => {
  const dateTo = query.dateTo || toIstDate(now);
  const dateFrom = query.dateFrom || toIstDate(new Date(now.getTime() - (DEFAULT_RANGE_DAYS - 1) * DAY_MS));
  const start = new Date(`${dateFrom}T00:00:00.000${IST_OFFSET}`);
  const end = new Date(new Date(`${dateTo}T00:00:00.000${IST_OFFSET}`).getTime() + DAY_MS);
  return { dateFrom, dateTo, start, end, days: Math.round((end - start) / DAY_MS) };
};

/** Long ranges are plotted per month so the chart stays readable. */
const resolveUnit = (range) => (range.days <= MAX_DAILY_TREND_DAYS ? 'day' : 'month');

// aggregate() does not cast strings, so IDs are converted explicitly.
const buildScope = (query) => {
  const scope = {};
  if (query.merchantId) scope.merchantId = toObjectId(query.merchantId);
  if (query.distributorId === 'direct') scope.distributorId = null;
  else if (query.distributorId) scope.distributorId = toObjectId(query.distributorId);
  if (query.serviceType) scope.serviceType = query.serviceType;
  if (query.carrier) scope.carrier = query.carrier;
  return scope;
};

const buildShipmentFilter = (query, range) => ({
  deletedAt: null,
  status: { $ne: ShipmentStatus.CANCELLED },
  isReturn: { $ne: true },
  createdAt: { $gte: range.start, $lt: range.end },
  ...buildScope(query),
});

const TOTALS = {
  shipments: { $sum: 1 },
  revenue: { $sum: '$merchantCost' },
  carrierCost: { $sum: '$carrierCost' },
  vexaroProfit: { $sum: '$vexaroProfit' },
  distributorProfit: { $sum: '$distributorProfit' },
};

const formatTotals = (row = {}) => ({
  shipments: row.shipments || 0,
  revenue: roundMoney(row.revenue),
  carrierCost: roundMoney(row.carrierCost),
  vexaroProfit: roundMoney(row.vexaroProfit),
  distributorProfit: roundMoney(row.distributorProfit),
  marginPercent: marginPercent(row.vexaroProfit, row.revenue),
});

const userName = (user) =>
  user?.companyName || [user?.firstName, user?.lastName].filter(Boolean).join(' ') || 'Unknown';

const groupBy = (field, limit) => [
  { $group: { _id: field, ...TOTALS } },
  { $sort: { vexaroProfit: -1, _id: 1 } },
  ...(limit ? [{ $limit: limit }] : []),
];

/** Every day/month in the range, so gaps are plotted as zero instead of being skipped. */
const listPeriods = (range, unit) => {
  const periods = [];
  const cursor = new Date(`${range.dateFrom}T00:00:00.000Z`);
  if (unit === 'month') cursor.setUTCDate(1);
  const last = new Date(`${range.dateTo}T00:00:00.000Z`);
  while (cursor <= last) {
    periods.push(cursor.toISOString().slice(0, unit === 'month' ? 7 : 10));
    if (unit === 'month') cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    else cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return periods;
};

/** RTO and weight-dispute wallet charges in the period; approved-dispute refunds are netted off. */
const getAdjustments = async (query, range) => {
  const scope = buildScope(query);
  const isScoped = Object.keys(scope).length > 0;

  const rows = await Transaction.aggregate([
    {
      $match: {
        createdAt: { $gte: range.start, $lt: range.end },
        $or: [
          { type: { $in: [TransactionType.RTO_CHARGE, TransactionType.DISPUTE_CHARGE] } },
          { type: TransactionType.REFUND, reference: /^REVS-/ },
        ],
      },
    },
    ...(isScoped
      ? [
          { $lookup: { from: Shipment.collection.name, localField: 'shipmentId', foreignField: '_id', as: 'shipment' } },
          { $match: { shipment: { $elemMatch: scope } } },
        ]
      : []),
    { $group: { _id: '$type', total: { $sum: '$amount' } } },
  ]);

  const totals = Object.fromEntries(rows.map((row) => [row._id, row.total]));
  return {
    rtoCharges: roundMoney(totals[TransactionType.RTO_CHARGE]),
    disputeCharges: roundMoney((totals[TransactionType.DISPUTE_CHARGE] || 0) - (totals[TransactionType.REFUND] || 0)),
  };
};

const getProfitReportService = async (query) => {
  const range = resolveRange(query);
  const unit = resolveUnit(range);

  const [[facets], adjustments] = await Promise.all([
    Shipment.aggregate([
      { $match: buildShipmentFilter(query, range) },
      {
        $project: {
          merchantId: 1, distributorId: 1, carrier: 1, serviceType: 1, createdAt: 1,
          merchantCost: 1, carrierCost: 1, vexaroProfit: 1, distributorProfit: 1,
        },
      },
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: null,
                ...TOTALS,
                missingCostCount: { $sum: { $cond: [{ $gt: ['$carrierCost', 0] }, 0, 1] } },
              },
            },
          ],
          trend: [
            {
              $group: {
                _id: {
                  $dateToString: {
                    format: unit === 'day' ? '%Y-%m-%d' : '%Y-%m',
                    date: '$createdAt',
                    timezone: IST_OFFSET,
                  },
                },
                ...TOTALS,
              },
            },
          ],
          byDistributor: groupBy({ $ifNull: ['$distributorId', null] }, BREAKDOWN_LIMIT),
          byMerchant: groupBy('$merchantId', BREAKDOWN_LIMIT),
          byCarrier: groupBy({ $ifNull: ['$carrier', null] }),
          byService: groupBy('$serviceType'),
        },
      },
    ]),
    getAdjustments(query, range),
  ]);

  const userIds = [...facets.byDistributor, ...facets.byMerchant].map((row) => row._id).filter(Boolean);
  const users = await User.find({ _id: { $in: userIds } }).select('firstName lastName companyName').lean();
  const names = new Map(users.map((user) => [user._id.toString(), userName(user)]));
  const nameOf = (id) => names.get(id.toString()) || 'Unknown';

  const trendByPeriod = new Map(facets.trend.map((row) => [row._id, row]));
  const [totals] = facets.summary;

  return {
    range: { dateFrom: range.dateFrom, dateTo: range.dateTo, unit },
    summary: { ...formatTotals(totals), missingCostCount: totals?.missingCostCount || 0 },
    adjustments,
    trend: listPeriods(range, unit).map((period) => ({ period, ...formatTotals(trendByPeriod.get(period)) })),
    byDistributor: facets.byDistributor.map((row) => ({
      name: row._id ? nameOf(row._id) : 'Direct (no distributor)',
      ...formatTotals(row),
    })),
    byMerchant: facets.byMerchant.map((row) => ({ name: nameOf(row._id), ...formatTotals(row) })),
    byCarrier: facets.byCarrier.map((row) => ({ name: row._id || 'Not assigned', ...formatTotals(row) })),
    byService: facets.byService.map((row) => ({ name: row._id || 'Unknown', ...formatTotals(row) })),
  };
};

const SHIPMENT_FIELDS =
  'awb createdAt status carrier serviceType merchantId distributorId carrierCost distributorCost merchantCost vexaroProfit distributorProfit';

const buildListFilter = (query) => {
  const filter = buildShipmentFilter(query, resolveRange(query));
  if (query.search) {
    const term = new RegExp(escapeRegex(query.search), 'i');
    filter.$or = [{ awb: term }, { carrierAWB: term }];
  }
  return filter;
};

const findProfitShipments = (query) =>
  Shipment.find(buildListFilter(query))
    .select(SHIPMENT_FIELDS)
    .sort({ createdAt: -1, _id: -1 })
    .populate('merchantId', 'firstName lastName companyName')
    .populate('distributorId', 'firstName lastName companyName')
    .lean();

const formatShipment = (shipment) => ({
  id: shipment._id,
  awb: shipment.awb,
  createdAt: shipment.createdAt,
  status: shipment.status,
  carrier: shipment.carrier || null,
  serviceType: shipment.serviceType,
  merchant: userName(shipment.merchantId),
  distributor: shipment.distributorId ? userName(shipment.distributorId) : null,
  carrierCost: roundMoney(shipment.carrierCost),
  distributorCost: roundMoney(shipment.distributorCost),
  merchantCost: roundMoney(shipment.merchantCost),
  vexaroProfit: roundMoney(shipment.vexaroProfit),
  distributorProfit: roundMoney(shipment.distributorProfit),
  marginPercent: marginPercent(shipment.vexaroProfit, shipment.merchantCost),
});

const listProfitShipmentsService = async (query) => {
  const { page, limit, skip } = getPaginationParams(query, 20);
  const [shipments, total] = await Promise.all([
    findProfitShipments(query).skip(skip).limit(limit),
    Shipment.countDocuments(buildListFilter(query)),
  ]);
  return { items: shipments.map(formatShipment), total, page, limit };
};

const getProfitFiltersService = async () => {
  const [users, carriers] = await Promise.all([
    User.find({ role: { $in: [UserRole.DISTRIBUTOR, UserRole.MERCHANT] }, deletedAt: null })
      .select('firstName lastName companyName role')
      .lean(),
    Shipment.distinct('carrier', { deletedAt: null }),
  ]);
  const options = (role) =>
    users
      .filter((user) => user.role === role)
      .map((user) => ({ id: user._id, name: userName(user) }))
      .sort((a, b) => a.name.localeCompare(b.name));

  return {
    distributors: options(UserRole.DISTRIBUTOR),
    merchants: options(UserRole.MERCHANT),
    carriers: carriers.filter(Boolean).sort(),
  };
};

const CSV_COLUMNS = [
  ['AWB', (s) => s.awb],
  ['Booked On (IST)', (s) => toIstDate(new Date(s.createdAt))],
  ['Status', (s) => s.status],
  ['Merchant', (s) => s.merchant],
  ['Distributor', (s) => s.distributor || 'Direct'],
  ['Courier', (s) => s.carrier || ''],
  ['Service', (s) => s.serviceType],
  ['Courier Cost', (s) => s.carrierCost],
  ['Merchant Paid', (s) => s.merchantCost],
  ['Vexaro Profit', (s) => s.vexaroProfit],
  ['Distributor Profit', (s) => s.distributorProfit],
  ['Vexaro Margin %', (s) => s.marginPercent],
];

const toCsvCell = (value) => {
  if (typeof value === 'number') return String(value);
  // A leading = + - @ would run as a formula when the file is opened in Excel.
  const text = String(value ?? '').replace(/^(?=[=+\-@\t\r])/, "'");
  return `"${text.replace(/"/g, '""')}"`;
};

/** Yields the filtered shipments as CSV lines without loading them all into memory. */
const exportProfitCsvService = async function* (query) {
  yield `${CSV_COLUMNS.map(([header]) => header).join(',')}\n`;
  for await (const doc of findProfitShipments(query).cursor()) {
    const shipment = formatShipment(doc);
    yield `${CSV_COLUMNS.map(([, read]) => toCsvCell(read(shipment))).join(',')}\n`;
  }
};

module.exports = {
  IST_OFFSET,
  resolveRange,
  resolveUnit,
  listPeriods,
  buildShipmentFilter,
  roundMoney,
  marginPercent,
  userName,
  getProfitReportService,
  listProfitShipmentsService,
  getProfitFiltersService,
  exportProfitCsvService,
};
