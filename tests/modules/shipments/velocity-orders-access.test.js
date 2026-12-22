'use strict';

const mockCaller = { role: null };
jest.mock('../../../src/middleware/auth.middleware', () => ({
  ...jest.requireActual('../../../src/middleware/auth.middleware'),
  authMiddleware: (req, _res, next) => { req.user = { userId: 'u1', role: mockCaller.role }; next(); },
}));
jest.mock('../../../src/utils/velocity', () => ({
  velocityClient: {
    listForwardShipments: jest.fn(async () => ({ orders: [] })),
    listReturnShipments: jest.fn(async () => ({ orders: [] })),
  },
}));

const express = require('express');
const { velocityClient } = require('../../../src/utils/velocity');

let server;
let base;

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/shipments', require('../../../src/modules/shipments/shipment.routes'));
  server = app.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}/shipments/velocity/orders`;
    done();
  });
});
afterAll((done) => { server.close(done); });
beforeEach(() => jest.clearAllMocks());

describe.each([
  ['forward', 'listForwardShipments'],
  ['returns', 'listReturnShipments'],
])('POST /velocity/orders/%s', (path, method) => {
  test.each([
    ['SUPER_ADMIN', 200], ['DISTRIBUTOR', 403], ['MERCHANT', 403], ['WAREHOUSE', 403],
  ])('%s gets %i', async (role, status) => {
    mockCaller.role = role;
    const res = await fetch(`${base}/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(status);
    expect(velocityClient[method]).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });
});
