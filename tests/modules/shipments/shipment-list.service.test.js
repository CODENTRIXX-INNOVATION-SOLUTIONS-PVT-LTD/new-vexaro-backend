'use strict';

jest.mock('../../../src/modules/shipments/shipment.model', () => ({
  Shipment: { find: jest.fn(), countDocuments: jest.fn() },
}));
jest.mock('../../../src/modules/users/user.model', () => ({ User: { find: jest.fn() } }));
jest.mock('../../../src/modules/shipments/services/shipment-velocity-sync.service', () => ({
  syncListedShipmentsFromVelocity: jest.fn(),
}));

const { Shipment } = require('../../../src/modules/shipments/shipment.model');
const { User } = require('../../../src/modules/users/user.model');
const { listShipmentsService } = require('../../../src/modules/shipments/services/shipment-list.service');
const { listShipmentsQuerySchema } = require('../../../src/dto/shipments/shipment.dto');

const ADMIN = { role: 'SUPER_ADMIN', userId: '507f1f77bcf86cd799439011' };
const DISTRIBUTOR = { role: 'DISTRIBUTOR', userId: '507f1f77bcf86cd799439012' };
const MERCHANT = { role: 'MERCHANT', userId: '507f1f77bcf86cd799439013' };

let chain;
const list = (query, caller = ADMIN) => listShipmentsService(listShipmentsQuerySchema.parse(query), caller);

beforeEach(() => {
  jest.clearAllMocks();
  chain = { lean: async () => [] };
  ['populate', 'sort', 'skip', 'limit'].forEach((method) => { chain[method] = jest.fn(() => chain); });
  Shipment.find.mockReturnValue(chain);
  Shipment.countDocuments.mockResolvedValue(3);
  User.find.mockReturnValue({ select: () => ({ lean: async () => [{ _id: 'm1' }] }) });
});

test('counts with the same filter it lists with, so the page count is right', async () => {
  const { total } = await list({ status: 'DELIVERED' });
  expect(total).toBe(3);
  expect(Shipment.find).toHaveBeenCalledWith({ deletedAt: null, status: 'DELIVERED' });
  expect(Shipment.countDocuments).toHaveBeenCalledWith({ deletedAt: null, status: 'DELIVERED' });
});

test('accepts several statuses at once and rejects unknown ones', async () => {
  await list({ status: 'PICKED_UP,OUT_FOR_DELIVERY' });
  expect(Shipment.find.mock.calls[0][0].status).toEqual({ $in: ['PICKED_UP', 'OUT_FOR_DELIVERY'] });
  expect(listShipmentsQuerySchema.safeParse({ status: 'PICKED_UP,LOST' }).success).toBe(false);
});

test('sorts newest first by default, and by the requested column', async () => {
  await list({});
  expect(chain.sort).toHaveBeenLastCalledWith({ createdAt: -1, _id: -1 });
  await list({ sortBy: 'weight', sortOrder: 'asc', page: '3', limit: '10' });
  expect(chain.sort).toHaveBeenLastCalledWith({ weight: 1, _id: 1 });
  expect(chain.skip).toHaveBeenLastCalledWith(20);
  expect(listShipmentsQuerySchema.safeParse({ sortBy: 'vexaroProfit' }).success).toBe(false);
});

test('search also matches merchant names, within what the caller may see', async () => {
  await list({ search: 'alpha' }, DISTRIBUTOR);
  const [filter] = Shipment.find.mock.calls[0];
  expect(String(filter.distributorId)).toBe(DISTRIBUTOR.userId);
  expect(filter.$or).toContainEqual({ merchantId: { $in: ['m1'] } });

  await list({ search: 'alpha' }, MERCHANT);
  expect(User.find).toHaveBeenCalledTimes(1);
});
