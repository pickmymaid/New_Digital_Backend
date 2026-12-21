// End-to-end Traffic & Security flow over HTTP against a real MongoDB (same setup as the other tests).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_at_least_32_chars_long';
process.env.COOKIE_KEY = process.env.COOKIE_KEY || 'test_cookie_key_at_least_32_chars_long';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/ci_smoke_test';

// Random public-looking test IPs so parallel/previous runs never collide.
const rnd = () => 1 + Math.floor(Math.random() * 250);
const NET = `45.${rnd()}.${rnd()}`;
const ATTACKER = `${NET}.10`;
const CUSTOMER = `${NET}.20`;
const OTHER = `${NET}.30`;
const CAMPAIGN = `9${Date.now()}`;
const suffix = Date.now().toString(36);
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const saToken = jwt.sign({ role: 'SA', user_id: `test-sa-${suffix}` }, process.env.JWT_SECRET);
const adminToken = jwt.sign({ role: 'A', user_id: `test-a-${suffix}` }, process.env.JWT_SECRET);

let server;
let baseUrl;
let models;
let ready;

const request = (method, path, { token, body, ip = OTHER } = {}) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      'X-Forwarded-For': ip, // trust proxy = 1: Express takes the client IP from here
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

const sa = (method, path, body) => request(method, path, { token: saToken, body });
const json = async (res) => ({ status: res.status, body: res.status === 204 ? null : await res.json() });
const waitFor = async (check, tries = 40) => {
  for (let i = 0; i < tries; i += 1) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

let n = 0;
const sessionId = () => `s_${suffix}${(n += 1).toString(16).padStart(8, '0')}`;

async function adClick(ip, visitorId) {
  const res = await request('POST', '/api/v1/analytics/visit', {
    ip,
    body: {
      type: 'visit',
      visitorId,
      sessionId: sessionId(),
      path: '/filipino-maid-in-dubai',
      referrer: 'https://www.google.com/',
      params: { gclid: `gc-${suffix}-${n}`, utm_source: 'google', utm_medium: 'cpc', utm_campaign: CAMPAIGN, utm_term: 'maid dubai', pmm_network: 'g', pmm_device: 'm' },
    },
  });
  assert.equal(res.status, 204);
}

before(() => {
  ready = (async () => {
    const { app, dbReady } = require('../src/app');
    await dbReady;
    models = require('../src/models/traffic/traffic.models');
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  })();
});

after(async () => {
  await ready;
  if (models) {
    const ipFilter = { $regex: `^${NET.replace(/\./g, '\\.')}\\.` };
    await Promise.all([
      models.TrafficSessionModel.deleteMany({ ip: ipFilter }),
      models.TrafficVisitorModel.deleteMany({ visitorId: { $regex: `^v-${suffix}` } }),
      models.TrafficEventModel.deleteMany({ ip: ipFilter }),
      models.TrafficRegistrationModel.deleteMany({ customerId: `cust-${suffix}` }),
      models.IpBlockModel.deleteMany({ value: { $regex: `^${NET.replace(/\./g, '\\.')}\\.` } }),
      models.CampaignNameModel.deleteMany({ campaignId: CAMPAIGN }),
      models.AdminAuditLogModel.deleteMany({ adminId: `test-sa-${suffix}` }),
    ]);
  }
  require('../src/utils/traffic/ipBlockCache').stopIpBlockCache();
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect().catch(() => {});
});

test('rejects invalid beacons and admin APIs without a Super Admin token', async () => {
  await ready;
  assert.equal((await request('POST', '/api/v1/analytics/visit', { body: { type: 'visit' } })).status, 400);
  assert.equal((await request('GET', '/api/v1/admin/traffic/overview')).status, 401);
  assert.equal((await request('GET', '/api/v1/admin/traffic/overview', { token: adminToken })).status, 401);
  assert.equal((await sa('GET', '/api/v1/admin/traffic/overview?from=bad')).status, 400);
});

test('full flow: ad clicks → campaign/suspicious reports → registration → block → unblock → audit/export', async () => {
  await ready;

  // 6 Google Ads clicks from one IP across 4 "devices" within minutes = click-fraud pattern.
  for (let i = 0; i < 6; i += 1) await adClick(ATTACKER, `v-${suffix}-a${i % 4}`);
  // One genuine visitor: ad click, then a second page, then registers.
  await adClick(CUSTOMER, `v-${suffix}-c`);
  const custSession = `s_${suffix}${n.toString(16).padStart(8, '0')}`;
  assert.equal((await request('POST', '/api/v1/analytics/visit', { ip: CUSTOMER, body: { type: 'pageview', visitorId: `v-${suffix}-c`, sessionId: custSession, path: '/pricing' } })).status, 204);

  assert.ok(await waitFor(async () => (await models.TrafficSessionModel.countDocuments({ ip: ATTACKER })) === 6), 'sessions stored');
  assert.ok(await waitFor(async () => (await models.TrafficSessionModel.findOne({ sessionId: custSession }))?.pageViews === 2), 'pageview counted');

  // Registration as Backend2 records it (same shared service file).
  const { recordRegistration } = require('../src/services/trafficCapture.service');
  await recordRegistration({
    customer: { user_id: `cust-${suffix}`, email: `cust-${suffix}@example.com`, first_name: 'Test' },
    ip: CUSTOMER,
    userAgent: UA,
    tracking: { visitorId: `v-${suffix}-c`, sessionId: custSession, firstTouch: null, lastTouch: null },
  });

  // Session from the beacon: IP + channel + campaign.
  const session = await models.TrafficSessionModel.findOne({ sessionId: custSession }).lean();
  assert.equal(session.ip, CUSTOMER);
  assert.equal(session.channel, 'Google Ads');
  assert.equal(session.campaignId, CAMPAIGN);
  assert.equal(session.device, 'mobile');
  assert.equal(session.registered, true);

  // Overview
  const overview = await json(await sa('GET', '/api/v1/admin/traffic/overview'));
  assert.equal(overview.status, 200);
  assert.ok(overview.body.data.totals.adsSessions >= 7);
  assert.ok(overview.body.data.daily.length === 30);
  assert.ok(overview.body.data.channels.some((c) => c.channel === 'Google Ads'));

  // Campaign list + IP drill-down
  const campaigns = await json(await sa('GET', '/api/v1/admin/traffic/campaigns'));
  const row = campaigns.body.data.items.find((c) => c.campaignId === CAMPAIGN);
  assert.ok(row, 'campaign listed');
  assert.equal(row.clicks, 7);
  assert.equal(row.uniqueIps, 2);
  assert.equal(row.registrations, 1);
  const campaignIps = await json(await sa('GET', `/api/v1/admin/traffic/campaigns/${CAMPAIGN}/ips`));
  assert.equal(campaignIps.body.data.total, 2);
  const custRow = campaignIps.body.data.items.find((r) => r.ip === CUSTOMER);
  assert.equal(custRow.registered, true);
  assert.deepEqual(custRow.keywords, ['maid dubai']);

  // Sources drill-down
  const sourceIps = await json(await sa('GET', `/api/v1/admin/traffic/sources/ips?channel=Google%20Ads&source=google&search=${NET}.`));
  assert.equal(sourceIps.body.data.total, 2);

  // Suspicious: attacker is high risk, the customer is not listed
  const suspicious = await json(await sa('GET', `/api/v1/admin/traffic/ads/suspicious-ips?level=low&search=${NET}.`));
  assert.equal(suspicious.status, 200);
  const bad = suspicious.body.data.items.find((r) => r.ip === ATTACKER);
  assert.equal(bad.level, 'high');
  assert.equal(bad.clicks, 6);
  assert.equal(bad.uniqueVisitors, 4);
  assert.ok(!suspicious.body.data.items.some((r) => r.ip === CUSTOMER));

  // Visitors + registrations + IP detail
  const visitors = await json(await sa('GET', `/api/v1/admin/traffic/visitors?search=${CUSTOMER}`));
  assert.equal(visitors.body.data.items[0].customerId, `cust-${suffix}`);
  const regs = await json(await sa('GET', `/api/v1/admin/traffic/registrations?search=cust-${suffix}`));
  assert.equal(regs.body.data.items[0].channel, 'Google Ads');
  assert.equal(regs.body.data.items[0].campaignId, CAMPAIGN);
  const detail = await json(await sa('GET', `/api/v1/admin/traffic/ip/${ATTACKER}`));
  assert.equal(detail.body.data.summary.visits, 6);
  assert.equal(detail.body.data.summary.activeBlock, false);

  // Review a registration
  const review = await json(await sa('PATCH', `/api/v1/admin/traffic/registrations/${regs.body.data.items[0]._id}/review`, { reviewStatus: 'reviewed', reviewNote: 'genuine' }));
  assert.equal(review.status, 200);
  assert.equal(review.body.data.reviewStatus, 'reviewed');

  // Campaign names
  assert.equal((await sa('PUT', '/api/v1/admin/traffic/campaign-map', { campaignId: CAMPAIGN, name: `Test campaign ${suffix}` })).status, 200);
  const named = await json(await sa('GET', '/api/v1/admin/traffic/campaigns'));
  assert.equal(named.body.data.items.find((c) => c.campaignId === CAMPAIGN).campaignName, `Test campaign ${suffix}`);

  // Block: private ranges refused, preview shows impact, then block applies at once on this pod
  assert.equal((await sa('POST', '/api/v1/admin/ip-blocks/preview', { value: '10.0.0.1' })).status, 400);
  const preview = await json(await sa('POST', '/api/v1/admin/ip-blocks/preview', { value: `${NET}.0/24` }));
  assert.equal(preview.status, 200);
  assert.equal(preview.body.data.matchedIps, 2);
  assert.equal(preview.body.data.registeredCustomers, 1);

  const created = await json(
    await sa('POST', '/api/v1/admin/ip-blocks', { value: ATTACKER, reason: 'click fraud test', mode: 'temporary', expiresAt: new Date(Date.now() + 86400000).toISOString() })
  );
  assert.equal(created.status, 201);
  assert.equal((await sa('POST', '/api/v1/admin/ip-blocks', { value: ATTACKER, reason: 'again', mode: 'permanent' })).status, 409);

  const blockedVisit = await request('POST', '/api/v1/analytics/visit', { ip: ATTACKER, body: { type: 'pageview', visitorId: `v-${suffix}-a0`, sessionId: sessionId(), path: '/' } });
  assert.equal(blockedVisit.status, 403);
  assert.equal((await request('GET', '/api/v2/maids', { ip: ATTACKER })).status, 403);
  assert.equal((await request('GET', '/health', { ip: ATTACKER })).status, 200, 'health checks never blocked');
  // Admin JWT from a blocked IP still works.
  assert.equal((await request('GET', '/api/v1/admin/traffic/my-ip', { ip: ATTACKER, token: saToken })).status, 200);
  assert.equal((await request('GET', '/api/v1/admin/traffic/my-ip', { ip: ATTACKER, token: saToken }).then((r) => r.json())).data.ip, ATTACKER);
  // Other IPs in the same /24 are unaffected.
  assert.notEqual((await request('GET', '/api/v2/maids', { ip: CUSTOMER })).status, 403);

  const exclusions = await json(await sa('GET', '/api/v1/admin/traffic/ads/exclusions'));
  assert.ok(exclusions.body.data.entries.includes(ATTACKER));

  const list = await json(await sa('GET', `/api/v1/admin/ip-blocks?search=${ATTACKER}`));
  assert.equal(list.body.data.items[0].status, 'active');

  const unblocked = await json(await sa('PATCH', `/api/v1/admin/ip-blocks/${created.body.data._id}/unblock`, { reason: 'test over' }));
  assert.equal(unblocked.status, 200);
  assert.equal((await request('GET', '/api/v2/maids', { ip: ATTACKER })).status === 403, false);
  assert.ok((await models.TrafficEventModel.countDocuments({ ip: ATTACKER, type: 'blocked' })) >= 1, 'blocked request logged');

  // CSV export (+ filename header readable cross-origin) and audit trail
  const csvRes = await sa('GET', `/api/v1/admin/traffic/export/campaign-ips?campaignId=${CAMPAIGN}`);
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-disposition'), /pickmymaid-campaign-ips-/);
  assert.match(csvRes.headers.get('access-control-expose-headers'), /Content-Disposition/);
  const csv = await csvRes.text();
  assert.ok(csv.includes(ATTACKER) && csv.includes(CUSTOMER));
  assert.equal((await sa('GET', '/api/v1/admin/traffic/export/nope')).status, 404);

  const audit = await json(await sa('GET', `/api/v1/admin/audit-logs?search=${ATTACKER}`));
  const actions = audit.body.data.items.map((a) => a.action).sort();
  assert.deepEqual(actions, ['ip.block', 'ip.unblock']);
  const exportsLogged = await json(await sa('GET', '/api/v1/admin/audit-logs?action=report.export'));
  assert.ok(exportsLogged.body.data.items.some((a) => a.adminId === `test-sa-${suffix}`));
});
