'use strict';

jest.mock('../../../src/utils/transaction', () => ({ runInTransaction: (fn) => fn(undefined) }));
jest.mock('../../../src/modules/disputes/dispute.repository');
jest.mock('../../../src/modules/shipments/shipment.repository');
jest.mock('../../../src/modules/finance/finance.repository');
jest.mock('../../../src/modules/finance/finance.service', () => ({ applyTransaction: jest.fn() }));
jest.mock('../../../src/modules/audit/audit.service', () => ({ logAuditEvent: jest.fn() }));
jest.mock('../../../src/modules/notifications/notification.service', () => ({ createNotification: jest.fn() }));

const disputeRepository = require('../../../src/modules/disputes/dispute.repository');
const shipmentRepository = require('../../../src/modules/shipments/shipment.repository');
const financeRepository = require('../../../src/modules/finance/finance.repository');
const { applyTransaction } = require('../../../src/modules/finance/finance.service');
const { raiseWeightDisputeService } = require('../../../src/modules/disputes/services/weight-dispute.service');
const { resolveWeightDisputeService } = require('../../../src/modules/disputes/services/dispute-resolution.service');

const admin = { userId: 'admin', role: 'SUPER_ADMIN' };
// The repository returns shipments with these references populated, not as plain IDs.
const shipment = { _id: 'ship', awb: 'VX-1', weight: 1, merchantId: { _id: 'mer' }, distributorId: { _id: 'dist' } };
const dto = { shipmentId: 'ship', actualWeight: 3, extraCharge: 50 };
const movements = () => applyTransaction.mock.calls.map(([, userId, type, amount]) => [userId, type, amount]);

beforeEach(() => {
  jest.resetAllMocks();
  shipmentRepository.findOne.mockResolvedValue(shipment);
  shipmentRepository.findById.mockResolvedValue(shipment);
  disputeRepository.findWeightByShipment.mockResolvedValue(null);
  disputeRepository.createWeightInSession.mockResolvedValue([{ _id: 'wd' }]);
  disputeRepository.findWeightById.mockResolvedValue({ status: 'OPEN', shipmentId: 'ship', extraCharge: 50 });
});

describe('raising a weight dispute', () => {
  test('charges merchant and distributor under different references', async () => {
    await raiseWeightDisputeService(dto, admin);
    expect(movements()).toEqual([['mer', 'DISPUTE_CHARGE', 50], ['dist', 'DISPUTE_CHARGE', 50]]);
    const references = applyTransaction.mock.calls.map((call) => call[4].reference);
    expect(new Set(references).size).toBe(2);
  });

  test('charges only the merchant when there is no distributor', async () => {
    shipmentRepository.findOne.mockResolvedValue({ ...shipment, distributorId: null });
    await raiseWeightDisputeService(dto, admin);
    expect(movements()).toEqual([['mer', 'DISPUTE_CHARGE', 50]]);
  });

  test('a second dispute on the shipment is refused without charging anyone', async () => {
    disputeRepository.findWeightByShipment.mockResolvedValue({ _id: 'wd' });
    await expect(raiseWeightDisputeService(dto, admin)).rejects.toMatchObject({ statusCode: 409 });
    expect(applyTransaction).not.toHaveBeenCalled();
  });
});

describe('resolving a weight dispute', () => {
  const chargedUsers = (...users) => financeRepository.findTransaction.mockImplementation(
    async ({ userId }) => (users.includes(userId) ? { amount: 50 } : null));

  test('refunds both when both were charged', async () => {
    chargedUsers('mer', 'dist');
    await resolveWeightDisputeService('wd', { status: 'RESOLVED' }, admin);
    expect(movements()).toEqual([['mer', 'REFUND', 50], ['dist', 'REFUND', 50]]);
  });

  test('does not refund a distributor who was never charged', async () => {
    chargedUsers('mer');
    await resolveWeightDisputeService('wd', { status: 'RESOLVED' }, admin);
    expect(movements()).toEqual([['mer', 'REFUND', 50]]);
  });

  test('a rejected dispute refunds nobody', async () => {
    chargedUsers('mer', 'dist');
    await resolveWeightDisputeService('wd', { status: 'CLOSED' }, admin);
    expect(movements()).toEqual([]);
  });

  test('only the shipment\'s own distributor can resolve it', async () => {
    chargedUsers('mer', 'dist');
    await expect(resolveWeightDisputeService('wd', { status: 'RESOLVED' }, { userId: 'other', role: 'DISTRIBUTOR' }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(resolveWeightDisputeService('wd', { status: 'RESOLVED' }, { userId: 'dist', role: 'DISTRIBUTOR' }))
      .resolves.toMatchObject({ status: 'RESOLVED' });
  });
});
