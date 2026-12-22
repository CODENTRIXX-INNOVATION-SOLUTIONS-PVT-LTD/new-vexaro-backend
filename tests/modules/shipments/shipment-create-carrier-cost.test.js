'use strict';

/** The courier cost of a booking must come from Velocity, never from the request. */

jest.mock('../../../src/modules/users/address-book.repository');
jest.mock('../../../src/modules/users/address-book.service', () => ({ markAddressUsedService: jest.fn() }));
jest.mock('../../../src/modules/users/user.repository');
jest.mock('../../../src/modules/users/warehouse.model', () => ({ Warehouse: { findOne: jest.fn() } }));
jest.mock('../../../src/modules/users/user.model', () => ({ User: { findOne: jest.fn() } }));
jest.mock('../../../src/modules/rates/rate-card.model', () => ({ RateCard: { findOne: jest.fn() } }));
jest.mock('../../../src/modules/rates/margin-config.model', () => ({ MarginConfig: { findOne: jest.fn() } }));
jest.mock('../../../src/modules/shipments/shipment.model', () => ({
  Shipment: {
    generateAWB: jest.fn(() => 'VX-TEST-001'),
    findOne: jest.fn(() => ({ lean: async () => null })),
    create: jest.fn(),
    findByIdAndUpdate: jest.fn(),
  },
}));
jest.mock('../../../src/utils/transaction', () => ({ runInTransaction: jest.fn(async (fn) => fn({})) }));
jest.mock('../../../src/modules/finance/finance.service', () => ({ applyTransaction: jest.fn() }));
jest.mock('../../../src/modules/notifications/notification.service', () => ({ createNotification: jest.fn(async () => ({})) }));
jest.mock('../../../src/modules/audit/audit.service', () => ({ logAuditEvent: jest.fn() }));
jest.mock('../../../src/utils/cache', () => ({ del: jest.fn(), KEYS: { shipmentStats: jest.fn(() => 'key') } }));
jest.mock('../../../src/utils/velocity', () => ({
  velocityClient: { getRates: jest.fn(), checkServiceability: jest.fn(), createForwardOrder: jest.fn() },
}));

const userRepository = require('../../../src/modules/users/user.repository');
const { User } = require('../../../src/modules/users/user.model');
const { Warehouse } = require('../../../src/modules/users/warehouse.model');
const { RateCard } = require('../../../src/modules/rates/rate-card.model');
const { MarginConfig } = require('../../../src/modules/rates/margin-config.model');
const { Shipment } = require('../../../src/modules/shipments/shipment.model');
const { applyTransaction } = require('../../../src/modules/finance/finance.service');
const { velocityClient } = require('../../../src/utils/velocity');
const { createShipmentService } = require('../../../src/modules/shipments/services/shipment-create.service');
const { createShipmentSchema } = require('../../../src/dto/shipments/shipment.dto');

const MERCHANT_ID = '507f1f77bcf86cd799439011';
const DISTRIBUTOR_ID = '507f1f77bcf86cd799439012';
const caller = { userId: MERCHANT_ID, role: 'MERCHANT' };
const address = { name: 'Customer', phone: '9111111111', addressLine: '1 Lane', city: 'Pune', state: 'Maharashtra', pincode: '411001' };
const booking = (extra = {}) => ({
  destination: address, weight: 0.5, length: 10, breadth: 12, height: 14, declaredValue: 500, carrierId: 'CAR-1', ...extra,
});
const merchant = (extra = {}) => ({ _id: MERCHANT_ID, role: 'MERCHANT', firstName: 'A', lastName: 'B', invitedBy: null, ...extra });

beforeEach(() => {
  jest.clearAllMocks();
  userRepository.findOne.mockResolvedValue(merchant());
  User.findOne.mockResolvedValue({ _id: 'super-admin' });
  Warehouse.findOne.mockResolvedValue({ _id: 'wh', city: 'Delhi', state: 'Delhi', pincode: '110001', velocityWarehouseId: 'VWH' });
  RateCard.findOne.mockResolvedValue({ _id: 'rc', superAdminMarkupPercent: 25 });
  MarginConfig.findOne.mockResolvedValue(null);
  const shipment = { _id: 'ship', awb: 'VX-TEST-001', toObject: () => ({}) };
  Shipment.create.mockResolvedValue([shipment]);
  Shipment.findByIdAndUpdate.mockResolvedValue(shipment);
  velocityClient.createForwardOrder.mockResolvedValue({ awb: 'C-1', carrierName: 'Delhivery' });
  velocityClient.getRates.mockResolvedValue({
    serviceable_couriers: [
      { carrier_id: 'CAR-1', carrier_name: 'Delhivery', charges: { total_forward_charges: 100 } },
      { carrier_id: 'CAR-2', carrier_name: 'Bluedart', charges: { total_forward_charges: 200 } },
    ],
  });
});

const booked = () => Shipment.create.mock.calls[0][0][0];

test('ignores a courier cost sent by the client', async () => {
  await createShipmentService(booking({ carrierCost: 1 }), caller);
  expect(booked()).toMatchObject({ carrierCost: 100, merchantCost: 125, vexaroProfit: 25, distributorProfit: 0 });
  expect(applyTransaction).toHaveBeenCalledWith({}, MERCHANT_ID, 'CHARGE', 125, expect.anything());
});

test('the request schema drops carrierCost', () => {
  const item = { productName: 'P', quantity: 1, sellingPrice: 500 };
  const parsed = createShipmentSchema.parse(booking({ ...item, carrierCost: 1, expectedCost: 125 }));
  expect(parsed).not.toHaveProperty('carrierCost');
  expect(parsed.expectedCost).toBe(125);
});

test('prices the chosen courier even when no cost is sent', async () => {
  await createShipmentService(booking({ carrierId: 'CAR-2' }), caller);
  expect(booked()).toMatchObject({ carrierCost: 200, merchantCost: 250 });
});

test('quotes from the warehouse pincode, not an origin supplied in the request', async () => {
  await createShipmentService(booking({ origin: { ...address, pincode: '411002' }, isCOD: true, codAmount: 400 }), caller);
  expect(velocityClient.getRates).toHaveBeenCalledWith({
    journeyType: 'forward', originPincode: '110001', destinationPincode: '411001',
    deadWeight: 500, length: 10, width: 12, height: 14, paymentMethod: 'cod', shipmentValue: 400,
  });
});

test('applies the distributor margin on top of the live rate', async () => {
  userRepository.findOne.mockResolvedValue(merchant({ invitedBy: DISTRIBUTOR_ID }));
  MarginConfig.findOne.mockResolvedValue({ marginPercent: 10, flatMargin: 5 });
  await createShipmentService(booking(), caller);
  expect(booked()).toMatchObject({
    carrierCost: 100, distributorCost: 125, merchantCost: 142.5, vexaroProfit: 25, distributorProfit: 17.5,
  });
});

test('falls back to the courier name from Velocity when rates carry no ID', async () => {
  velocityClient.getRates.mockResolvedValue({ carriers: [{ courier_name: 'delhivery', total_amount: 90 }] });
  velocityClient.checkServiceability.mockResolvedValue({ carriers: [{ carrier_id: 'CAR-1', carrier_name: 'Delhivery' }] });
  await createShipmentService(booking(), caller);
  expect(booked().carrierCost).toBe(90);
});

describe('refuses the booking without charging anyone', () => {
  afterEach(() => {
    expect(applyTransaction).not.toHaveBeenCalled();
    expect(Shipment.create).not.toHaveBeenCalled();
    expect(velocityClient.createForwardOrder).not.toHaveBeenCalled();
  });

  test('when the courier has no live rate', async () => {
    velocityClient.checkServiceability.mockResolvedValue({ carriers: [] });
    await expect(createShipmentService(booking({ carrierId: 'NOPE' }), caller)).rejects.toMatchObject({ statusCode: 422 });
  });

  test('when Velocity rates are unavailable', async () => {
    velocityClient.getRates.mockRejectedValue(Object.assign(new Error('down'), { statusCode: 502 }));
    await expect(createShipmentService(booking(), caller)).rejects.toMatchObject({ statusCode: 502 });
  });

  test('when the price is now higher than the user was shown', async () => {
    await expect(createShipmentService(booking({ expectedCost: 110 }), caller)).rejects.toMatchObject({ statusCode: 409 });
  });
});

test('books when the price matches or has dropped', async () => {
  await createShipmentService(booking({ expectedCost: 125 }), caller);
  await createShipmentService(booking({ expectedCost: 140 }), caller);
  expect(Shipment.create).toHaveBeenCalledTimes(2);
  expect(booked().merchantCost).toBe(125);
});

test('still uses the rate card when no courier is chosen', async () => {
  RateCard.findOne.mockResolvedValue({
    superAdminMarkupPercent: 25, fuelSurcharge: 0, codCharge: 0, codPercent: 0,
    weightSlabs: [{ minWeight: 0, maxWeight: 5, baseRate: 40, ratePerKg: 0 }],
  });
  await createShipmentService(booking({ carrierId: undefined }), caller);
  expect(velocityClient.getRates).not.toHaveBeenCalled();
  expect(booked()).toMatchObject({ carrierCost: 40, merchantCost: 50 });
});
