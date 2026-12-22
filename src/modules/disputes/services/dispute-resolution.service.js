'use strict';

const { UserRole, DisputeStatus, TransactionType } = require('../../../constants');
const { runInTransaction } = require('../../../utils/transaction');
const disputeRepository = require('../dispute.repository');
const shipmentRepository = require('../../shipments/shipment.repository');
const { applyTransaction } = require('../../finance/finance.service');
const financeRepository = require('../../finance/finance.repository');
const { createNotification } = require('../../notifications/notification.service');
const { toIdString } = require('../shared/dispute.helpers');

/**
 * Refunds exactly what this user was charged for the weight dispute, or nothing if they
 * were never charged (as with distributors on disputes raised before they were debited).
 */
const refundDisputeCharge = async (session, { shipment, userId, reference, caller }) => {
  const charge = await financeRepository.findTransaction(
    { shipmentId: shipment._id, userId, type: TransactionType.DISPUTE_CHARGE },
    session,
  );
  if (!charge) return;

  await applyTransaction(session, userId, TransactionType.REFUND, charge.amount, {
    reference,
    shipmentId: shipment._id,
    performedBy: caller.userId,
    note: `Weight dispute reversal refund for shipment ${shipment.awb}`,
  });
};

const updateDisputeService = async (id, dto, caller) => {
  const dispute = await disputeRepository.findByIdRaw(id);
  if (!dispute) throw Object.assign(new Error('Dispute not found'), { statusCode: 404 });

  if (caller.role === UserRole.MERCHANT && toIdString(dispute.raisedBy) !== caller.userId.toString()) {
    throw Object.assign(new Error('Access denied'), { statusCode: 403 });
  }

  if (dispute.status === DisputeStatus.CLOSED) {
    throw Object.assign(new Error('Dispute is already CLOSED and cannot be modified'), { statusCode: 400 });
  }

  if (caller.role === UserRole.MERCHANT) {
    if (dto.status && dto.status !== DisputeStatus.CLOSED) {
      throw Object.assign(new Error('Merchants can only close resolved disputes'), { statusCode: 403 });
    }
    if (dto.status === DisputeStatus.CLOSED && dispute.status !== DisputeStatus.RESOLVED) {
      throw Object.assign(new Error('Only resolved disputes can be closed by the merchant'), { statusCode: 400 });
    }
    if (dto.status === DisputeStatus.CLOSED) {
      dispute.status = DisputeStatus.CLOSED;
    }
  }

  if (caller.role === UserRole.SUPER_ADMIN || caller.role === UserRole.DISTRIBUTOR) {
    if (dto.status) {
      if (dispute.status === DisputeStatus.RESOLVED && dto.status !== DisputeStatus.CLOSED) {
        throw Object.assign(new Error('Resolved disputes can only be closed'), { statusCode: 400 });
      }
      dispute.status = dto.status;
    }
    if (dto.assignedTo) dispute.assignedTo = dto.assignedTo;
    if (dto.resolution) {
      dispute.resolution = dto.resolution;
      dispute.resolvedAt = new Date();
      dispute.resolvedBy = caller.userId;
      dispute.status     = DisputeStatus.RESOLVED;
    }
  }

  if (dto.comment) {
    dispute.comments.push({ author: caller.userId, text: dto.comment });
  }

  await disputeRepository.save(dispute);
  return dispute;
};

const resolveWeightDisputeService = async (id, dto, caller) => {
  if (![UserRole.SUPER_ADMIN, UserRole.DISTRIBUTOR].includes(caller.role)) {
    throw Object.assign(new Error('Access denied. Only admins or distributors can resolve disputes.'), { statusCode: 403 });
  }

  const dispute = await disputeRepository.findWeightById(id);
  if (!dispute) {
    throw Object.assign(new Error('Weight dispute not found'), { statusCode: 404 });
  }
  if (dispute.status !== 'OPEN') {
    throw Object.assign(new Error(`Weight dispute is already resolved or closed: status is ${dispute.status}`), { statusCode: 400 });
  }

  const shipment = await shipmentRepository.findById(dispute.shipmentId);
  if (!shipment) {
    throw Object.assign(new Error('Shipment associated with dispute not found'), { statusCode: 404 });
  }

  // The shipment is loaded with its merchant and distributor populated.
  const merchantId = toIdString(shipment.merchantId);
  const distributorId = toIdString(shipment.distributorId);

  if (caller.role === UserRole.DISTRIBUTOR && distributorId !== caller.userId) {
    throw Object.assign(new Error('Access denied. This shipment does not belong to your distributor account.'), { statusCode: 403 });
  }

  return runInTransaction(async (session) => {
    const isApproved = dto.status === 'RESOLVED';

    if (isApproved) {
      const ref = `REVS-${shipment.awb}`;

      await refundDisputeCharge(session, { shipment, userId: merchantId, reference: `${ref}-MERCH`, caller });
      if (distributorId) {
        await refundDisputeCharge(session, { shipment, userId: distributorId, reference: `${ref}-DIST`, caller });
      }

      dispute.status = 'RESOLVED';
    } else {
      dispute.status = 'CLOSED';
    }

    await disputeRepository.saveWeight(dispute, { session });

    try {
      const resultLabel = isApproved ? 'APPROVED (charges reversed)' : 'REJECTED (charges upheld)';
      await createNotification(merchantId, {
        title: `Weight Dispute ${isApproved ? 'Approved' : 'Closed'}`,
        message: `Your weight dispute for AWB ${shipment.awb} has been ${resultLabel}.`,
        type: 'DISPUTE',
      });
    } catch (err) {
      console.error(err);
    }

    return dispute;
  });
};

module.exports = {
  updateDisputeService,
  resolveWeightDisputeService,
};
