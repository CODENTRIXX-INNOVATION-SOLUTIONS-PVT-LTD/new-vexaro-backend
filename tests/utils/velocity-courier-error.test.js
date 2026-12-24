'use strict';

jest.mock('axios', () => ({ post: jest.fn() }));

const axios = require('axios');
const VelocityRateClient = require('../../src/utils/velocity/rate.client');
const VelocityOrderClient = require('../../src/utils/velocity/order.client');
const { UNAVAILABLE_MESSAGE, ACCESS_MESSAGE } = require('../../src/utils/velocity/courier-error');

const HTML_502 = '<html> <head><title>502 Bad Gateway</title></head> <body><center><h1>502 Bad Gateway</h1></center></body> </html>';

const baseClient = {
  baseUrl: 'https://velocity.test/',
  getHeaders: jest.fn().mockResolvedValue({}),
  invalidateToken: jest.fn().mockResolvedValue(),
};
const httpError = (status, data) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, response: { status, data } });
const networkError = () =>
  Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { isAxiosError: true, code: 'ECONNREFUSED' });

const check = () => new VelocityRateClient(baseClient).checkServiceability('250342', '302033');

describe('Velocity errors shown to merchants', () => {
  beforeEach(() => axios.post.mockReset());

  test.each([
    ['HTML 502 page', httpError(502, HTML_502)],
    ['503 with a message', httpError(503, { message: 'upstream down' })],
    ['network failure', networkError()],
  ])('%s becomes the unavailable message', async (_name, err) => {
    axios.post.mockRejectedValue(err);
    await expect(check()).rejects.toMatchObject({ message: UNAVAILABLE_MESSAGE, statusCode: 502 });
  });

  test('a readable reason is kept', async () => {
    axios.post.mockRejectedValue(httpError(400, { message: 'Pincode 302033 is not serviceable.' }));
    await expect(check()).rejects.toThrow('Could not check courier availability: Pincode 302033 is not serviceable.');
  });

  test('a readable reason in a non-SUCCESS reply is kept', async () => {
    axios.post.mockResolvedValue({ data: { status: 'FAILED', message: 'Weight is too high' } });
    await expect(check()).rejects.toThrow('Could not check courier availability: Weight is too high.');
  });

  test('technical replies are hidden', async () => {
    axios.post.mockRejectedValue(httpError(400, { errors: { a: 1 } }));
    await expect(check()).rejects.toThrow('Could not check courier availability. Please check the details and try again.');
  });

  test('rejected credentials do not expose token details', async () => {
    axios.post.mockRejectedValue(httpError(401, { message: 'CREDENTIALS_EXPIRED' }));
    await expect(check()).rejects.toMatchObject({ message: ACCESS_MESSAGE });
  });

  test('other Velocity actions use the same messages', async () => {
    axios.post.mockRejectedValue(httpError(502, HTML_502));
    await expect(new VelocityOrderClient(baseClient).cancelOrders(['A1'])).rejects.toMatchObject({ message: UNAVAILABLE_MESSAGE });
  });
});

describe('Velocity login failures', () => {
  const { toCourierError } = require('../../src/utils/velocity/courier-error');

  test('a rejected login asks the merchant to contact support', () => {
    expect(toCourierError(httpError(400, { message: 'Invalid password' }), null, 503)).toMatchObject({ message: ACCESS_MESSAGE, statusCode: 503 });
  });

  test('a login outage says to try again', () => {
    expect(toCourierError(httpError(502, HTML_502), null, 503).message).toBe(UNAVAILABLE_MESSAGE);
  });
});
