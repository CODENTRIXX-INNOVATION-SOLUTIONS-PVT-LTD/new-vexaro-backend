'use strict';

jest.mock('../../../src/modules/shipments/shipment.model', () => ({
  Shipment: { aggregate: jest.fn(), find: jest.fn(), collection: { name: 'shipments' } },
}));
jest.mock('../../../src/modules/users/user.model', () => ({
  User: { find: jest.fn(), aggregate: jest.fn(), countDocuments: jest.fn() },
}));
jest.mock('../../../src/modules/finance/finance.model', () => ({
  Transaction: { aggregate: jest.fn(), find: jest.fn() },
}));

const { Shipment } = require('../../../src/modules/shipments/shipment.model');
const { User } = require('../../../src/modules/users/user.model');
const { Transaction } = require('../../../src/modules/finance/finance.model');
const {
  getShipmentTabService,
  getRevenueTabService,
  getMerchantTabService,
  getDistributorTabService,
} = require('../../../src/modules/super-admin-report/tab-reports.service');
const { tabReportQueryDto } = require('../../../src/validation/schemas/reports');

const EMPTY_FACETS = {
  summary: [], trend: [], byStatus: [], topMerchants: [], top: [], byDistributor: [], byState: [],
};
const QUERY = { dateFrom: '2026-01-01', dateTo: '2026-01-03' };

const listQuery = (rows) => {
  const chain = { lean: async () => rows };
  ['select', 'sort', 'limit', 'populate'].forEach((method) => { chain[method] = () => chain; });
  return chain;
};

beforeEach(() => {
  jest.clearAllMocks();
  Shipment.aggregate.mockResolvedValue([EMPTY_FACETS]);
  Shipment.find.mockReturnValue(listQuery([]));
  Transaction.find.mockReturnValue(listQuery([]));
  User.find.mockReturnValue(listQuery([]));
  User.aggregate.mockResolvedValue([]);
  User.countDocuments.mockResolvedValue(0);
});

test('shipment tab: counts what is still moving and fills empty days', async () => {
  Shipment.aggregate.mockResolvedValue([{
    ...EMPTY_FACETS,
    summary: [{ shipments: 10, delivered: 3, failed: 1, returned: 1, cancelled: 2, delayed: 1, avgDeliveryMs: 2.5 * 864e5 }],
    trend: [{ _id: '2026-01-02', shipments: 10 }],
  }]);

  const { summary, trend } = await getShipmentTabService(QUERY);

  expect(summary).toMatchObject({ total: 10, inProgress: 3, successRate: 60, avgDeliveryDays: 2.5 });
  expect(trend).toEqual([
    { period: '2026-01-01', value: 0 },
    { period: '2026-01-02', value: 10 },
    { period: '2026-01-03', value: 0 },
  ]);
});

test('shipment tab: has no success rate or delivery time before anything is delivered', async () => {
  const { summary } = await getShipmentTabService(QUERY);
  expect(summary).toMatchObject({ total: 0, inProgress: 0, successRate: null, avgDeliveryDays: null });
});

test('revenue tab: counts only paid orders, without cancelled or return shipments', async () => {
  Shipment.aggregate
    .mockResolvedValueOnce([{ ...EMPTY_FACETS, summary: [{ orders: 4, revenue: 200, profit: 30 }] }])
    .mockResolvedValueOnce([{ value: 70 }]);

  const { summary } = await getRevenueTabService(QUERY);

  expect(Shipment.aggregate.mock.calls[0][0][0].$match).toMatchObject({
    deletedAt: null, status: { $ne: 'CANCELLED' }, isReturn: { $ne: true },
  });
  expect(summary).toEqual({
    revenue: 200, orders: 4, averageOrderValue: 50, profit: 30, marginPercent: 15, cancelledValue: 70,
  });
});

test('merchant tab: returns only the fields the page shows', async () => {
  User.countDocuments.mockResolvedValueOnce(5).mockResolvedValueOnce(4);
  User.find.mockReturnValue(listQuery([{
    _id: 'm1', companyName: 'Alpha', isActive: true, createdAt: new Date(0),
    invitedBy: { role: 'SUPER_ADMIN', companyName: 'Vexaro' }, passwordHash: 'secret', email: 'a@example.com',
  }]));

  const { summary, recentMerchants } = await getMerchantTabService(QUERY);

  expect(summary).toMatchObject({ total: 5, active: 4, inactive: 1, averageShipments: 0 });
  expect(recentMerchants).toEqual([
    { id: 'm1', name: 'Alpha', distributor: null, joinedAt: new Date(0), isActive: true },
  ]);
});

test('distributor tab: also lists distributors that shipped nothing', async () => {
  User.find.mockReturnValue(listQuery([
    { _id: 'd1', companyName: 'Quiet', isActive: false },
    { _id: 'd2', companyName: 'Busy', isActive: true },
  ]));
  User.aggregate.mockResolvedValue([{ _id: 'd2', merchants: 2 }]);
  Shipment.aggregate.mockResolvedValue([{
    ...EMPTY_FACETS, byDistributor: [{ _id: 'd2', shipments: 4, delivered: 1, failed: 0, returned: 1, revenue: 120 }],
  }]);

  const { summary, topDistributors } = await getDistributorTabService(QUERY);

  expect(summary).toMatchObject({ total: 2, active: 1 });
  expect(topDistributors).toEqual([
    { id: 'd2', name: 'Busy', merchants: 2, shipments: 4, delivered: 1, successRate: 50, revenue: 120 },
    { id: 'd1', name: 'Quiet', merchants: 0, shipments: 0, delivered: 0, successRate: null, revenue: 0 },
  ]);
});

test('the period must be a complete, valid date range', () => {
  expect(tabReportQueryDto.safeParse({}).success).toBe(true);
  expect(tabReportQueryDto.safeParse(QUERY).success).toBe(true);
  expect(tabReportQueryDto.safeParse({ dateFrom: '2026-01-01' }).success).toBe(false);
  expect(tabReportQueryDto.safeParse({ dateFrom: 'today', dateTo: '2026-01-03' }).success).toBe(false);
});
