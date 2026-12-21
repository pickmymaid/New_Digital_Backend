// Writes Traffic & Security data: website visit beacons (Backend1), registrations and logins (Backend2).
// Capture must never break the user's request: callers fire-and-forget and only log failures.
// KEEP IN SYNC: identical copy in Backend2/src/services/trafficCapture.service.js.
const {
  TrafficSessionModel,
  TrafficVisitorModel,
  TrafficEventModel,
  TrafficRegistrationModel,
} = require('../models/traffic/traffic.models');
const { classifyTraffic, parseUserAgent, cleanParams, clip, VALID_VISITOR_ID, VALID_SESSION_ID } = require('../utils/traffic/attribution');

const REGISTRATION_FLAG_THRESHOLD = Math.max(2, parseInt(process.env.REGISTRATION_FLAG_THRESHOLD, 10) || 3);
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const isDuplicateKey = (error) => error?.code === 11000;

const cleanPath = (value) => {
  const p = clip(value, 512);
  return p && p.startsWith('/') ? p : undefined;
};

/** Validates the website beacon body. Returns a clean event or null. */
function parsePageEvent(body) {
  if (!body || typeof body !== 'object') return null;
  const { type, visitorId, sessionId } = body;
  if (type !== 'visit' && type !== 'pageview') return null;
  if (typeof visitorId !== 'string' || !VALID_VISITOR_ID.test(visitorId)) return null;
  if (typeof sessionId !== 'string' || !VALID_SESSION_ID.test(sessionId)) return null;
  const path = cleanPath(body.path);
  if (!path) return null;
  return {
    type,
    visitorId,
    sessionId,
    path,
    landingPage: cleanPath(body.landingPage) || path,
    referrer: clip(body.referrer, 1024),
    params: cleanParams(body.params),
  };
}

async function startSession(event, { ip, userAgent, now }) {
  const cls = classifyTraffic({ params: event.params, referrer: event.referrer });
  const ua = parseUserAgent(userAgent);
  const doc = {
    sessionId: event.sessionId,
    visitorId: event.visitorId,
    ip,
    userAgent: clip(userAgent, 512),
    device: ua.device,
    browser: ua.browser,
    os: ua.os,
    isBot: ua.isBot,
    channel: cls.channel,
    source: cls.source,
    medium: cls.medium,
    campaignId: cls.campaignId,
    keyword: cls.keyword,
    content: cls.content,
    adGroup: cls.adGroup,
    matchType: cls.matchType,
    network: cls.network,
    adDevice: cls.adDevice,
    gclid: cls.gclid,
    gbraid: cls.gbraid,
    wbraid: cls.wbraid,
    isAdClick: cls.isAdClick,
    referrer: event.referrer,
    referrerHost: cls.referrerHost,
    landingPage: event.landingPage,
    pageViews: 1,
    lastSeen: now,
  };
  try {
    const res = await TrafficSessionModel.updateOne({ sessionId: event.sessionId }, { $setOnInsert: doc }, { upsert: true });
    return { cls, ua, created: res.upsertedCount > 0 };
  } catch (error) {
    if (isDuplicateKey(error)) return { cls, ua, created: false }; // two beacons raced; one insert wins
    throw error;
  }
}

/**
 * Records one website beacon. "visit" starts a session (classifying its source); "pageview"
 * adds to it. A pageview for an unknown session (lost visit beacon) starts a Direct session.
 */
async function recordPageEvent(event, { ip, userAgent }) {
  const now = new Date();
  let isNewSession = false;
  let cls;
  let ua = parseUserAgent(userAgent);

  if (event.type === 'visit') {
    ({ cls, ua, created: isNewSession } = await startSession(event, { ip, userAgent, now }));
  } else {
    const res = await TrafficSessionModel.updateOne({ sessionId: event.sessionId }, { $inc: { pageViews: 1 }, $max: { lastSeen: now } });
    if (res.matchedCount === 0) {
      ({ cls, ua, created: isNewSession } = await startSession({ ...event, params: {}, referrer: undefined }, { ip, userAgent, now }));
    }
  }

  const update = {
    $setOnInsert: { firstSeen: now, firstIp: ip, firstLanding: event.landingPage, firstChannel: cls?.channel || 'Direct' },
    $set: { lastSeen: now, lastIp: ip, device: ua.device, browser: ua.browser, os: ua.os },
    $inc: { visitCount: isNewSession ? 1 : 0, pageViews: 1 },
  };
  if (ip) update.$addToSet = { ips: ip };
  if (isNewSession && cls) update.$set.lastChannel = cls.channel;
  else update.$setOnInsert.lastChannel = 'Direct';

  await Promise.all([
    TrafficVisitorModel.updateOne({ visitorId: event.visitorId }, update, { upsert: true }).catch((error) => {
      if (!isDuplicateKey(error)) throw error;
    }),
    TrafficEventModel.create({ type: isNewSession ? 'visit' : 'pageview', ip, visitorId: event.visitorId, sessionId: event.sessionId, path: event.path }),
  ]);
}

/** Cleans the optional `tracking` object the website sends with registration (verify-otp). */
function parseTracking(tracking) {
  if (!tracking || typeof tracking !== 'object') return null;
  const touch = (t) => {
    if (!t || typeof t !== 'object') return null;
    const at = new Date(t.at);
    return {
      params: cleanParams(t.params),
      referrer: clip(t.referrer, 1024),
      landingPage: cleanPath(t.landingPage),
      at: Number.isNaN(at.getTime()) ? null : at,
    };
  };
  return {
    visitorId: typeof tracking.visitorId === 'string' && VALID_VISITOR_ID.test(tracking.visitorId) ? tracking.visitorId : null,
    sessionId: typeof tracking.sessionId === 'string' && VALID_SESSION_ID.test(tracking.sessionId) ? tracking.sessionId : null,
    firstTouch: touch(tracking.firstTouch),
    lastTouch: touch(tracking.lastTouch),
  };
}

const touchSummary = (cls, landingPage, at) => ({
  channel: cls.channel,
  source: cls.source,
  medium: cls.medium,
  campaignId: cls.campaignId,
  keyword: cls.keyword,
  landingPage,
  at,
});

const fromSession = (s) => ({
  channel: s.channel,
  source: s.source,
  medium: s.medium,
  campaignId: s.campaignId,
  keyword: s.keyword,
  adGroup: s.adGroup,
  network: s.network,
  gclid: s.gclid,
  gbraid: s.gbraid,
  wbraid: s.wbraid,
});

/**
 * Links a new customer to their registration IP, visitor history and campaign, and flags the
 * registration when the same IP produced REGISTRATION_FLAG_THRESHOLD+ sign-ups within 30 days.
 * Flagged registrations wait for an admin review: nothing is blocked automatically.
 */
async function recordRegistration({ customer, ip, userAgent, tracking }) {
  const t = parseTracking(tracking);
  const ua = parseUserAgent(userAgent);
  const now = new Date();

  let session = null;
  if (t?.sessionId) session = await TrafficSessionModel.findOne({ sessionId: t.sessionId }).lean();
  if (!session && t?.visitorId) {
    session = await TrafficSessionModel.findOne({ visitorId: t.visitorId, createdAt: { $gte: new Date(now - THIRTY_DAYS_MS) } })
      .sort({ createdAt: -1 })
      .lean();
  }

  // Last non-direct touch wins (an ad click 3 days ago beats today's direct revisit).
  let attribution;
  if (t?.lastTouch && (Object.keys(t.lastTouch.params).length || t.lastTouch.referrer)) {
    attribution = classifyTraffic(t.lastTouch);
  } else if (session) {
    attribution = fromSession(session);
  } else {
    attribution = { channel: t ? 'Direct' : 'Unknown', source: t ? '(direct)' : '(unknown)', medium: t ? '(none)' : '(unknown)', campaignId: null };
  }

  let firstTouch = null;
  if (t?.firstTouch && (Object.keys(t.firstTouch.params).length || t.firstTouch.referrer)) {
    firstTouch = touchSummary(classifyTraffic(t.firstTouch), t.firstTouch.landingPage, t.firstTouch.at);
  } else if (attribution.channel !== 'Unknown') {
    firstTouch = { ...touchSummary(attribution, session?.landingPage, session?.createdAt || now) };
  }

  const since = new Date(now - THIRTY_DAYS_MS);
  const previousFromIp = ip ? await TrafficRegistrationModel.countDocuments({ ip, createdAt: { $gte: since } }) : 0;
  const sameIpCount30d = previousFromIp + 1;
  const flagged = Boolean(ip) && sameIpCount30d >= REGISTRATION_FLAG_THRESHOLD;

  try {
    await TrafficRegistrationModel.create({
      customerId: customer.user_id,
      email: customer.email,
      firstName: customer.first_name,
      lastName: customer.last_name,
      ip,
      userAgent: clip(userAgent, 512),
      device: ua.device,
      browser: ua.browser,
      os: ua.os,
      visitorId: t?.visitorId || session?.visitorId,
      sessionId: t?.sessionId || session?.sessionId,
      channel: attribution.channel,
      source: attribution.source,
      medium: attribution.medium,
      campaignId: attribution.campaignId || null,
      keyword: attribution.keyword,
      adGroup: attribution.adGroup,
      network: attribution.network,
      gclid: attribution.gclid,
      gbraid: attribution.gbraid,
      wbraid: attribution.wbraid,
      firstTouch,
      sameIpCount30d,
      flagged,
      reviewStatus: flagged ? 'pending' : 'none',
    });
  } catch (error) {
    if (isDuplicateKey(error)) return; // already recorded for this customer
    throw error;
  }

  const writes = [
    TrafficEventModel.create({ type: 'register', ip, customerId: customer.user_id, visitorId: t?.visitorId, sessionId: t?.sessionId, path: '/register' }),
  ];
  if (session) writes.push(TrafficSessionModel.updateOne({ _id: session._id }, { $set: { registered: true, customerId: customer.user_id } }));
  const visitorId = t?.visitorId || session?.visitorId;
  if (visitorId) writes.push(TrafficVisitorModel.updateOne({ visitorId }, { $set: { customerId: customer.user_id } }));
  if (flagged) {
    // Earlier sign-ups from this IP become part of the same pattern: flag them for review too.
    writes.push(
      TrafficRegistrationModel.updateMany(
        { ip, createdAt: { $gte: since }, customerId: { $ne: customer.user_id } },
        [{ $set: { flagged: true, sameIpCount30d: { $max: ['$sameIpCount30d', sameIpCount30d] }, reviewStatus: { $cond: [{ $eq: ['$reviewStatus', 'none'] }, 'pending', '$reviewStatus'] } } }]
      )
    );
  }
  await Promise.all(writes);
}

async function recordLogin({ customerId, ip, path }) {
  await TrafficEventModel.create({ type: 'login', ip, customerId: customerId ? String(customerId) : undefined, path });
}

module.exports = { parsePageEvent, recordPageEvent, parseTracking, recordRegistration, recordLogin, REGISTRATION_FLAG_THRESHOLD };
