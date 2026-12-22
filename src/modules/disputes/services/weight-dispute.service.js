'use strict';

const { UserRole, TransactionType } = require('../../../constants');
const { getPaginationParams } = require('../../../utils/pagination');
const { runInTransaction } = require('../../../utils/transaction');
const disputeRepository = require('../dispute.repository');
const shipmentRepository = require('../../shipments/shipment.repository');
const financeRepository = require('../../finance/finance.repository');
const { createNotification } = require('../../notifications/notification.service');
const { buildWeightDisputeFilter, toIdString } = require('../shared/dispute.helpers');
const { WEIGHT_DISPUTE_EXPIRY_DAYS } = require('../shared/dispute.constants');

const raiseWeightDisputeService = async (dto, caller) => {
  if (caller.role !== UserRole.SUPER_ADMIN) {
    throw Object.assign(new Error('Access denied. Only Super Admin can raise weight disputes.'), { statusCode: 403 });
  }

  const { shipmentId, actualWeight, extraCharge, proofImages } = dto;
  const shipment = await shipmentRepository.findOne({ _id: shipmentId, deletedAt: null });
  if (!shipment) {
    throw Object.assign(new Error('Shipment not found'), { statusCode: 404 });
  }

  // Checked before any wallet is touched: only one weight dispute is allowed per shipment.
  if (await disputeRepository.findWeightByShipment(shipmentId)) {
    throw Object.assign(new Error('A weight dispute already exists for this shipment.'), { statusCode: 409 });
  }

  // The shipment is loaded with its merchant and distributor populated.
  const merchantId = toIdString(shipment.merchantId);
  const distributorId = toIdString(shipment.distributorId);

  return runInTransaction(async (session) => {
    const ref = `DISP-${shipment.awb}`;

    const { applyTransaction } = require('../../finance/finance.service');
    const { logAuditEvent } = require('../../audit/audit.service');

    // Deduct extraCharge from merchant using applyTransaction
    await applyTransaction(session, merchantId, TransactionType.DISPUTE_CHARGE, extraCharge, {
      reference: ref,
      shipmentId: shipment._id,
      performedBy: caller.userId,
      note: `Weight dispute charge for shipment ${shipment.awb}`,
    });

    // Deduct extraCharge from distributor. The reference must differ from the merchant's:
    // applyTransaction treats a repeated reference as already processed and skips it.
    if (distributorId) {
      await applyTransaction(session, distributorId, TransactionType.DISPUTE_CHARGE, extraCharge, {
        reference: `${ref}-DIST`,
        shipmentId: shipment._id,
        performedBy: caller.userId,
        note: `Weight dispute charge for shipment ${shipment.awb}`,
      });
    }

    logAuditEvent(caller.userId, 'WEIGHT_DISPUTE_RAISED', { awb: shipment.awb, actualWeight, extraCharge }, shipment._id);

    // Create Weight Dispute record
    const declaredWeight = shipment.declaredWeight || shipment.weight || 0;
    const disputeExpiresAt = new Date(Date.now() + WEIGHT_DISPUTE_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

    const weightDispute = await disputeRepository.createWeightInSession({
      shipmentId,
      declaredWeight,
      actualWeight,
      extraCharge,
      proofImages: proofImages || [],
      status: 'OPEN',
      disputeRaisedAt: new Date(),
      disputeExpiresAt,
    }, session);

    try {
      await createNotification(merchantId, {
        title: 'Weight Dispute Raised',
        message: `Weight dispute raised on AWB ${shipment.awb}. Declared: ${declaredWeight}kg | Actual: ${actualWeight}kg. ₹${extraCharge.toFixed(2)} debited. Dispute this within 3 days.`,
        type: 'DISPUTE',
      });
    } catch (notifErr) {
      console.error(notifErr);
    }

    return weightDispute[0];
  });
};

const listWeightDisputesService = async (query, caller) => {
  await disputeRepository.closeExpiredWeightDisputes();
  const filter = await buildWeightDisputeFilter(caller, query);
  const { limit, skip } = getPaginationParams(query, 20);

  const [disputes, total] = await disputeRepository.findWeightPaginated(filter, { skip, limit });
  return { items: disputes, total };
};

const submitDisputeProofService = async (id, dto, caller) => {
  const dispute = await disputeRepository.findWeightById(id);
  if (!dispute) {
    throw Object.assign(new Error('Weight dispute not found'), { statusCode: 404 });
  }
  if (dispute.status !== 'OPEN') {
    throw Object.assign(new Error('Dispute is no longer open for editing'), { statusCode: 400 });
  }

  const shipment = await shipmentRepository.findById(dispute.shipmentId);
  if (!shipment || toIdString(shipment.merchantId) !== caller.userId) {
    throw Object.assign(new Error('Access denied. You can only submit proof for your own shipments.'), { statusCode: 403 });
  }

  dispute.proofImages = dto.proofImages || [];
  await disputeRepository.saveWeight(dispute);

  return dispute;
};

module.exports = {
  raiseWeightDisputeService,
  listWeightDisputesService,
  submitDisputeProofService,
};
