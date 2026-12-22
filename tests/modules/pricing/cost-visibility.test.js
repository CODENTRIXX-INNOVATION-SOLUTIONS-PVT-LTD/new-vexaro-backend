'use strict';

const { hideCosts, toVisibleRates, toVisibleRateCard } = require('../../../src/modules/pricing/cost-visibility');

const admin = { role: 'SUPER_ADMIN' };
const distributor = { role: 'DISTRIBUTOR' };
const merchant = { role: 'MERCHANT' };
const costs = { carrierCost: 100, distributorCost: 125, merchantCost: 150, vexaroProfit: 25, distributorProfit: 25 };

describe('hideCosts', () => {
  test.each([
    ['super admin', admin, costs],
    ['distributor', distributor, { distributorCost: 125, merchantCost: 150, distributorProfit: 25 }],
    ['merchant', merchant, { merchantCost: 150 }],
    ['warehouse', { role: 'WAREHOUSE' }, { merchantCost: 150 }],
    ['unknown caller', undefined, { merchantCost: 150 }],
  ])('%s', (_name, caller, expected) => {
    expect(hideCosts({ awb: 'A', ...costs }, caller)).toEqual({ awb: 'A', ...expected });
  });

  test('works on Mongoose documents and leaves the original untouched', () => {
    const { Shipment } = require('../../../src/modules/shipments/shipment.model');
    const doc = new Shipment({ awb: 'VX-1', ...costs });
    const visible = hideCosts(doc, merchant);
    expect(visible).toMatchObject({ awb: 'VX-1', merchantCost: 150 });
    expect(visible).not.toHaveProperty('carrierCost');
    expect(doc.carrierCost).toBe(100);
  });
});

describe('toVisibleRates', () => {
  const carrier = {
    carrier_id: 'C1', carrier_name: 'Delhivery', etd: '2 days', ...costs,
    charges: { total_forward_charges: 100 }, total_amount: 100, rate: 100, some_new_fee_field: 100,
  };
  const result = { zone: 'B', raw_total: 100, carriers: [carrier], serviceable_couriers: [carrier] };

  test('merchant sees only the final price, with no raw courier charge anywhere', () => {
    const visible = toVisibleRates(result, merchant);
    expect(visible.carriers).toEqual([{ carrier_id: 'C1', carrier_name: 'Delhivery', etd: '2 days', merchantCost: 150 }]);
    expect(JSON.stringify(visible)).not.toMatch(/\b(100|125|25)\b/);
  });

  test('distributor also sees their own cost and profit', () => {
    const [visible] = toVisibleRates(result, distributor).carriers;
    expect(visible).toMatchObject({ distributorCost: 125, distributorProfit: 25, merchantCost: 150 });
    expect(JSON.stringify(visible)).not.toMatch(/\b100\b/);
  });

  test('super admin sees everything', () => {
    expect(toVisibleRates(result, admin)).toBe(result);
  });
});

describe('toVisibleRateCard', () => {
  const card = {
    _id: 'r', name: 'Standard', fuelSurcharge: 10, codCharge: 20, codPercent: 2, superAdminMarkupPercent: 25,
    applicableTo: [], weightSlabs: [{ upToKg: 1, baseRate: 40, ratePerKg: 10 }],
  };

  test('builds the markup into the rates and does not reveal it', () => {
    const visible = toVisibleRateCard(card, distributor);
    expect(visible).toEqual({
      _id: 'r', name: 'Standard', fuelSurcharge: 10, codCharge: 25, codPercent: 2.5,
      weightSlabs: [{ upToKg: 1, baseRate: 50, ratePerKg: 12.5 }],
    });
    expect(card.weightSlabs[0].baseRate).toBe(40);
  });

  test('super admin gets the stored card, so editing it is unaffected', () => {
    expect(toVisibleRateCard(card, admin)).toBe(card);
  });
});
