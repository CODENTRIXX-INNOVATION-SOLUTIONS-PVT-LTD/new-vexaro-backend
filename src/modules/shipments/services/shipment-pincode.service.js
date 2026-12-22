'use strict';

const axios = require('axios');
const { normalizeLocation, toCityName, toStateName } = require('../shared/india-post-names');

const PINCODE_API_BASE_URL = 'https://api.postalpincode.in/pincode';

const uniqueValues = (values) => [...new Set(values.filter(Boolean))];

const mostCommon = (values) => {
  const count = (value) => values.filter((other) => other === value).length;
  return values.reduce((best, value) => (count(value) > count(best) ? value : best), values[0]);
};

/** Post offices for a pincode; empty when India Post does not know it. */
const fetchPostOffices = async (pincode) => {
  let response;

  try {
    response = await axios.get(`${PINCODE_API_BASE_URL}/${encodeURIComponent(pincode)}`, {
      timeout: 7000,
      headers: { Accept: 'application/json' },
    });
  } catch (err) {
    throw Object.assign(new Error('Could not verify pincode right now. Please try again.'), {
      statusCode: 502,
      cause: err,
    });
  }

  const result = Array.isArray(response.data) ? response.data[0] : response.data;
  return result?.Status === 'Success' && Array.isArray(result.PostOffice) ? result.PostOffice : [];
};

/**
 * State and city for a pincode, so the merchant does not have to pick them.
 * A few pincodes cross a state border; each state is then a separate location,
 * starting with the one that has the most post offices.
 */
const lookupPincodeService = async (pincode) => {
  const officesByState = new Map();
  for (const office of await fetchPostOffices(pincode)) {
    const state = toStateName(office.State, office.District);
    officesByState.set(state, [...(officesByState.get(state) || []), office]);
  }

  const locations = [...officesByState]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([state, offices]) => {
      const city = mostCommon(offices.map((office) => toCityName(office.District)));
      const names = offices.flatMap((office) => [office.District, office.Block, office.Name]);
      return {
        state,
        city,
        // India Post writes "NA" or "Nil" when an office has no block.
        cities: uniqueValues([city, ...names.map(toCityName)]).filter((name) => !/^(na|nil)$/i.test(name)),
      };
    });

  return { pincode, found: locations.length > 0, locations };
};

const validatePincodeLocationService = async ({ pincode, state, city }) => {
  const postOffices = await fetchPostOffices(pincode);

  if (!postOffices.length) {
    return {
      isValid: false,
      pincode,
      stateMatches: false,
      cityMatches: false,
      message: 'This pincode was not found in India Post records.',
      matchedLocation: null,
    };
  }

  const sameName = (a, b) => normalizeLocation(a) === normalizeLocation(b);
  const stateMatches = postOffices.some((office) =>
    sameName(toStateName(state), toStateName(office.State, office.District)));
  const cityMatches = postOffices.some((office) =>
    [office.District, office.Name, office.Block, office.Division]
      .some((name) => sameName(toCityName(city), toCityName(name))));

  const districts = uniqueValues(postOffices.map((office) => office.District));
  const states = uniqueValues(postOffices.map((office) => office.State));
  const offices = uniqueValues(postOffices.map((office) => office.Name)).slice(0, 10);
  const isValid = stateMatches && cityMatches;

  return {
    isValid,
    pincode,
    stateMatches,
    cityMatches,
    message: isValid
      ? 'Pincode matches the selected state and city.'
      : `This pincode belongs to ${districts.join(', ') || 'another city'}, ${states.join(', ') || 'another state'}.`,
    matchedLocation: {
      states,
      districts,
      offices,
    },
  };
};

module.exports = {
  lookupPincodeService,
  validatePincodeLocationService,
};
