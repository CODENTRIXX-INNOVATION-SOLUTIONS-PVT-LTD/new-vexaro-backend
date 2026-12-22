'use strict';

const { velocityClient } = require('../../../utils/velocity');

const httpError = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const carrierIdOf = (carrier) => String(carrier?.carrier_id || carrier?.carrierId || '');
const carrierNameOf = (carrier) =>
  String(carrier?.carrier_name || carrier?.courier_name || carrier?.carrierName || carrier?.name || '').trim().toLowerCase();

/** The amount Velocity charges for a carrier, across the response shapes it uses. */
const getCarrierTotal = (carrier) =>
  Number(
    carrier.charges?.total_forward_charges ??
    carrier.charges?.total_return_charges ??
    carrier.total_amount ??
    carrier.rate ??
    carrier.total ??
    0
  );

/**
 * Looks up what Velocity charges for the chosen carrier on this exact shipment.
 *
 * This is the only source of carrier cost for a live-priced booking: a cost sent by
 * the client must never be used, because it sets what the merchant is charged.
 * Dimension/weight defaults match those sent when the order is booked.
 */
const getLiveCarrierCost = async ({
  carrierId, originPincode, destinationPincode, weight, length, breadth, height, isCOD, codAmount,
}) => {
  const result = await velocityClient.getRates({
    journeyType: 'forward',
    originPincode,
    destinationPincode,
    deadWeight: Math.max(1, Math.round(weight * 1000)), // grams
    length: length || 10,
    width: breadth || 10,
    height: height || 10,
    paymentMethod: isCOD ? 'cod' : 'prepaid',
    shipmentValue: isCOD ? codAmount : undefined,
  });
  const rates = result?.serviceable_couriers || result?.carriers || [];

  let match = rates.find((rate) => carrierIdOf(rate) === String(carrierId));
  if (!match) {
    // Rate entries do not always carry an ID; resolve the name from Velocity, never from the client.
    const { carriers = [] } = await velocityClient.checkServiceability(originPincode, destinationPincode, isCOD, true);
    const name = carrierNameOf(carriers.find((carrier) => carrierIdOf(carrier) === String(carrierId)));
    match = name ? rates.find((rate) => carrierNameOf(rate) === name) : undefined;
  }

  const cost = match ? getCarrierTotal(match) : 0;
  if (!Number.isFinite(cost) || cost <= 0) {
    throw httpError('The selected courier has no live rate for this shipment. Please choose another courier.', 422);
  }
  return cost;
};

module.exports = { getCarrierTotal, getLiveCarrierCost };
