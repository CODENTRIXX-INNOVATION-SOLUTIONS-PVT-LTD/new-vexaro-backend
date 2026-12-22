'use strict';

const warehouseRepository = require('./warehouse.repository');
const { logAuditEvent } = require('../audit/audit.service');
const { UserRole } = require('../../constants');

/**
 * Get all active warehouses for a given merchant.
 *
 * @param {string} merchantId - Owning merchant ObjectId
 * @returns {Promise<Array>} List of active warehouses
 */
const getWarehousesService = async (merchantId) => {
  return warehouseRepository.findAllByMerchantId(merchantId);
};

/**
 * Get a single warehouse by ID, enforcing merchant ownership.
 *
 * @param {string} warehouseId - Warehouse ObjectId
 * @param {string} merchantId - Requesting merchant ObjectId
 * @returns {Promise<Object>} Warehouse document
 */
const getWarehouseByIdService = async (warehouseId, merchantId) => {
  const warehouse = await warehouseRepository.findById(warehouseId);

  if (!warehouse) {
    throw Object.assign(new Error('Warehouse not found'), { statusCode: 404 });
  }

  if (warehouse.merchantId.toString() !== merchantId.toString()) {
    throw Object.assign(new Error('Access denied. Warehouse does not belong to you.'), { statusCode: 403 });
  }

  return warehouse;
};

/**
 * Update warehouse contact details immediately without requiring approval.
 * Logs an audit event upon success.
 *
 * @param {string} warehouseId - Warehouse ObjectId
 * @param {Object} dto - Update data (contactPerson, phone, email)
 * @param {string} merchantId - Requesting merchant ObjectId
 * @returns {Promise<Object>} Updated warehouse document
 */
const updateContactService = async (warehouseId, dto, merchantId) => {
  const warehouse = await warehouseRepository.findById(warehouseId);

  if (!warehouse) {
    throw Object.assign(new Error('Warehouse not found'), { statusCode: 404 });
  }

  if (warehouse.merchantId.toString() !== merchantId.toString()) {
    throw Object.assign(new Error('Access denied. Warehouse does not belong to you.'), { statusCode: 403 });
  }

  const fields = ['contactPerson', 'phone', 'email'];
  const updatedFields = [];
  for (const field of fields) {
    if (dto[field] !== undefined) {
      warehouse[field] = dto[field];
      updatedFields.push(field);
    }
  }

  await warehouseRepository.save(warehouse);

  logAuditEvent(
    merchantId,
    'WAREHOUSE_CONTACT_UPDATED',
    { warehouseId: warehouse._id, updatedFields },
    warehouse._id,
  );

  return warehouse;
};

/**
 * Update warehouse address details immediately without requiring approval.
 * Logs an audit event upon success.
 *
 * @param {string} warehouseId - Warehouse ObjectId
 * @param {Object} dto - Update data (addressLine, city, state, pincode, country)
 * @param {string} merchantId - Requesting merchant ObjectId
 * @returns {Promise<Object>} Updated warehouse document
 */
const updateAddressService = async (warehouseId, dto, merchantId) => {
  const warehouse = await warehouseRepository.findById(warehouseId);

  if (!warehouse) {
    throw Object.assign(new Error('Warehouse not found'), { statusCode: 404 });
  }

  if (warehouse.merchantId.toString() !== merchantId.toString()) {
    throw Object.assign(new Error('Access denied. Warehouse does not belong to you.'), { statusCode: 403 });
  }

  const fieldMapping = {
    addressLine: 'address',
    city: 'city',
    state: 'state',
    pincode: 'pincode',
    country: 'country',
  };
  const updatedFields = [];
  for (const [dtoField, dbField] of Object.entries(fieldMapping)) {
    if (dto[dtoField] !== undefined) {
      warehouse[dbField] = dto[dtoField];
      updatedFields.push(dbField);
    }
  }

  await warehouseRepository.save(warehouse);

  logAuditEvent(
    merchantId,
    'WAREHOUSE_ADDRESS_UPDATED',
    { warehouseId: warehouse._id, updatedFields },
    warehouse._id,
  );

  return warehouse;
};

// ─── Super Admin: manage a merchant's warehouse addresses ─────────────────────

const assertMerchant = async (merchantId) => {
  // Lazy require avoids a circular import between user and warehouse modules.
  const userRepository = require('./user.repository');
  const merchant = await userRepository.findOne({ _id: merchantId, deletedAt: null });
  if (!merchant) {
    throw Object.assign(new Error('Merchant not found.'), { statusCode: 404 });
  }
  if (merchant.role !== UserRole.MERCHANT) {
    throw Object.assign(new Error('Target user is not a merchant.'), { statusCode: 400 });
  }
  return merchant;
};

/**
 * List all active warehouses of a merchant (Super Admin).
 */
const adminListMerchantWarehousesService = async (merchantId) => {
  await assertMerchant(merchantId);
  return warehouseRepository.findAllByMerchantId(merchantId);
};

/**
 * Update a merchant warehouse's address (Super Admin) and re-register it with
 * Velocity so future pickups use the new address. If the Velocity call fails,
 * the stale Velocity id is cleared so the next forward shipment re-registers
 * the warehouse instead of booking pickups at the old address.
 */
const adminUpdateWarehouseAddressService = async (merchantId, warehouseId, dto, caller) => {
  const merchant = await assertMerchant(merchantId);

  const warehouse = await warehouseRepository.findByIdAndMerchant(warehouseId, merchantId);
  if (!warehouse) {
    throw Object.assign(new Error('Warehouse not found for this merchant.'), { statusCode: 404 });
  }

  const previousAddress = {
    address: warehouse.address,
    city: warehouse.city,
    state: warehouse.state,
    pincode: warehouse.pincode,
    country: warehouse.country,
  };

  warehouse.address = dto.addressLine;
  warehouse.city = dto.city;
  warehouse.state = dto.state;
  warehouse.pincode = dto.pincode;
  if (dto.country) warehouse.country = dto.country;

  const addressChanged = Object.keys(previousAddress).some(
    (key) => String(previousAddress[key] ?? '') !== String(warehouse[key] ?? ''),
  );

  const velocitySync = { attempted: false, synced: false, error: null };

  if (addressChanged) {
    velocitySync.attempted = true;
    try {
      const { velocityClient } = require('../../utils/velocity');
      const merchantName =
        merchant.companyName || `${merchant.firstName || ''} ${merchant.lastName || ''}`.trim();
      warehouse.velocityWarehouseId = await velocityClient.createWarehouse(warehouse, merchantName);
      warehouse.velocitySyncedAt = new Date();
      velocitySync.synced = true;
    } catch (err) {
      warehouse.velocityWarehouseId = null;
      velocitySync.error = err.message || 'Velocity sync failed';
    }
  }

  await warehouseRepository.save(warehouse);

  logAuditEvent(
    caller.userId,
    'WAREHOUSE_ADDRESS_UPDATED_BY_ADMIN',
    { warehouseId: warehouse._id, merchantId, previousAddress, velocitySync },
    warehouse._id,
  );

  return { warehouse, velocitySync };
};

module.exports = {
  getWarehousesService,
  getWarehouseByIdService,
  updateContactService,
  updateAddressService,
  adminListMerchantWarehousesService,
  adminUpdateWarehouseAddressService,
};
