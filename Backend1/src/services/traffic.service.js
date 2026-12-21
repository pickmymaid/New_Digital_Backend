// Traffic & Security reports for the admin panel (SA only). Shapes match
// New_Dashboard_Pick/src/pages/traffic/* — change both together.
const mongoose = require('mongoose');
const q = require('../queries/traffic.queries');
const { HttpError } = require('../utils/httpError');
const { CHANNELS } = require('../utils/traffic/attribution');
const { normalizeIp, escapeRegex, ruleFromBlock, ruleContains } = require('../utils/traffic/ip');
const { isIpBlocked } = require('../utils/traffic/ipBlockCache');
const { blockStatusOf } = require('../models/traffic/traffic.models');
const { daysInRange, parsePaging, paged, pct, scoreAdIp, levelAtLeast, SUSPICIOUS_THRESHOLDS } = require('../utils/traffic/report');
const { recordAudit } = require('./auditLog.service');

const NETWORKS = ['g', 's', 'd', 'ytv', 'vp', 'x'];
const DEVICES = ['mobile', 'desktop', 'tablet'];
const GOOGLE_ADS_IP_EXCLUSION_LIMIT = 500;
const clean = (arr) => (arr || []).filter((v) => v !== null && v !== undefined && v !== '');
const pick = (value, allowed) => (allowed.includes(value) ? value : undefined);
const ipSearchFilter = (search) => {
  const s = String(search || '').trim().slice(0, 64);
  return s ? { $regex: `^${escapeRegex(s.toLowerCase())}` } : undefined;
};

async function campaignNameMap(ids) {
  const rows = await q.findCampaignNames(ids);
  return new Map(rows.map((r) => [r.campaignId, r.name]));
}

/* ---------- Traffic Overview ---------- */

async function getOverview(range) {
  const [s, r, activeBlocks, recentActions] = await Promise.all([
    q.sessionOverview(range),
    q.registrationOverview(range),
    q.countActiveBlocks(),
    q.recentAuditLogs(8),
  ]);
  const regTotal = r.totals.total || 0;
  const adsRegs = r.totals.ads || 0;

  const dailyS = new Map(s.daily.map((d) => [d._id, d]));
  const dailyR = new Map(r.daily.map((d) => [d._id, d.registrations]));
  const daily = daysInRange(range).map((date) => ({
    date,
    sessions: dailyS.get(date)?.sessions || 0,
    adsSessions: dailyS.get(date)?.adsSessions || 0,
    registrations: dailyR.get(date) || 0,
  }));

  const chS = new Map(s.channels.map((c) => [c._id, c]));
  const chR = new Map(r.channels.map((c) => [c._id, c.registrations]));
  const channelNames = [...CHANNELS, ...[...chS.keys(), ...chR.keys()].filter((c) => c && !CHANNELS.includes(c))];
  const channels = [...new Set(channelNames)]
    .map((channel) => {
      const sessions = chS.get(channel)?.sessions || 0;
      const visitors = chS.get(channel)?.visitors || 0;
      const registrations = chR.get(channel) || 0;
      return { channel, sessions, visitors, registrations, conversionRate: pct(registrations, visitors) };
    })
    .filter((c) => c.sessions || c.registrations);

  return {
    range: { from: range.fromDay, to: range.toDay },
    totals: {
      sessions: s.sessions,
      pageViews: s.pageViews,
      uniqueVisitors: s.uniqueVisitors,
      uniqueIps: s.uniqueIps,
      registrations: regTotal,
      attributedRegistrations: r.totals.attributed || 0,
      conversionRate: pct(regTotal, s.uniqueVisitors),
      adsSessions: s.adsSessions,
      adsUniqueIps: s.adsUniqueIps,
      adsRegistrations: adsRegs,
      adsConversionRate: pct(adsRegs, s.adsUniqueVisitors),
      flaggedRegistrations: r.totals.flagged || 0,
      pendingReviews: r.totals.pending || 0,
      activeBlocks,
    },
    daily,
    channels,
    recentActions,
  };
}

/* ---------- Traffic Sources ---------- */

async function getSources(range, query = {}) {
  const match = q.inRange(range);
  const channel = pick(query.channel, [...CHANNELS, 'Unknown']);
  if (channel) match.channel = channel;
  const [rows, regs] = await Promise.all([q.sourcesAggregate(match), q.registrationsBySource(range, channel ? { channel } : {})]);
  const regMap = new Map(regs.map((g) => [`${g._id.channel}|${g._id.source}|${g._id.medium}`, g.n]));
  const items = rows.map((row) => {
    const registrations = regMap.get(`${row.channel}|${row.source}|${row.medium}`) || 0;
    return { ...row, registrations, conversionRate: pct(registrations, row.uniqueVisitors) };
  });
  return { items };
}

/** Rows for IpBreakdownTable: one per IP with clicks, devices, keywords, registrations, block state. */
async function buildIpBreakdown(match, range, query, pagingOptions) {
  const paging = parsePaging(query, pagingOptions);
  const ipFilter = ipSearchFilter(query.search);
  if (ipFilter) match.ip = ipFilter;
  const { rows, total } = await q.ipBreakdown(match, paging);
  const ips = clean(rows.map((r) => r._id));
  const [campaigns, regs] = await Promise.all([q.campaignsPerIp(ips, range), q.registrationsForIps(ips)]);
  const campaignMap = new Map(campaigns.map((c) => [c._id, c.campaigns]));
  const regMap = new Map();
  regs.forEach((reg) => regMap.set(reg.ip, [...(regMap.get(reg.ip) || []), reg.customerId]));

  const items = rows.map((row) => {
    const customers = regMap.get(row._id) || [];
    return {
      ip: row._id,
      clicks: row.clicks,
      sessions: row.sessions,
      uniqueVisitors: clean(row.visitors).length,
      keywords: clean(row.keywords).slice(0, 10),
      devices: clean(row.devices),
      networks: clean(row.networks),
      campaigns: campaignMap.get(row._id) || [],
      registered: customers.length > 0,
      customers,
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
      blocked: row._id ? isIpBlocked(row._id) : false,
    };
  });
  return paged(items, total, paging);
}

function getSourceIps(range, query, pagingOptions) {
  const match = q.inRange(range);
  const channel = pick(query.channel, [...CHANNELS, 'Unknown']);
  if (!channel || !query.source) throw new HttpError('BAD_REQUEST', 'channel and source are required.');
  match.channel = channel;
  match.source = String(query.source).slice(0, 256);
  return buildIpBreakdown(match, range, query, pagingOptions);
}

/* ---------- Google Ads Campaigns ---------- */

function campaignMatch(range, query = {}) {
  const match = { ...q.inRange(range), $or: [{ campaignId: { $ne: null } }, { channel: 'Google Ads' }] };
  const channel = query.channel || 'Google Ads';
  if (channel !== 'all') {
    if (!CHANNELS.includes(channel)) throw new HttpError('BAD_REQUEST', `Unknown channel "${channel}".`);
    match.channel = channel;
  }
  const network = pick(query.network, NETWORKS);
  if (network) match.network = network;
  const device = pick(query.device, DEVICES);
  if (device) match.device = device;
  return match;
}

async function getCampaigns(range, query = {}) {
  const rows = await q.campaignsAggregate(campaignMatch(range, query));
  const ids = rows.map((r) => r.campaignId);
  const [regs, names] = await Promise.all([q.registrationsByCampaign(range, ids), campaignNameMap(ids)]);
  const regMap = new Map(regs.map((g) => [g._id, g.n]));
  const items = rows.map((row) => {
    const registrations = regMap.get(row.campaignId) || 0;
    return { ...row, campaignName: names.get(row.campaignId) || null, registrations, conversionRate: pct(registrations, row.uniqueVisitors) };
  });
  return { items };
}

function getCampaignIps(range, campaignId, query, pagingOptions) {
  const id = String(campaignId || '').slice(0, 256);
  if (!id) throw new HttpError('BAD_REQUEST', 'campaignId is required.');
  const match = { ...q.inRange(range) };
  if (id === q.NOT_SET) Object.assign(match, { campaignId: null, channel: 'Google Ads' });
  else match.campaignId = id;
  return buildIpBreakdown(match, range, query, pagingOptions);
}

/* ---------- Suspicious Ad Clicks ---------- */

async function scoredAdIps(range, search) {
  const match = { isAdClick: true, ...q.inRange(range) };
  const ipFilter = ipSearchFilter(search);
  if (ipFilter) match.ip = ipFilter;
  const stats = await q.adClickStatsByIp(match);
  const ips = stats.map((s) => s._id);
  const allCampaignIds = [...new Set(stats.flatMap((s) => s.campaignIds))];
  const [registered, names] = await Promise.all([q.registeredIps(ips), campaignNameMap(allCampaignIds)]);
  const registeredSet = new Set(registered);

  return stats
    .map((s) => {
      const isRegistered = registeredSet.has(s._id);
      const { score, level, reasons } = scoreAdIp({
        clicks: s.clicks,
        maxClicksPerHour: s.maxClicksPerHour,
        uniqueVisitors: s.uniqueVisitors,
        campaigns: s.campaignIds.length,
        botClicks: s.botClicks,
        bounces: s.bounces,
        registered: isRegistered,
      });
      return {
        ip: s._id,
        score,
        level,
        reasons,
        clicks: s.clicks,
        botClicks: s.botClicks,
        maxClicksPerHour: s.maxClicksPerHour,
        uniqueVisitors: s.uniqueVisitors,
        campaignIds: s.campaignIds,
        campaignNames: s.campaignIds.map((id) => names.get(id) || id),
        registered: isRegistered,
        firstSeen: s.firstSeen,
        lastSeen: s.lastSeen,
        blocked: isIpBlocked(s._id),
      };
    })
    .filter((row) => row.level)
    .sort((a, b) => b.score - a.score || b.clicks - a.clicks);
}

async function getSuspiciousAdIps(range, query = {}, pagingOptions) {
  const minLevel = pick(query.level, ['high', 'medium', 'low']) || 'medium';
  const paging = parsePaging(query, pagingOptions);
  const all = await scoredAdIps(range, query.search);
  const summary = { high: 0, medium: 0, low: 0, suspiciousClicks: 0 };
  all.forEach((row) => {
    summary[row.level] += 1;
    if (row.level !== 'low') summary.suspiciousClicks += row.clicks;
  });
  const filtered = all.filter((row) => levelAtLeast(row.level, minLevel));
  return {
    ...paged(filtered.slice(paging.skip, paging.skip + paging.limit), filtered.length, paging),
    summary,
    thresholds: SUSPICIOUS_THRESHOLDS,
  };
}

/** Converts a block into Google Ads IP-exclusion entries (IPv4 ranges must use * wildcards). */
function exclusionEntries(rule) {
  if (rule.kind === 'ip') return { entries: [rule.value] };
  if (rule.version === 6) return { entries: [rule.value], note: 'IPv6 range: check Google Ads accepts it, or exclude single addresses.' };
  const octets = rule.network.split('.');
  if (rule.prefix % 8 === 0) {
    const fixed = rule.prefix / 8;
    return { entries: [[...octets.slice(0, fixed), ...Array(4 - fixed).fill('*')].join('.')] };
  }
  if (rule.prefix > 24) {
    if (rule.prefix >= 28) {
      const entries = [];
      for (let n = rule.start; n <= rule.end; n += 1n) entries.push([24n, 16n, 8n, 0n].map((s) => Number((n >> s) & 0xffn)).join('.'));
      return { entries, note: `expanded into ${entries.length} single addresses` };
    }
    return { entries: [`${octets.slice(0, 3).join('.')}.*`], note: 'widened to the whole /24 (Google Ads only supports * wildcards)' };
  }
  // /17–/23: one wildcard per /24 inside the range.
  const entries = [];
  for (let n = rule.start; n <= rule.end; n += 256n) entries.push(`${[24n, 16n, 8n].map((s) => Number((n >> s) & 0xffn)).join('.')}.*`);
  return { entries, note: `expanded into ${entries.length} /24 wildcards` };
}

async function getAdsExclusions(range, query = {}) {
  const include = query.include === 'blocked+high' ? 'blocked+high' : 'blocked';
  const blocks = await q.findActiveBlocks();
  const rules = blocks.map(ruleFromBlock);
  const entries = [];
  const notes = [];
  rules.forEach((rule) => {
    const res = exclusionEntries(rule);
    entries.push(...res.entries);
    if (res.note) notes.push({ value: rule.value, note: res.note });
  });

  let suspicious = 0;
  if (include === 'blocked+high') {
    const high = (await scoredAdIps(range)).filter((row) => row.level === 'high' && !rules.some((rule) => ruleContains(rule, row.ip)));
    suspicious = high.length;
    entries.push(...high.map((row) => row.ip));
  }

  const unique = [...new Set(entries)];
  const warning =
    unique.length > GOOGLE_ADS_IP_EXCLUSION_LIMIT
      ? `${unique.length} entries: Google Ads allows ${GOOGLE_ADS_IP_EXCLUSION_LIMIT} per campaign, so only the first ${GOOGLE_ADS_IP_EXCLUSION_LIMIT} are listed. Use wider ranges or remove old blocks.`
      : undefined;
  const listed = unique.slice(0, GOOGLE_ADS_IP_EXCLUSION_LIMIT);
  return { entries: listed, count: listed.length, total: unique.length, limit: GOOGLE_ADS_IP_EXCLUSION_LIMIT, sources: { blocked: blocks.length, suspicious }, notes, warning, include };
}

/* ---------- Visitors & IPs ---------- */

async function getVisitors(range, query = {}, pagingOptions) {
  const paging = parsePaging(query, pagingOptions);
  const filter = { lastSeen: { $gte: range.from }, firstSeen: { $lte: range.to } };
  const search = String(query.search || '').trim().slice(0, 64);
  if (search) {
    filter.$or = [{ ips: { $regex: `^${escapeRegex(search.toLowerCase())}` } }, { visitorId: search }, { customerId: search }];
  }
  const device = pick(query.device, DEVICES);
  if (device) filter.device = device;
  const channel = pick(query.channel, CHANNELS);
  if (channel) filter.lastChannel = channel;
  if (query.registered === 'true') filter.customerId = { $ne: null };
  if (query.registered === 'false') filter.customerId = null;

  const { items, total } = await q.findVisitors(filter, paging);
  return paged(items.map((v) => ({ ...v, ips: (v.ips || []).slice(-50), blocked: v.lastIp ? isIpBlocked(v.lastIp) : false })), total, paging);
}

/* ---------- IP detail drawer ---------- */

async function getIpDetail(rawIp) {
  const ip = normalizeIp(String(rawIp || ''));
  if (!ip) throw new HttpError('BAD_REQUEST', `"${rawIp}" is not a valid IP address.`);
  const version = ip.includes(':') ? 6 : 4;
  const [summary, sessions, registrations, logs, candidateBlocks] = await Promise.all([
    q.ipSummary(ip),
    q.ipSessions(ip),
    q.ipRegistrations(ip),
    q.ipEvents(ip),
    q.blocksForIp(ip, version),
  ]);
  const now = new Date();
  const blocks = candidateBlocks
    .filter((b) => b.value === ip || ruleContains(ruleFromBlock(b), ip))
    .map((b) => ({ ...b, status: blockStatusOf(b, now) }));
  const names = await campaignNameMap(clean(sessions.map((s) => s.campaignId)));
  return {
    ip,
    summary: { ...summary, activeBlock: blocks.some((b) => b.status === 'active') },
    sessions: sessions.map((s) => ({ ...s, campaignName: names.get(s.campaignId) || null })),
    registrations,
    blocks,
    logs,
  };
}

/* ---------- Registered Client IPs ---------- */

async function getRegistrations(range, query = {}, pagingOptions) {
  const paging = parsePaging(query, pagingOptions);
  const filter = q.inRange(range);
  const search = String(query.search || '').trim().slice(0, 100);
  if (search) {
    const re = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ email: re }, { firstName: re }, { lastName: re }, { customerId: search }, { ip: { $regex: `^${escapeRegex(search.toLowerCase())}` } }];
  }
  const channel = pick(query.channel, [...CHANNELS, 'Unknown']);
  if (channel) filter.channel = channel;
  if (query.flagged === 'true') filter.flagged = true;
  const reviewStatus = pick(query.reviewStatus, ['none', 'pending', 'reviewed', 'suspicious']);
  if (reviewStatus) filter.reviewStatus = reviewStatus;

  const { items, total } = await q.findRegistrations(filter, paging);
  const names = await campaignNameMap(clean(items.map((r) => r.campaignId)));
  return paged(
    items.map((r) => ({ ...r, campaignName: names.get(r.campaignId) || null, ipBlocked: r.ip ? isIpBlocked(r.ip) : false })),
    total,
    paging
  );
}

async function reviewRegistration(id, body = {}, actor) {
  if (!mongoose.isValidObjectId(id)) throw new HttpError('BAD_REQUEST', 'Invalid registration id.');
  const reviewStatus = pick(body.reviewStatus, ['reviewed', 'suspicious', 'pending']);
  if (!reviewStatus) throw new HttpError('BAD_REQUEST', 'reviewStatus must be reviewed, suspicious or pending.');
  const reviewNote = typeof body.reviewNote === 'string' ? body.reviewNote.trim().slice(0, 1000) : '';
  const existing = await q.findRegistrationById(id);
  if (!existing) throw new HttpError('NOT_FOUND', 'Registration not found.');

  const updated = await q.updateRegistration(id, {
    reviewStatus,
    reviewNote,
    reviewedBy: { user_id: actor.user_id, role: actor.role },
    reviewedAt: new Date(),
  });
  await recordAudit(actor, {
    action: 'registration.review',
    target: existing.email || existing.customerId,
    reason: reviewNote || undefined,
    meta: { reviewStatus, previousStatus: existing.reviewStatus, ip: existing.ip, customerId: existing.customerId },
  });
  return updated;
}

/* ---------- Campaign Names ---------- */

async function getCampaignMap() {
  const items = await q.findCampaignNames();
  const unmapped = await q.unnamedCampaigns(items.map((i) => i.campaignId));
  return { items, unmapped };
}

async function saveCampaignName(body = {}, actor) {
  const campaignId = typeof body.campaignId === 'string' ? body.campaignId.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 500) : '';
  if (!campaignId || campaignId.length > 128 || /[\u0000-\u001f]/.test(campaignId)) {
    throw new HttpError('BAD_REQUEST', 'campaignId is required (max 128 characters).');
  }
  if (campaignId === q.NOT_SET) throw new HttpError('BAD_REQUEST', `"${q.NOT_SET}" cannot be named: those clicks have no campaign id.`);
  if (!name || name.length > 200) throw new HttpError('BAD_REQUEST', 'name is required (max 200 characters).');

  const saved = await q.upsertCampaignName(campaignId, { name, notes, updatedBy: { user_id: actor.user_id, role: actor.role } });
  await recordAudit(actor, { action: 'campaign.map', target: campaignId, meta: { name } });
  return saved;
}

async function deleteCampaignName(campaignId, actor) {
  const removed = await q.deleteCampaignName(String(campaignId || ''));
  if (!removed) throw new HttpError('NOT_FOUND', 'No name is saved for this campaign.');
  await recordAudit(actor, { action: 'campaign.unmap', target: removed.campaignId, meta: { name: removed.name } });
  return removed;
}

module.exports = {
  getOverview,
  getSources,
  getSourceIps,
  getCampaigns,
  getCampaignIps,
  getSuspiciousAdIps,
  getAdsExclusions,
  exclusionEntries,
  getVisitors,
  getIpDetail,
  getRegistrations,
  reviewRegistration,
  getCampaignMap,
  saveCampaignName,
  deleteCampaignName,
};
