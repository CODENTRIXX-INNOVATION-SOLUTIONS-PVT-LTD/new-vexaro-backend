'use strict';

const axios = require('axios');
const logger = require('../logger');
const { toCourierError } = require('./courier-error');

const normalizeTrackingResponse = (body, awbs) => {
  const candidate = body?.result || body?.payload || body?.data || body;
  if (!candidate) return {};

  if (Array.isArray(candidate)) {
    return candidate.reduce((acc, entry, index) => {
      const key = entry?.awb || entry?.awb_code || entry?.tracking_number || awbs[index];
      if (key) acc[String(key)] = entry;
      return acc;
    }, {});
  }

  if (typeof candidate === 'object') {
    if (candidate.awb || candidate.awb_code || candidate.tracking_number) {
      const key = candidate.awb || candidate.awb_code || candidate.tracking_number;
      return { [String(key)]: candidate };
    }
    return candidate;
  }

  return {};
};

class VelocityTrackingClient {
  constructor(baseClient) {
    this.baseClient = baseClient;
  }

  /**
   * Fetch tracking details for one or more carrier AWBs.
   * @param {string[]} awbs  Array of carrier AWB codes
   * @returns {Object}  Map of { [awb]: trackingData }
   */
  async getTrackingDetails(awbs) {
    if (!awbs || awbs.length === 0) return {};

    let response;
    try {
      const headers = await this.baseClient.getHeaders();
      response = await axios.post(
        `${this.baseClient.baseUrl}custom/api/v1/order-tracking`,
        { awbs },
        { headers },
      );
    } catch (httpErr) {
      if (httpErr.statusCode) throw httpErr;
      const detail = httpErr.response?.data
        ? JSON.stringify(httpErr.response.data)
        : httpErr.message;
      logger.error('velocity_tracking_http_failed', { awbs, error: detail });
      throw toCourierError(httpErr, 'Could not load tracking details');
    }

    // Normalise: always return a plain object keyed by carrier AWB.
    if (
      response.data?.status === 'SUCCESS'
      || response.data?.status === 1
      || response.data?.result
      || response.data?.payload
      || response.data?.data
    ) {
      return normalizeTrackingResponse(response.data, awbs);
    }

    // Non-success is a soft failure for tracking — log a warning and return empty
    // rather than throwing so the shipment detail page still loads without tracking data.
    logger.warn('velocity_tracking_non_success', {
      awbs,
      status:  response.data?.status,
      message: response.data?.message,
    });
    return {};
  }
}

module.exports = VelocityTrackingClient;
