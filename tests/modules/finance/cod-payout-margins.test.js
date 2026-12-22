'use strict';

jest.mock('../../../src/utils/transaction', () => ({ runInTransaction: (fn) => fn(undefined) }));
jest.mock('../../../src/modules/finance/finance.repository');
jest.mock('../../../src/modules/shipments/shipment.repository');
jest.mock('../../../src/modules/finance/services/payment.service', () => ({ applyTransaction: jest.fn() }));
jest.mock('../../../src/modules/notifications/notification.service', () => ({ createNotification: jest.fn() }));
jest.mock('../../../src/modules/users/user.model', () => ({ User: { findOne: jest.fn() } }));
jest.mock('../../../src/modules/finance/finance.model', () => ({ COD: { findOne: jest.fn(), create: jest.fn() } }));
jest.mock('../../../src/modules/shipments/shipment.model', () => ({ Shipment: { findOne: jest.fn() } }));

const financeRepository = require('../../../src/modules/finance/finance.repository');
const shipmentRepository = require('../../../src/modules/shipments/shipment.repository');
const { applyTransaction } = require('../../../src/modules/finance/services/payment.service');
const { User } = require('../../../src/modules/users/user.model');
const { COD } = require('../../../src/modules/finance/finance.model');
const { Shipment } = require('../../../src/modules/shipments/shipment.model');
const { remitCODService } = require('../../../src/modules/finance/services/cod.service');
const { updateShipmentStatusFromVelocityWebhook } = require('../../../src/modules/shipments/services/shipment-webhook.service');

let shipment;
beforeEach(() => {
  jest.resetAllMocks();
  shipment = {
    _id: 'ship', awb: 'VX-1', merchantId: 'mer', distributorId: 'dist', isCOD: true, codAmount: 1000,
    merchantCost: 155, vexaroProfit: 25, distributorProfit: 30,
    status: 'OUT_FOR_DELIVERY', statusHistory: [], save: jest.fn(),
  };
  User.findOne.mockResolvedValue({ _id: 'admin' });
  shipmentRepository.findById.mockResolvedValue(shipment);
  financeRepository.findCodById.mockResolvedValue({
    _id: 'cod', shipmentId: 'ship', merchantId: 'mer', distributorId: 'dist', codAmount: 1000, status: 'PENDING',
  });
  Shipment.findOne.mockResolvedValue(shipment);
  COD.findOne.mockResolvedValue(null);
  COD.create.mockResolvedValue([{ _id: 'cod' }]);
});

const payouts = () => applyTransaction.mock.calls.map(([, userId, , amount]) => [userId, amount]);

describe.each([
  ['manual remittance', () => remitCODService('cod', {}, { userId: 'admin', role: 'SUPER_ADMIN' })],
  ['automatic payout on delivery', () =>
    updateShipmentStatusFromVelocityWebhook({ awb: 'VX-1', event: 'delivered' })],
])('%s', (_name, pay) => {
  test('pays merchant, admin and distributor, each under their own reference', async () => {
    await pay();
    expect(payouts()).toEqual([['mer', 845], ['admin', 25], ['dist', 30]]);
    const references = applyTransaction.mock.calls.map((call) => call[4].reference);
    expect(new Set(references).size).toBe(3);
  });

  test('pays no margins again when they were settled at booking', async () => {
    financeRepository.findTransaction.mockResolvedValue({ reference: 'CREDIT-VX-1-SUPER-ADMIN' });
    await pay();
    expect(payouts()).toEqual([['mer', 1000]]);
  });
});
