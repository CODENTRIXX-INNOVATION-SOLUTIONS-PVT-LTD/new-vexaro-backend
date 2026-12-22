'use strict';

const { Shipment } = require('../shipment.model');
const { User } = require('../../users/user.model');
const { UserRole } = require('../../../constants');
const { buildShipmentFilter } = require('../shared/shipment.helpers');
const { getPaginationParams } = require('../../../utils/pagination');
const { syncListedShipmentsFromVelocity } = require('./shipment-velocity-sync.service');

/** IDs of merchants whose company or full name contains the text. */
const findMerchantIdsByName = async (text) => {
  const regex = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const merchants = await User.find({
    role: UserRole.MERCHANT,
    $or: [
      { companyName: { $regex: regex, $options: 'i' } },
      { $expr: { $regexMatch: { input: { $concat: ['$firstName', ' ', '$lastName'] }, regex, options: 'i' } } },
    ],
  }).select('_id').lean();
  return merchants.map((merchant) => merchant._id);
};

const listShipmentsService = async (query, caller) => {
  const filter = buildShipmentFilter(caller, query);
  if (query.search && caller.role !== UserRole.MERCHANT) {
    // Only widens the search: the caller's own scope in `filter` still applies.
    filter.$or.push({ merchantId: { $in: await findMerchantIdsByName(query.search) } });
  }

  const direction = query.sortOrder === 'asc' ? 1 : -1;
  // _id breaks ties, so an order never repeats or goes missing between pages.
  const sort = { [query.sortBy || 'createdAt']: direction, _id: direction };
  const { limit, skip } = getPaginationParams(query, 20);

  const [shipments, total] = await Promise.all([
    Shipment.find(filter)
      .populate('merchantId',    'firstName lastName email companyName')
      .populate('distributorId', 'firstName lastName email companyName')
      .populate('warehouseId',   'firstName lastName email companyName')
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    Shipment.countDocuments(filter),
  ]);

  await syncListedShipmentsFromVelocity(shipments);

  return {
    items: shipments,
    total,
  };
};

module.exports = {
  listShipmentsService,
};
