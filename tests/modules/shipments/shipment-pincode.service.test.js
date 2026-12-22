'use strict';

jest.mock('axios', () => ({ get: jest.fn() }));

const axios = require('axios');
const {
  lookupPincodeService,
  validatePincodeLocationService,
} = require('../../../src/modules/shipments/services/shipment-pincode.service');

const office = (Name, District, State, Block = 'NA') => ({ Name, District, State, Block, Division: District });
const indiaPost = (...offices) =>
  axios.get.mockResolvedValue({ data: [{ Status: offices.length ? 'Success' : 'Error', PostOffice: offices }] });

beforeEach(() => jest.clearAllMocks());

describe('lookupPincodeService', () => {
  test('uses the current city name and suggests local names, without NA', async () => {
    indiaPost(office('Kakkanad', 'Bangalore', 'Karnataka'), office('Koramangala ', 'Bangalore', 'Karnataka', 'Bangalore South'));
    expect(await lookupPincodeService('560034')).toEqual({
      pincode: '560034',
      found: true,
      locations: [{
        state: 'Karnataka', city: 'Bengaluru', cities: ['Bengaluru', 'Kakkanad', 'Bangalore South', 'Koramangala'],
      }],
    });
  });

  test.each([
    ['Jammu & Kashmir', 'Leh', 'Ladakh'],
    ['Jammu & Kashmir', 'Srinagar', 'Jammu and Kashmir'],
    ['Andaman & Nicobar', 'South Andaman', 'Andaman and Nicobar Islands'],
    ['Daman & Diu', 'Diu', 'Dadra and Nagar Haveli and Daman and Diu'],
    ['Chattisgarh', 'Raipur', 'Chhattisgarh'],
    ['Pondicherry', 'Karaikal', 'Puducherry'],
  ])('%s / %s is shown as %s', async (state, district, expected) => {
    indiaPost(office('X', district, state));
    expect((await lookupPincodeService('100001')).locations[0].state).toBe(expected);
  });

  test('returns each state when a pincode crosses a border, main one first', async () => {
    indiaPost(office('A', 'Villupuram', 'Tamil Nadu'), office('B', 'Pondicherry', 'Pondicherry'), office('C', 'Pondicherry', 'Pondicherry'));
    const { locations } = await lookupPincodeService('605110');
    expect(locations.map((l) => [l.state, l.city])).toEqual([['Puducherry', 'Puducherry'], ['Tamil Nadu', 'Villupuram']]);
  });

  test('reports an unknown pincode, and an outage as a 502', async () => {
    indiaPost();
    expect(await lookupPincodeService('999999')).toEqual({ pincode: '999999', found: false, locations: [] });
    axios.get.mockRejectedValue(new Error('timeout'));
    await expect(lookupPincodeService('400001')).rejects.toMatchObject({ statusCode: 502 });
  });
});

test.each([
  ['Mumbai City', 'Maharashtra', 'Mumbai', 'Maharashtra'],
  ['Gurugram', 'Haryana', 'Gurgaon', 'Haryana'],
  ['Leh', 'Ladakh', 'Leh', 'Jammu & Kashmir'],
])('validation accepts %s, %s for the old India Post name', async (city, state, district, postState) => {
  indiaPost(office('X', district, postState));
  expect((await validatePincodeLocationService({ pincode: '100001', city, state })).isValid).toBe(true);
});

test('validation still rejects a wrong place', async () => {
  indiaPost(office('X', 'Mumbai', 'Maharashtra'));
  expect((await validatePincodeLocationService({ pincode: '400001', city: 'Pune', state: 'Maharashtra' })).isValid).toBe(false);
});
