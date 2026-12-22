'use strict';

jest.mock('../../../src/utils/cache', () => ({
  ...jest.requireActual('../../../src/utils/cache'),
  remember: (_key, _ttl, load) => load(),
}));
jest.mock('../../../src/modules/reports/report.repository');

const reportRepository = require('../../../src/modules/reports/report.repository');
const { shipmentReportService } = require('../../../src/modules/reports/report.service');

test('shipment report counts shipments per courier, within the caller\'s own shipments', async () => {
  let courierMatch;
  reportRepository.aggregateShipments.mockImplementation(async (pipeline) => {
    if (pipeline[1].$group._id !== '$carrier') return [];
    courierMatch = pipeline[0].$match;
    return [{ _id: 'Delhivery', count: 4 }, { _id: 'Amazon Transportation', count: 2 }];
  });

  const caller = { userId: '6aab913e93df236ab5e55216', role: 'MERCHANT' };
  const report = await shipmentReportService({}, caller);

  expect(report.byCourier).toEqual([
    { courier: 'Delhivery', count: 4 }, { courier: 'Amazon Transportation', count: 2 },
  ]);
  expect(String(courierMatch.merchantId)).toBe(caller.userId);
  expect(courierMatch.carrier).toEqual({ $nin: [null, ''] });
});
