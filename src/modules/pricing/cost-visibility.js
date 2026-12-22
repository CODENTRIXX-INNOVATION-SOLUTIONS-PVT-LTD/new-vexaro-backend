'use strict';

const { UserRole } = require('../../constants');
const { DEFAULT_SUPER_ADMIN_MARKUP } = require('./pricing.constants');

/**
 * Who may see which price.
 *
 *   Super Admin → everything
 *   Distributor → what they pay (distributorCost), what the merchant pays, their own profit
 *   Others      → only what the merchant pays
 *
 * Courier cost and Vexaro profit must never reach anyone but the Super Admin, directly or
 * through a value they can be worked out from (raw courier charges, base rates, markup %).
 */
const HIDDEN_FROM_DISTRIBUTOR = ['carrierCost', 'vexaroProfit'];
const HIDDEN_FROM_OTHERS = [...HIDDEN_FROM_DISTRIBUTOR, 'distributorCost', 'distributorProfit'];

const isSuperAdmin = (caller) => caller?.role === UserRole.SUPER_ADMIN;
const hiddenFieldsFor = (caller) =>
  caller?.role === UserRole.DISTRIBUTOR ? HIDDEN_FROM_DISTRIBUTOR : HIDDEN_FROM_OTHERS;
const toPlain = (doc) => (typeof doc?.toJSON === 'function' ? doc.toJSON() : { ...doc });
const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;

/** Removes cost fields the caller may not see from a shipment or a totals object. */
const hideCosts = (record, caller) => {
  if (!record || isSuperAdmin(caller)) return record;
  const visible = toPlain(record);
  hiddenFieldsFor(caller).forEach((field) => delete visible[field]);
  return visible;
};

// Velocity's own charge fields vary by carrier, so allowed fields are listed instead of removed ones.
const PUBLIC_CARRIER_FIELDS = [
  'carrier_id', 'carrierId', 'carrier_name', 'carrierName', 'courier_name', 'name', 'mode', 'service_type',
  'expected_delivery', 'etd', 'estimated_delivery', 'estimatedDelivery',
  'merchantCost', 'distributorCost', 'distributorProfit',
];

const toVisibleRates = (result, caller) => {
  if (!result || isSuperAdmin(caller)) return result;
  const carriers = (result.serviceable_couriers || result.carriers || []).map((carrier) =>
    hideCosts(
      Object.fromEntries(PUBLIC_CARRIER_FIELDS.filter((key) => key in carrier).map((key) => [key, carrier[key]])),
      caller,
    ));
  return { ...(result.zone !== undefined && { zone: result.zone }), carriers, serviceable_couriers: carriers };
};

/** A rate card as the caller is charged for it: Vexaro's markup is built into the rates and not shown. */
const toVisibleRateCard = (card, caller) => {
  if (!card || isSuperAdmin(caller)) return card;
  const { superAdminMarkupPercent, applicableTo, ...visible } = toPlain(card);
  const factor = 1 + (superAdminMarkupPercent ?? DEFAULT_SUPER_ADMIN_MARKUP) / 100;
  return {
    ...visible,
    weightSlabs: (visible.weightSlabs || []).map((slab) => ({
      ...slab,
      baseRate: roundMoney(slab.baseRate * factor),
      ratePerKg: roundMoney(slab.ratePerKg * factor),
    })),
    codCharge: roundMoney(visible.codCharge * factor),
    codPercent: roundMoney(visible.codPercent * factor),
  };
};

module.exports = { hideCosts, toVisibleRates, toVisibleRateCard };
