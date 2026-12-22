'use strict';

const { Shipment } = require('../shipments/shipment.model');
const { User } = require('../users/user.model');
const { Transaction } = require('../finance/finance.model');
const { UserRole, ShipmentStatus } = require('../../constants');
const {
  IST_OFFSET,
  resolveRange,
  resolveUnit,
  listPeriods,
  buildShipmentFilter,
  roundMoney,
  marginPercent,
  userName,
} = require('./profit-report.service');

/**
 * One report per tab of the Super Admin "Reports & Analytics" page.
 *
 * Every figure covers the requested period (default: last 30 days, IST).
 * Revenue is what merchants paid for shipments, by the same rules as the
 * Profit & Margin report: cancelled and return shipments are left out.
 */

const LIST_LIMIT = 5;
const RANKING_LIMIT = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

const countIf = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });
const statusIs = (status) => ({ $eq: ['$status', status] });

// Same rule as buildShipmentFilter, for pipelines that also need the other shipments.
const IS_BILLED = { $and: [{ $ne: ['$status', ShipmentStatus.CANCELLED] }, { $ne: ['$isReturn', true] }] };

const DELIVERY_COUNTS = {
  shipments: { $sum: 1 },
  delivered: countIf(statusIs(ShipmentStatus.DELIVERED)),
  failed: countIf(statusIs(ShipmentStatus.DELIVERY_FAILED)),
  returned: countIf(statusIs(ShipmentStatus.RTO)),
  cancelled: countIf(statusIs(ShipmentStatus.CANCELLED)),
};

// $avg skips null, so shipments without a delivery date do not distort the average.
const AVG_DELIVERY_MS = {
  $avg: {
    $cond: [
      { $and: [statusIs(ShipmentStatus.DELIVERED), { $gt: ['$deliveredAt', null] }] },
      { $subtract: ['$deliveredAt', '$createdAt'] },
      null,
    ],
  },
};

const allShipments = (range) => ({ deletedAt: null, createdAt: { $gte: range.start, $lt: range.end } });

const periodKey = (unit) => ({
  $dateToString: { format: unit === 'day' ? '%Y-%m-%d' : '%Y-%m', date: '$createdAt', timezone: IST_OFFSET },
});

const fillTrend = (range, rows, field) => {
  const values = new Map(rows.map((row) => [row._id, row[field]]));
  return listPeriods(range, resolveUnit(range)).map((period) => ({ period, value: roundMoney(values.get(period)) }));
};

const formatRange = (range) => ({ dateFrom: range.dateFrom, dateTo: range.dateTo, unit: resolveUnit(range) });

/** Share of finished deliveries that succeeded; null while nothing has finished. */
const successRate = ({ delivered = 0, failed = 0, returned = 0 } = {}) => {
  const finished = delivered + failed + returned;
  return finished ? roundMoney((delivered / finished) * 100) : null;
};

const averageDays = (row) => (row?.avgDeliveryMs == null ? null : Math.round((row.avgDeliveryMs / DAY_MS) * 10) / 10);

const loadNames = async (ids) => {
  const users = await User.find({ _id: { $in: ids } }).select('firstName lastName companyName').lean();
  const names = new Map(users.map((user) => [user._id.toString(), userName(user)]));
  return (id) => names.get(String(id)) || 'Unknown';
};

const getShipmentTabService = async (query) => {
  const range = resolveRange(query);
  const [[facets], recent] = await Promise.all([
    Shipment.aggregate([
      { $match: allShipments(range) },
      { $project: { merchantId: 1, status: 1, createdAt: 1, deliveredAt: 1, estimatedDelivery: 1 } },
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: null,
                ...DELIVERY_COUNTS,
                avgDeliveryMs: AVG_DELIVERY_MS,
                delayed: countIf({
                  $and: [
                    { $gt: ['$estimatedDelivery', null] },
                    { $lt: ['$estimatedDelivery', new Date()] },
                    { $not: [{ $in: ['$status', [ShipmentStatus.DELIVERED, ShipmentStatus.RTO, ShipmentStatus.CANCELLED]] }] },
                  ],
                }),
              },
            },
          ],
          trend: [{ $group: { _id: periodKey(resolveUnit(range)), shipments: { $sum: 1 } } }],
          byStatus: [{ $group: { _id: '$status', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }],
          topMerchants: [
            { $group: { _id: '$merchantId', ...DELIVERY_COUNTS } },
            { $sort: { shipments: -1, _id: 1 } },
            { $limit: LIST_LIMIT },
          ],
        },
      },
    ]),
    Shipment.find(allShipments(range))
      .select('awb status createdAt merchantId')
      .sort({ createdAt: -1, _id: -1 })
      .limit(LIST_LIMIT)
      .populate('merchantId', 'firstName lastName companyName')
      .lean(),
  ]);

  const nameOf = await loadNames(facets.topMerchants.map((row) => row._id));
  const totals = { shipments: 0, delivered: 0, failed: 0, returned: 0, cancelled: 0, delayed: 0, ...facets.summary[0] };

  return {
    range: formatRange(range),
    summary: {
      total: totals.shipments,
      delivered: totals.delivered,
      inProgress: totals.shipments - totals.delivered - totals.failed - totals.returned - totals.cancelled,
      failed: totals.failed,
      returned: totals.returned,
      cancelled: totals.cancelled,
      delayed: totals.delayed,
      successRate: successRate(totals),
      avgDeliveryDays: averageDays(totals),
    },
    trend: fillTrend(range, facets.trend, 'shipments'),
    byStatus: facets.byStatus.map((row) => ({ status: row._id, count: row.count })),
    topMerchants: facets.topMerchants.map((row) => ({
      id: row._id, name: nameOf(row._id), shipments: row.shipments, delivered: row.delivered,
    })),
    recentShipments: recent.map((shipment) => ({
      id: shipment._id,
      awb: shipment.awb,
      merchant: userName(shipment.merchantId),
      status: shipment.status,
      createdAt: shipment.createdAt,
    })),
  };
};

const getRevenueTabService = async (query) => {
  const range = resolveRange(query);
  const [[facets], [cancelled], transactions] = await Promise.all([
    Shipment.aggregate([
      { $match: buildShipmentFilter({}, range) },
      { $project: { merchantId: 1, createdAt: 1, merchantCost: 1, vexaroProfit: 1 } },
      {
        $facet: {
          summary: [
            { $group: { _id: null, orders: { $sum: 1 }, revenue: { $sum: '$merchantCost' }, profit: { $sum: '$vexaroProfit' } } },
          ],
          trend: [{ $group: { _id: periodKey(resolveUnit(range)), revenue: { $sum: '$merchantCost' } } }],
          topMerchants: [
            { $group: { _id: '$merchantId', orders: { $sum: 1 }, revenue: { $sum: '$merchantCost' } } },
            { $sort: { revenue: -1, _id: 1 } },
            { $limit: LIST_LIMIT },
          ],
        },
      },
    ]),
    Shipment.aggregate([
      { $match: { ...allShipments(range), status: ShipmentStatus.CANCELLED } },
      { $group: { _id: null, value: { $sum: '$merchantCost' } } },
    ]),
    Transaction.find({ createdAt: { $gte: range.start, $lt: range.end } })
      .select('type amount createdAt userId')
      .sort({ createdAt: -1, _id: -1 })
      .limit(LIST_LIMIT)
      .populate('userId', 'firstName lastName companyName')
      .lean(),
  ]);

  const nameOf = await loadNames(facets.topMerchants.map((row) => row._id));
  const { orders = 0, revenue = 0, profit = 0 } = facets.summary[0] || {};

  return {
    range: formatRange(range),
    summary: {
      revenue: roundMoney(revenue),
      orders,
      averageOrderValue: orders ? roundMoney(revenue / orders) : 0,
      profit: roundMoney(profit),
      marginPercent: marginPercent(profit, revenue),
      cancelledValue: roundMoney(cancelled?.value),
    },
    trend: fillTrend(range, facets.trend, 'revenue'),
    topMerchants: facets.topMerchants.map((row) => ({
      id: row._id, name: nameOf(row._id), orders: row.orders, revenue: roundMoney(row.revenue),
    })),
    recentTransactions: transactions.map((transaction) => ({
      id: transaction._id,
      user: userName(transaction.userId),
      type: transaction.type,
      amount: roundMoney(transaction.amount),
      createdAt: transaction.createdAt,
    })),
  };
};

const getMerchantTabService = async (query) => {
  const range = resolveRange(query);
  const merchants = { role: UserRole.MERCHANT, deletedAt: null };
  const joinedInPeriod = { ...merchants, createdAt: { $gte: range.start, $lt: range.end } };

  const [total, active, joined, recent, [facets]] = await Promise.all([
    User.countDocuments(merchants),
    User.countDocuments({ ...merchants, isActive: true }),
    User.aggregate([
      { $match: joinedInPeriod },
      { $group: { _id: periodKey(resolveUnit(range)), merchants: { $sum: 1 } } },
    ]),
    User.find(joinedInPeriod)
      .select('firstName lastName companyName isActive createdAt invitedBy')
      .sort({ createdAt: -1, _id: -1 })
      .limit(LIST_LIMIT)
      .populate('invitedBy', 'firstName lastName companyName role')
      .lean(),
    Shipment.aggregate([
      { $match: allShipments(range) },
      {
        $group: {
          _id: '$merchantId',
          ...DELIVERY_COUNTS,
          revenue: { $sum: { $cond: [IS_BILLED, '$merchantCost', 0] } },
        },
      },
      {
        $facet: {
          summary: [{ $group: { _id: null, merchants: { $sum: 1 }, shipments: { $sum: '$shipments' } } }],
          top: [{ $sort: { shipments: -1, _id: 1 } }, { $limit: RANKING_LIMIT }],
        },
      },
    ]),
  ]);

  const nameOf = await loadNames(facets.top.map((row) => row._id));
  const { merchants: shipping = 0, shipments = 0 } = facets.summary[0] || {};

  return {
    range: formatRange(range),
    summary: {
      total,
      active,
      inactive: total - active,
      joined: joined.reduce((sum, row) => sum + row.merchants, 0),
      shipping,
      averageShipments: shipping ? Math.round((shipments / shipping) * 10) / 10 : 0,
    },
    growth: fillTrend(range, joined, 'merchants'),
    topMerchants: facets.top.map((row) => ({
      id: row._id,
      name: nameOf(row._id),
      shipments: row.shipments,
      delivered: row.delivered,
      revenue: roundMoney(row.revenue),
    })),
    recentMerchants: recent.map((merchant) => ({
      id: merchant._id,
      name: userName(merchant),
      distributor: merchant.invitedBy?.role === UserRole.DISTRIBUTOR ? userName(merchant.invitedBy) : null,
      joinedAt: merchant.createdAt,
      isActive: Boolean(merchant.isActive),
    })),
  };
};

const getDistributorTabService = async (query) => {
  const range = resolveRange(query);
  const [distributors, merchantCounts, [facets]] = await Promise.all([
    User.find({ role: UserRole.DISTRIBUTOR, deletedAt: null }).select('firstName lastName companyName isActive').lean(),
    User.aggregate([
      { $match: { role: UserRole.MERCHANT, deletedAt: null, invitedBy: { $ne: null } } },
      { $group: { _id: '$invitedBy', merchants: { $sum: 1 } } },
    ]),
    Shipment.aggregate([
      { $match: { ...allShipments(range), distributorId: { $ne: null } } },
      {
        $project: {
          distributorId: 1, status: 1, isReturn: 1, isCOD: 1, codAmount: 1, merchantCost: 1,
          createdAt: 1, deliveredAt: 1, 'destination.state': 1,
        },
      },
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: null,
                ...DELIVERY_COUNTS,
                avgDeliveryMs: AVG_DELIVERY_MS,
                codDelivered: {
                  $sum: { $cond: [{ $and: ['$isCOD', statusIs(ShipmentStatus.DELIVERED)] }, '$codAmount', 0] },
                },
              },
            },
          ],
          byDistributor: [
            {
              $group: {
                _id: '$distributorId',
                ...DELIVERY_COUNTS,
                revenue: { $sum: { $cond: [IS_BILLED, '$merchantCost', 0] } },
              },
            },
          ],
          byState: [
            { $match: { 'destination.state': { $nin: [null, ''] } } },
            { $group: { _id: { $trim: { input: '$destination.state' } }, shipments: { $sum: 1 } } },
            { $sort: { shipments: -1, _id: 1 } },
            { $limit: RANKING_LIMIT },
          ],
        },
      },
    ]),
  ]);

  const merchantsOf = new Map(merchantCounts.map((row) => [row._id.toString(), row.merchants]));
  const statsOf = new Map(facets.byDistributor.map((row) => [String(row._id), row]));
  const totals = { shipments: 0, delivered: 0, failed: 0, returned: 0, codDelivered: 0, ...facets.summary[0] };

  return {
    range: formatRange(range),
    summary: {
      total: distributors.length,
      active: distributors.filter((distributor) => distributor.isActive).length,
      shipments: totals.shipments,
      delivered: totals.delivered,
      undelivered: totals.failed + totals.returned,
      codDelivered: roundMoney(totals.codDelivered),
      successRate: successRate(totals),
      avgDeliveryDays: averageDays(totals),
    },
    // Distributors without shipments are listed too, so quiet ones are visible.
    topDistributors: distributors
      .map((distributor) => {
        const id = distributor._id.toString();
        const stats = statsOf.get(id);
        return {
          id,
          name: userName(distributor),
          merchants: merchantsOf.get(id) || 0,
          shipments: stats?.shipments || 0,
          delivered: stats?.delivered || 0,
          successRate: successRate(stats),
          revenue: roundMoney(stats?.revenue),
        };
      })
      .sort((a, b) => b.shipments - a.shipments || a.name.localeCompare(b.name))
      .slice(0, RANKING_LIMIT),
    byState: facets.byState.map((row) => ({ state: row._id, shipments: row.shipments })),
  };
};

module.exports = {
  getShipmentTabService,
  getRevenueTabService,
  getMerchantTabService,
  getDistributorTabService,
};
