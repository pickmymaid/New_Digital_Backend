// Traffic & Security collections.
// KEEP IN SYNC: Backend2/src/models/traffic/traffic.models.js defines the same schemas
// (same MongoDB, same indexes; differing TTL options would make index builds fail).
const mongoose = require('mongoose');

const DAY = 24 * 60 * 60;
const SESSION_RETENTION_DAYS = 400; // ~13 months: year-on-year campaign comparisons
const EVENT_RETENTION_DAYS = 90; // raw per-request log behind the IP detail view

/** One website session (a "visit"): where it came from, its IP, device and page count. */
const trafficSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true },
    visitorId: { type: String, required: true },
    ip: { type: String, default: null },
    userAgent: String,
    device: String, // mobile | desktop | tablet (from the user agent)
    browser: String,
    os: String,
    isBot: { type: Boolean, default: false },
    channel: { type: String, required: true },
    source: String,
    medium: String,
    campaignId: { type: String, default: null }, // utm_campaign — {campaignid} for Google Ads
    keyword: String, // utm_term
    content: String, // utm_content
    adGroup: String, // pmm_adgroup
    matchType: String, // pmm_match
    network: String, // pmm_network: g, s, d, ytv, vp, x
    adDevice: String, // pmm_device: m, t, c
    gclid: String,
    gbraid: String,
    wbraid: String,
    isAdClick: { type: Boolean, default: false }, // arrived with a Google click id
    referrer: String,
    referrerHost: String,
    landingPage: String,
    pageViews: { type: Number, default: 1 },
    lastSeen: Date,
    registered: { type: Boolean, default: false },
    customerId: { type: String, default: null }, // customers.user_id once they register
  },
  { timestamps: true, collection: 'traffic_sessions' }
);
trafficSessionSchema.index({ sessionId: 1 }, { unique: true });
trafficSessionSchema.index({ createdAt: 1 }, { expireAfterSeconds: SESSION_RETENTION_DAYS * DAY });
trafficSessionSchema.index({ ip: 1, createdAt: -1 });
trafficSessionSchema.index({ visitorId: 1, createdAt: -1 });
trafficSessionSchema.index({ isAdClick: 1, createdAt: -1 });
trafficSessionSchema.index({ campaignId: 1, createdAt: -1 });
trafficSessionSchema.index({ channel: 1, createdAt: -1 });

/** One browser (first-party `pmm_vid` id), aggregated across its sessions. */
const trafficVisitorSchema = new mongoose.Schema(
  {
    visitorId: { type: String, required: true },
    ips: { type: [String], default: [] },
    firstIp: String,
    lastIp: String,
    firstSeen: Date,
    lastSeen: Date,
    visitCount: { type: Number, default: 0 },
    pageViews: { type: Number, default: 0 },
    device: String,
    browser: String,
    os: String,
    firstChannel: String,
    lastChannel: String,
    firstLanding: String,
    customerId: { type: String, default: null },
  },
  { timestamps: true, collection: 'traffic_visitors' }
);
trafficVisitorSchema.index({ visitorId: 1 }, { unique: true });
trafficVisitorSchema.index({ lastSeen: 1 }, { expireAfterSeconds: SESSION_RETENTION_DAYS * DAY });
trafficVisitorSchema.index({ ips: 1 });
trafficVisitorSchema.index({ customerId: 1 });

/** Raw activity log per IP: visit, pageview, register, login, blocked. */
const trafficEventSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['visit', 'pageview', 'register', 'login', 'blocked'], required: true },
    ip: { type: String, default: null },
    visitorId: String,
    sessionId: String,
    customerId: String,
    path: String,
    method: String,
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'traffic_events' }
);
trafficEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: EVENT_RETENTION_DAYS * DAY });
trafficEventSchema.index({ ip: 1, createdAt: -1 });
trafficEventSchema.index({ type: 1, createdAt: -1 });

const touchSchema = new mongoose.Schema(
  { channel: String, source: String, medium: String, campaignId: String, keyword: String, landingPage: String, at: Date },
  { _id: false }
);

/** One row per new customer: registration IP + the source/campaign that brought them. */
const trafficRegistrationSchema = new mongoose.Schema(
  {
    customerId: { type: String, required: true }, // customers.user_id
    email: String,
    firstName: String,
    lastName: String,
    ip: { type: String, default: null },
    userAgent: String,
    device: String,
    browser: String,
    os: String,
    visitorId: String,
    sessionId: String,
    // Last non-direct touch (or the current session when there is none).
    channel: String,
    source: String,
    medium: String,
    campaignId: { type: String, default: null },
    keyword: String,
    adGroup: String,
    network: String,
    gclid: String,
    gbraid: String,
    wbraid: String,
    firstTouch: { type: touchSchema, default: null },
    sameIpCount30d: { type: Number, default: 1 },
    flagged: { type: Boolean, default: false },
    reviewStatus: { type: String, enum: ['none', 'pending', 'reviewed', 'suspicious'], default: 'none' },
    reviewNote: String,
    reviewedBy: { user_id: String, role: String },
    reviewedAt: Date,
  },
  { timestamps: true, collection: 'traffic_registrations' }
);
trafficRegistrationSchema.index({ customerId: 1 }, { unique: true });
trafficRegistrationSchema.index({ createdAt: -1 });
trafficRegistrationSchema.index({ ip: 1, createdAt: -1 });
trafficRegistrationSchema.index({ campaignId: 1, createdAt: -1 });
trafficRegistrationSchema.index({ flagged: 1, reviewStatus: 1, createdAt: -1 });

/** An admin-created block on one IP or a CIDR range. Status is derived (see activeBlockFilter). */
const ipBlockSchema = new mongoose.Schema(
  {
    value: { type: String, required: true }, // canonical: 1.2.3.4 or 1.2.3.0/24
    kind: { type: String, enum: ['ip', 'cidr'], required: true },
    version: { type: Number, enum: [4, 6], required: true },
    network: String,
    prefix: Number,
    mode: { type: String, enum: ['temporary', 'permanent'], required: true },
    expiresAt: { type: Date, default: null },
    reason: { type: String, required: true },
    createdBy: { user_id: String, role: String, email: String },
    unblockedAt: { type: Date, default: null },
    unblockedBy: { user_id: String, role: String, email: String },
    unblockReason: String,
  },
  { timestamps: true, collection: 'ip_blocks' }
);
ipBlockSchema.index({ value: 1, createdAt: -1 });
ipBlockSchema.index({ unblockedAt: 1, expiresAt: 1 });
ipBlockSchema.index({ createdAt: -1 });

/** Mongo filters for the derived block status at `now`. */
const blockStatusFilter = (status, now = new Date()) => {
  if (status === 'active') return { unblockedAt: null, $or: [{ mode: 'permanent' }, { expiresAt: { $gt: now } }] };
  if (status === 'expired') return { unblockedAt: null, mode: 'temporary', expiresAt: { $lte: now } };
  if (status === 'unblocked') return { unblockedAt: { $ne: null } };
  return {};
};

const blockStatusOf = (block, now = new Date()) => {
  if (block.unblockedAt) return 'unblocked';
  if (block.mode === 'temporary' && block.expiresAt && new Date(block.expiresAt) <= now) return 'expired';
  return 'active';
};

/** Readable names for Google Ads campaign ids ({campaignid} in the Final URL suffix). */
const campaignNameSchema = new mongoose.Schema(
  {
    campaignId: { type: String, required: true },
    name: { type: String, required: true },
    notes: String,
    updatedBy: { user_id: String, role: String },
  },
  { timestamps: true, collection: 'campaign_names' }
);
campaignNameSchema.index({ campaignId: 1 }, { unique: true });

/** Who did what in Traffic & Security (blocks, reviews, renames, exports). */
const adminAuditLogSchema = new mongoose.Schema(
  {
    adminId: String,
    adminEmail: String,
    adminRole: String,
    action: { type: String, required: true },
    target: String,
    reason: String,
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
    ip: String,
    userAgent: String,
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'admin_audit_logs' }
);
adminAuditLogSchema.index({ createdAt: -1 });
adminAuditLogSchema.index({ action: 1, createdAt: -1 });

const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

module.exports = {
  TrafficSessionModel: model('TrafficSession', trafficSessionSchema),
  TrafficVisitorModel: model('TrafficVisitor', trafficVisitorSchema),
  TrafficEventModel: model('TrafficEvent', trafficEventSchema),
  TrafficRegistrationModel: model('TrafficRegistration', trafficRegistrationSchema),
  IpBlockModel: model('IpBlock', ipBlockSchema),
  CampaignNameModel: model('CampaignName', campaignNameSchema),
  AdminAuditLogModel: model('AdminAuditLog', adminAuditLogSchema),
  blockStatusFilter,
  blockStatusOf,
};
