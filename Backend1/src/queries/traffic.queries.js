// MongoDB reads/writes for Traffic & Security (repository layer: no business rules here).
const mongoose = require('mongoose');
const {
  TrafficSessionModel,
  TrafficVisitorModel,
  TrafficEventModel,
  TrafficRegistrationModel,
  IpBlockModel,
  CampaignNameModel,
  AdminAuditLogModel,
  blockStatusFilter,
} = require('../models/traffic/traffic.models');
const { AdminModel } = require('../models/users/admin.model');
const { TIMEZONE } = require('../utils/traffic/report');

const inRange = (range, field = 'createdAt') => ({ [field]: { $gte: range.from, $lte: range.to } });
const countStage = (name) => [{ $count: name }];
const firstCount = (arr, key = 'n') => arr?.[0]?.[key] || 0;

/* ---------- overview ---------- */

async function sessionOverview(range) {
  const [res] = await TrafficSessionModel.aggregate([
    { $match: inRange(range) },
    {
      $facet: {
        totals: [{ $group: { _id: null, sessions: { $sum: 1 }, pageViews: { $sum: '$pageViews' } } }],
        visitors: [{ $group: { _id: '$visitorId' } }, ...countStage('n')],
        ips: [{ $group: { _id: '$ip' } }, ...countStage('n')],
        ads: [{ $match: { channel: 'Google Ads' } }, { $group: { _id: null, sessions: { $sum: 1 } } }],
        adsIps: [{ $match: { channel: 'Google Ads' } }, { $group: { _id: '$ip' } }, ...countStage('n')],
        adsVisitors: [{ $match: { channel: 'Google Ads' } }, { $group: { _id: '$visitorId' } }, ...countStage('n')],
        daily: [
          {
            $group: {
              _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: TIMEZONE } },
              sessions: { $sum: 1 },
              adsSessions: { $sum: { $cond: [{ $eq: ['$channel', 'Google Ads'] }, 1, 0] } },
            },
          },
        ],
        channels: [
          { $group: { _id: { channel: '$channel', visitorId: '$visitorId' }, sessions: { $sum: 1 } } },
          { $group: { _id: '$_id.channel', sessions: { $sum: '$sessions' }, visitors: { $sum: 1 } } },
        ],
      },
    },
  ]).allowDiskUse(true);
  return {
    sessions: res.totals[0]?.sessions || 0,
    pageViews: res.totals[0]?.pageViews || 0,
    uniqueVisitors: firstCount(res.visitors),
    uniqueIps: firstCount(res.ips),
    adsSessions: res.ads[0]?.sessions || 0,
    adsUniqueIps: firstCount(res.adsIps),
    adsUniqueVisitors: firstCount(res.adsVisitors),
    daily: res.daily,
    channels: res.channels,
  };
}

async function registrationOverview(range) {
  const [res] = await TrafficRegistrationModel.aggregate([
    { $match: inRange(range) },
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              attributed: { $sum: { $cond: [{ $in: ['$channel', ['Direct', 'Unknown', null]] }, 0, 1] } },
              ads: { $sum: { $cond: [{ $eq: ['$channel', 'Google Ads'] }, 1, 0] } },
              flagged: { $sum: { $cond: ['$flagged', 1, 0] } },
              pending: { $sum: { $cond: [{ $and: ['$flagged', { $eq: ['$reviewStatus', 'pending'] }] }, 1, 0] } },
            },
          },
        ],
        daily: [{ $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: TIMEZONE } }, registrations: { $sum: 1 } } }],
        channels: [{ $group: { _id: '$channel', registrations: { $sum: 1 } } }],
      },
    },
  ]);
  return { totals: res.totals[0] || {}, daily: res.daily, channels: res.channels };
}

/* ---------- sources & campaigns ---------- */

function sourcesAggregate(match) {
  return TrafficSessionModel.aggregate([
    { $match: match },
    {
      $group: {
        _id: { channel: '$channel', source: '$source', medium: '$medium' },
        sessions: { $sum: 1 },
        ips: { $addToSet: '$ip' },
        visitors: { $addToSet: '$visitorId' },
        lastSeen: { $max: '$createdAt' },
      },
    },
    { $project: { _id: 0, channel: '$_id.channel', source: '$_id.source', medium: '$_id.medium', sessions: 1, uniqueIps: { $size: '$ips' }, uniqueVisitors: { $size: '$visitors' }, lastSeen: 1 } },
    { $sort: { sessions: -1 } },
    { $limit: 1000 },
  ]).allowDiskUse(true);
}

function registrationsBySource(range, extra = {}) {
  return TrafficRegistrationModel.aggregate([
    { $match: { ...inRange(range), ...extra } },
    { $group: { _id: { channel: '$channel', source: '$source', medium: '$medium' }, n: { $sum: 1 } } },
  ]);
}

const NOT_SET = '(not set)';

function campaignsAggregate(match) {
  return TrafficSessionModel.aggregate([
    { $match: match },
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: { $ifNull: ['$campaignId', NOT_SET] },
        channel: { $first: '$channel' },
        source: { $first: '$source' },
        medium: { $first: '$medium' },
        clicks: { $sum: { $cond: ['$isAdClick', 1, 0] } },
        sessions: { $sum: 1 },
        ips: { $addToSet: '$ip' },
        visitors: { $addToSet: '$visitorId' },
        lastSeen: { $first: '$createdAt' },
      },
    },
    { $project: { _id: 0, campaignId: '$_id', channel: 1, source: 1, medium: 1, clicks: 1, sessions: 1, uniqueIps: { $size: '$ips' }, uniqueVisitors: { $size: '$visitors' }, lastSeen: 1 } },
    { $sort: { clicks: -1, sessions: -1 } },
    { $limit: 2000 },
  ]).allowDiskUse(true);
}

function registrationsByCampaign(range, campaignIds) {
  return TrafficRegistrationModel.aggregate([
    { $match: { ...inRange(range), campaignId: { $in: campaignIds } } },
    { $group: { _id: '$campaignId', n: { $sum: 1 } } },
  ]);
}

/* ---------- IP breakdown (campaign/source drill-down) ---------- */

async function ipBreakdown(match, { skip, limit }) {
  const [res] = await TrafficSessionModel.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$ip',
        clicks: { $sum: { $cond: ['$isAdClick', 1, 0] } },
        sessions: { $sum: 1 },
        visitors: { $addToSet: '$visitorId' },
        keywords: { $addToSet: '$keyword' },
        devices: { $addToSet: '$device' },
        networks: { $addToSet: '$network' },
        firstSeen: { $min: '$createdAt' },
        lastSeen: { $max: '$createdAt' },
      },
    },
    { $sort: { clicks: -1, sessions: -1, _id: 1 } },
    { $facet: { items: [{ $skip: skip }, { $limit: limit }], total: countStage('n') } },
  ]).allowDiskUse(true);
  return { rows: res.items, total: firstCount(res.total) };
}

/** Distinct campaign ids per IP in the range (the "Campaigns from IP" column). */
function campaignsPerIp(ips, range) {
  return TrafficSessionModel.aggregate([
    { $match: { ip: { $in: ips }, ...inRange(range), campaignId: { $ne: null } } },
    { $group: { _id: '$ip', campaigns: { $addToSet: '$campaignId' } } },
  ]);
}

const registrationsForIps = (ips) =>
  TrafficRegistrationModel.find({ ip: { $in: ips } }, { ip: 1, customerId: 1, email: 1, firstName: 1 }).lean();

/* ---------- suspicious ad clicks ---------- */

/** Per-IP ad-click stats with an hourly burst max; only IPs with 2+ clicks or a bot click. */
function adClickStatsByIp(match) {
  const union = (field) => ({ $reduce: { input: field, initialValue: [], in: { $setUnion: ['$$value', '$$this'] } } });
  return TrafficSessionModel.aggregate([
    { $match: match },
    {
      $group: {
        _id: { ip: '$ip', hour: { $dateToString: { format: '%Y-%m-%dT%H', date: '$createdAt' } } },
        clicks: { $sum: 1 },
        bots: { $sum: { $cond: ['$isBot', 1, 0] } },
        bounces: { $sum: { $cond: [{ $lte: ['$pageViews', 1] }, 1, 0] } },
        visitors: { $addToSet: '$visitorId' },
        campaigns: { $addToSet: '$campaignId' },
        first: { $min: '$createdAt' },
        last: { $max: '$createdAt' },
      },
    },
    {
      $group: {
        _id: '$_id.ip',
        clicks: { $sum: '$clicks' },
        maxClicksPerHour: { $max: '$clicks' },
        botClicks: { $sum: '$bots' },
        bounces: { $sum: '$bounces' },
        visitors: { $push: '$visitors' },
        campaigns: { $push: '$campaigns' },
        firstSeen: { $min: '$first' },
        lastSeen: { $max: '$last' },
      },
    },
    { $match: { _id: { $ne: null }, $or: [{ clicks: { $gte: 2 } }, { botClicks: { $gt: 0 } }] } },
    {
      $project: {
        clicks: 1,
        maxClicksPerHour: 1,
        botClicks: 1,
        bounces: 1,
        firstSeen: 1,
        lastSeen: 1,
        uniqueVisitors: { $size: union('$visitors') },
        campaignIds: { $filter: { input: union('$campaigns'), cond: { $ne: ['$$this', null] } } },
      },
    },
  ]).allowDiskUse(true);
}

const registeredIps = (ips) => TrafficRegistrationModel.distinct('ip', { ip: { $in: ips } });

/* ---------- visitors / registrations / IP detail ---------- */

async function findPaged(Model, filter, { sort, skip, limit, projection }) {
  const [items, total] = await Promise.all([Model.find(filter, projection).sort(sort).skip(skip).limit(limit).lean(), Model.countDocuments(filter)]);
  return { items, total };
}

const findVisitors = (filter, paging) => findPaged(TrafficVisitorModel, filter, { sort: { lastSeen: -1 }, ...paging });

async function findRegistrations(filter, paging) {
  const { items, total } = await findPaged(TrafficRegistrationModel, filter, { sort: { createdAt: -1 }, ...paging });
  // Current name from the customers collection (projection keeps password hashes out of memory).
  const customers = await mongoose.connection
    .collection('customers')
    .find({ user_id: { $in: items.map((r) => r.customerId) } }, { projection: { _id: 0, user_id: 1, first_name: 1, last_name: 1, is_blocked: 1 } })
    .toArray();
  const byId = new Map(customers.map((c) => [c.user_id, c]));
  return { items: items.map((r) => ({ ...r, customer: byId.get(r.customerId) || null })), total };
}

const findRegistrationById = (id) => TrafficRegistrationModel.findById(id).lean();
const updateRegistration = (id, set) => TrafficRegistrationModel.findByIdAndUpdate(id, { $set: set }, { new: true }).lean();

async function ipSummary(ip) {
  const [sessions] = await TrafficSessionModel.aggregate([
    { $match: { ip } },
    {
      $group: {
        _id: null,
        firstSeen: { $min: '$createdAt' },
        lastSeen: { $max: { $ifNull: ['$lastSeen', '$createdAt'] } },
        visits: { $sum: 1 },
        pageViews: { $sum: '$pageViews' },
        visitors: { $addToSet: '$visitorId' },
        botAdClicks: { $sum: { $cond: [{ $and: ['$isBot', '$isAdClick'] }, 1, 0] } },
      },
    },
    { $project: { _id: 0, firstSeen: 1, lastSeen: 1, visits: 1, pageViews: 1, visitors: { $size: '$visitors' }, botAdClicks: 1 } },
  ]);
  const [logins, blockedRequests, registrations] = await Promise.all([
    TrafficEventModel.countDocuments({ ip, type: 'login' }),
    TrafficEventModel.countDocuments({ ip, type: 'blocked' }),
    TrafficRegistrationModel.countDocuments({ ip }),
  ]);
  return { ...(sessions || { visits: 0, pageViews: 0, visitors: 0, botAdClicks: 0 }), logins, blockedRequests, registrations };
}

const ipSessions = (ip, limit = 100) => TrafficSessionModel.find({ ip }).sort({ createdAt: -1 }).limit(limit).lean();
const ipRegistrations = (ip, limit = 50) => TrafficRegistrationModel.find({ ip }).sort({ createdAt: -1 }).limit(limit).lean();
const ipEvents = (ip, limit = 200) => TrafficEventModel.find({ ip }, { ip: 0 }).sort({ createdAt: -1 }).limit(limit).lean();

/* ---------- blocks ---------- */

const findBlocks = (filter, paging) => findPaged(IpBlockModel, filter, { sort: { createdAt: -1 }, ...paging });
const countActiveBlocks = () => IpBlockModel.countDocuments(blockStatusFilter('active'));
const findActiveBlocks = () => IpBlockModel.find(blockStatusFilter('active')).sort({ createdAt: -1 }).lean();
const findActiveBlockByValue = (value) => IpBlockModel.findOne({ value, ...blockStatusFilter('active') }).lean();
const findBlockById = (id) => IpBlockModel.findById(id).lean();
const createBlock = (doc) => IpBlockModel.create(doc);
const updateBlock = (id, set) => IpBlockModel.findByIdAndUpdate(id, { $set: set }, { new: true }).lean();
/** Blocks that could cover an IP: exact matches plus every range of the same IP version. */
const blocksForIp = (ip, version) => IpBlockModel.find({ $or: [{ value: ip }, { kind: 'cidr', version }] }).sort({ createdAt: -1 }).lean();

/** Impact preview: distinct IPs seen recently, optionally only those starting with `prefix`. */
const recentSessionIps = (since, ipFilter) => TrafficSessionModel.distinct('ip', { createdAt: { $gte: since }, ip: ipFilter });
const recentRegistrationIps = (ipFilter) => TrafficRegistrationModel.distinct('ip', { ip: ipFilter });
const distinctVisitorsForIps = (ips, since) => TrafficSessionModel.distinct('visitorId', { ip: { $in: ips }, createdAt: { $gte: since } });
const registrationsOnIps = (ips) =>
  TrafficRegistrationModel.find({ ip: { $in: ips } }, { customerId: 1, firstName: 1, email: 1, ip: 1 }).sort({ createdAt: -1 }).limit(500).lean();
const loginCustomersOnIps = (ips, since) => TrafficEventModel.distinct('customerId', { ip: { $in: ips }, type: 'login', createdAt: { $gte: since } });

/* ---------- campaign names ---------- */

const findCampaignNames = (ids) => CampaignNameModel.find(ids ? { campaignId: { $in: ids } } : {}).sort({ name: 1 }).lean();
const upsertCampaignName = (campaignId, set) => CampaignNameModel.findOneAndUpdate({ campaignId }, { $set: set }, { upsert: true, new: true }).lean();
const deleteCampaignName = (campaignId) => CampaignNameModel.findOneAndDelete({ campaignId }).lean();

function unnamedCampaigns(namedIds) {
  return TrafficSessionModel.aggregate([
    { $match: { campaignId: { $ne: null, $nin: namedIds } } },
    { $group: { _id: '$campaignId', sessions: { $sum: 1 }, lastSeen: { $max: '$createdAt' } } },
    { $project: { _id: 0, campaignId: '$_id', sessions: 1, lastSeen: 1 } },
    { $sort: { lastSeen: -1 } },
    { $limit: 200 },
  ]).allowDiskUse(true);
}

/* ---------- audit ---------- */

const findAdminEmail = async (userId) => (await AdminModel.findOne({ user_id: userId }, { email: 1 }).lean())?.email;
const createAuditLog = (doc) => AdminAuditLogModel.create(doc);
const findAuditLogs = (filter, paging) => findPaged(AdminAuditLogModel, filter, { sort: { createdAt: -1 }, ...paging });
const recentAuditLogs = (limit = 8) => AdminAuditLogModel.find().sort({ createdAt: -1 }).limit(limit).lean();

module.exports = {
  inRange,
  NOT_SET,
  sessionOverview,
  registrationOverview,
  sourcesAggregate,
  registrationsBySource,
  campaignsAggregate,
  registrationsByCampaign,
  ipBreakdown,
  campaignsPerIp,
  registrationsForIps,
  adClickStatsByIp,
  registeredIps,
  findVisitors,
  findRegistrations,
  findRegistrationById,
  updateRegistration,
  ipSummary,
  ipSessions,
  ipRegistrations,
  ipEvents,
  findBlocks,
  countActiveBlocks,
  findActiveBlocks,
  findActiveBlockByValue,
  findBlockById,
  createBlock,
  updateBlock,
  blocksForIp,
  recentSessionIps,
  recentRegistrationIps,
  distinctVisitorsForIps,
  registrationsOnIps,
  loginCustomersOnIps,
  findCampaignNames,
  upsertCampaignName,
  deleteCampaignName,
  unnamedCampaigns,
  findAdminEmail,
  createAuditLog,
  findAuditLogs,
  recentAuditLogs,
};
