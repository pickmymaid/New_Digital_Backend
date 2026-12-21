// Registration (verify-otp) records the IP + Google Ads attribution, flags repeated IPs,
// and blocked IPs are refused while admin login stays reachable.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_at_least_32_chars_long';
process.env.COOKIE_KEY = process.env.COOKIE_KEY || 'test_cookie_key_at_least_32_chars_long';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/ci_smoke_test';
process.env.BASE_API_URL = process.env.BASE_API_URL || 'http://localhost:8081';
for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'FB_APP_ID', 'FB_APP_SECRET', 'APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID']) {
  process.env[key] = process.env[key] || 'ci-dummy';
}
process.env.APPLE_AUTH_KEY_PATH = process.env.APPLE_AUTH_KEY_PATH || '/tmp/ci-dummy-AuthKey.p8';

const rnd = () => 1 + Math.floor(Math.random() * 250);
const NET = `46.${rnd()}.${rnd()}`;
const IP = `${NET}.7`;
const suffix = Date.now().toString(36);
const emails = [1, 2, 3].map((i) => `traffic-${suffix}-${i}@example.com`);

let server;
let baseUrl;
let ready;
let models;
let PendingCustomerModel;
let CustomerModel;

const post = (path, body, ip = IP) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36' },
    body: JSON.stringify(body),
  });

async function register(email, tracking) {
  await PendingCustomerModel.create({
    first_name: 'Traffic',
    last_name: 'Test',
    email,
    password: 'hashed-not-used',
    emirate_of_residence: 'Dubai',
    position_required: 'Full Time',
    otp: '123456',
    otp_expires_at: new Date(Date.now() + 10 * 60 * 1000),
  });
  return post('/api/v1/auth/customer/verify-otp', { email, otp: '123456', tracking });
}

const waitFor = async (check, tries = 40) => {
  for (let i = 0; i < tries; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
};

before(() => {
  ready = (async () => {
    const appModule = require('../src/app');
    await appModule.dbReady;
    models = require('../src/models/traffic/traffic.models');
    ({ PendingCustomerModel } = require('../src/models/users/pendingCustomer.model'));
    ({ CustomerModel } = require('../src/models/users/customer.model'));
    server = http.createServer(appModule.app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  })();
});

after(async () => {
  await ready;
  const customers = await CustomerModel.find({ email: { $in: emails } }, { user_id: 1 }).lean();
  const ids = customers.map((c) => c.user_id);
  await Promise.all([
    CustomerModel.deleteMany({ email: { $in: emails } }),
    PendingCustomerModel.deleteMany({ email: { $in: emails } }),
    mongoose.connection.collection('customerpreferences').deleteMany({ user_id: { $in: ids } }).catch(() => {}),
    models.TrafficRegistrationModel.deleteMany({ customerId: { $in: ids } }),
    models.TrafficEventModel.deleteMany({ ip: { $regex: `^${NET.replace(/\./g, '\\.')}\\.` } }),
    models.IpBlockModel.deleteMany({ value: IP }),
  ]);
  require('../src/utils/traffic/ipBlockCache').stopIpBlockCache();
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect().catch(() => {});
});

test('verify-otp records registration IP and Google Ads attribution; 3rd sign-up from one IP is flagged', async () => {
  await ready;
  const adTouch = {
    params: { gclid: 'gc-test', utm_source: 'google', utm_medium: 'cpc', utm_campaign: '555', utm_term: 'nanny dubai' },
    referrer: 'https://www.google.com/',
    landingPage: '/nanny-in-dubai',
    at: new Date().toISOString(),
  };
  const res = await register(emails[0], { visitorId: `v-${suffix}-1`, sessionId: `s_${suffix}0001`, firstTouch: adTouch, lastTouch: adTouch });
  assert.equal(res.status, 201);
  const userId = (await res.json()).data._id;

  const reg = await waitFor(() => models.TrafficRegistrationModel.findOne({ customerId: userId }).lean());
  assert.ok(reg, 'registration recorded');
  assert.equal(reg.ip, IP);
  assert.equal(reg.channel, 'Google Ads');
  assert.equal(reg.campaignId, '555');
  assert.equal(reg.keyword, 'nanny dubai');
  assert.equal(reg.firstTouch.landingPage, '/nanny-in-dubai');
  assert.equal(reg.flagged, false);

  // Malformed tracking never breaks registration.
  assert.equal((await register(emails[1], 'garbage')).status, 201);
  assert.equal((await register(emails[2])).status, 201);

  const third = await waitFor(async () => {
    const c = await CustomerModel.findOne({ email: emails[2] }).lean();
    return c && models.TrafficRegistrationModel.findOne({ customerId: c.user_id }).lean();
  });
  assert.equal(third.channel, 'Unknown');
  assert.equal(third.sameIpCount30d, 3);
  assert.equal(third.flagged, true);
  assert.equal(third.reviewStatus, 'pending');
  // The back-flagging of earlier sign-ups runs just after the new row is written.
  const first = await waitFor(async () => {
    const doc = await models.TrafficRegistrationModel.findOne({ customerId: userId }).lean();
    return doc?.flagged ? doc : null;
  });
  assert.ok(first, 'earlier sign-ups from the same IP are flagged too');
  assert.equal(first.reviewStatus, 'pending');
});

test('blocked IP is refused on auth routes but admin login stays reachable', async () => {
  await ready;
  const { refreshIpBlocks } = require('../src/utils/traffic/ipBlockCache');
  await models.IpBlockModel.create({ value: IP, kind: 'ip', version: 4, network: IP, prefix: 32, mode: 'permanent', reason: 'test' });
  await refreshIpBlocks();

  const blocked = await post('/api/v2/auth/local', { email: 'x@example.com', password: 'x' });
  assert.equal(blocked.status, 403);
  const adminLogin = await post('/api/v1/auth/admin/login', { email: 'nobody@example.com', password: 'wrong-password' });
  assert.notEqual(adminLogin.status, 403);
  assert.notEqual((await post('/api/v2/auth/local', { email: 'x@example.com', password: 'x' }, `${NET}.8`)).status, 403);

  await models.IpBlockModel.deleteMany({ value: IP });
  await refreshIpBlocks();
});
