'use strict';

jest.mock('../../../src/modules/shipments/shipment.model', () => ({
  Shipment: { aggregate: jest.fn(), find: jest.fn(), collection: { name: 'shipments' } },
}));
jest.mock('../../../src/modules/users/user.model', () => ({ User: { find: jest.fn() } }));
jest.mock('../../../src/modules/finance/finance.model', () => ({ Transaction: { aggregate: jest.fn() } }));

const { Shipment } = require('../../../src/modules/shipments/shipment.model');
const { User } = require('../../../src/modules/users/user.model');
const { Transaction } = require('../../../src/modules/finance/finance.model');
const {
  resolveRange,
  getProfitReportService,
  exportProfitCsvService,
} = require('../../../src/modules/super-admin-report/profit-report.service');
const { profitQueryDto } = require('../../../src/validation/schemas/reports');

const EMPTY_FACETS = { summary: [], trend: [], byDistributor: [], byMerchant: [], byCarrier: [], byService: [] };

beforeEach(() => {
  jest.clearAllMocks();
  User.find.mockReturnValue({ select: () => ({ lean: async () => [] }) });
  Transaction.aggregate.mockResolvedValue([]);
  Shipment.aggregate.mockResolvedValue([EMPTY_FACETS]);
});

describe('resolveRange', () => {
  test('treats dates as whole, inclusive IST days', () => {
    const range = resolveRange({ dateFrom: '2026-01-01', dateTo: '2026-01-01' });
    expect(range.start.toISOString()).toBe('2025-12-31T18:30:00.000Z');
    expect(range.end.toISOString()).toBe('2026-01-01T18:30:00.000Z');
    expect(range.days).toBe(1);
  });

  test('defaults to the last 30 days on the IST calendar', () => {
    // 20:00 UTC is already the next day in India
    const range = resolveRange({}, new Date('2026-03-31T20:00:00Z'));
    expect(range).toMatchObject({ dateFrom: '2026-03-03', dateTo: '2026-04-01', days: 30 });
  });
});

describe('getProfitReportService', () => {
  test('excludes cancelled, return and deleted shipments', async () => {
    await getProfitReportService({});
    const [{ $match }] = Shipment.aggregate.mock.calls[0][0];
    expect($match).toMatchObject({ deletedAt: null, status: { $ne: 'CANCELLED' }, isReturn: { $ne: true } });
  });

  test('calculates margin, fills empty days and nets off dispute refunds', async () => {
    const totals = { shipments: 2, revenue: 300, carrierCost: 200, vexaroProfit: 50, distributorProfit: 50 };
    Shipment.aggregate.mockResolvedValue([
      { ...EMPTY_FACETS, summary: [{ ...totals, missingCostCount: 1 }], trend: [{ _id: '2026-01-02', ...totals }] },
    ]);
    Transaction.aggregate.mockResolvedValue([
      { _id: 'RTO_CHARGE', total: 40 },
      { _id: 'DISPUTE_CHARGE', total: 30 },
      { _id: 'REFUND', total: 10 },
    ]);

    const report = await getProfitReportService({ dateFrom: '2026-01-01', dateTo: '2026-01-03' });

    expect(report.summary).toEqual({ ...totals, marginPercent: 16.67, missingCostCount: 1 });
    expect(report.trend.map((point) => [point.period, point.vexaroProfit])).toEqual([
      ['2026-01-01', 0], ['2026-01-02', 50], ['2026-01-03', 0],
    ]);
    expect(report.adjustments).toEqual({ rtoCharges: 40, disputeCharges: 20 });
  });

  test('returns zeros instead of NaN when there are no shipments', async () => {
    const { summary } = await getProfitReportService({});
    expect(summary).toMatchObject({ shipments: 0, vexaroProfit: 0, marginPercent: 0 });
  });
});

test('CSV export neutralises spreadsheet formulas and escapes quotes', async () => {
  const doc = {
    awb: 'VX-1', createdAt: new Date('2026-01-01T19:00:00Z'), status: 'DELIVERED', serviceType: 'STANDARD',
    merchantId: { companyName: '=HYPERLINK("x")' }, distributorId: null,
    carrierCost: 100, merchantCost: 125, vexaroProfit: 25, distributorProfit: 0,
  };
  const chain = { select: () => chain, sort: () => chain, populate: () => chain, lean: () => chain, cursor: () => [doc] };
  Shipment.find.mockReturnValue(chain);

  const lines = [];
  for await (const line of exportProfitCsvService({})) lines.push(line);

  expect(lines[1]).toBe('"VX-1","2026-01-02","DELIVERED","\'=HYPERLINK(""x"")","Direct","","STANDARD",100,125,25,0,20\n');
});

test.each([
  [{ dateFrom: '2026-13-01', dateTo: '2026-13-02' }],
  [{ dateFrom: '2026-01-01' }],
  [{ dateFrom: '2024-01-01', dateTo: '2026-01-01' }],
  [{ merchantId: 'abc' }],
])('rejects invalid query %j', (query) => {
  expect(profitQueryDto.safeParse(query).success).toBe(false);
});
