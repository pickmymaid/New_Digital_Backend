// CSV exports for the Traffic & Security pages (max 50,000 rows, every export is audit-logged).
const { HttpError } = require('../utils/httpError');
const { toCsv } = require('../utils/traffic/report');
const traffic = require('./traffic.service');
const ipBlocks = require('./ipBlock.service');
const { listAuditLogs, recordAudit } = require('./auditLog.service');

const MAX_ROWS = 50000;
const BIG = { page: 1, limit: MAX_ROWS };
const PAGING = { defaultLimit: MAX_ROWS, maxLimit: MAX_ROWS };
const join = (arr) => (arr || []).join('; ');

const ipColumns = [
  { header: 'IP', key: 'ip' },
  { header: 'Ad clicks', key: 'clicks' },
  { header: 'Sessions', key: 'sessions' },
  { header: 'Devices', key: 'uniqueVisitors' },
  { header: 'Keywords', value: (r) => join(r.keywords) },
  { header: 'Device types', value: (r) => join(r.devices) },
  { header: 'Networks', value: (r) => join(r.networks) },
  { header: 'Campaigns from IP', value: (r) => join(r.campaigns) },
  { header: 'Registered customers', value: (r) => join(r.customers) },
  { header: 'Blocked', value: (r) => (r.blocked ? 'yes' : 'no') },
  { header: 'First seen', key: 'firstSeen' },
  { header: 'Last seen', key: 'lastSeen' },
];

const REPORTS = {
  campaigns: {
    rows: async (range, query) => (await traffic.getCampaigns(range, query)).items,
    columns: [
      { header: 'Campaign ID', key: 'campaignId' },
      { header: 'Campaign name', key: 'campaignName' },
      { header: 'Channel', key: 'channel' },
      { header: 'Source', key: 'source' },
      { header: 'Medium', key: 'medium' },
      { header: 'Ad clicks', key: 'clicks' },
      { header: 'Sessions', key: 'sessions' },
      { header: 'Unique IPs', key: 'uniqueIps' },
      { header: 'Visitors', key: 'uniqueVisitors' },
      { header: 'Registrations', key: 'registrations' },
      { header: 'Conversion %', key: 'conversionRate' },
      { header: 'Last click', key: 'lastSeen' },
    ],
  },
  'campaign-ips': {
    rows: async (range, query) => (await traffic.getCampaignIps(range, query.campaignId, { ...query, ...BIG }, PAGING)).items,
    columns: ipColumns,
  },
  sources: {
    rows: async (range, query) => (await traffic.getSources(range, query)).items,
    columns: [
      { header: 'Channel', key: 'channel' },
      { header: 'Source', key: 'source' },
      { header: 'Medium', key: 'medium' },
      { header: 'Sessions', key: 'sessions' },
      { header: 'Unique IPs', key: 'uniqueIps' },
      { header: 'Visitors', key: 'uniqueVisitors' },
      { header: 'Registrations', key: 'registrations' },
      { header: 'Conversion %', key: 'conversionRate' },
      { header: 'Last session', key: 'lastSeen' },
    ],
  },
  'suspicious-ips': {
    rows: async (range, query) => (await traffic.getSuspiciousAdIps(range, { ...query, ...BIG }, PAGING)).items,
    columns: [
      { header: 'IP', key: 'ip' },
      { header: 'Risk level', key: 'level' },
      { header: 'Score', key: 'score' },
      { header: 'Reasons', value: (r) => join(r.reasons) },
      { header: 'Ad clicks', key: 'clicks' },
      { header: 'Bot clicks', key: 'botClicks' },
      { header: 'Max clicks / hour', key: 'maxClicksPerHour' },
      { header: 'Devices', key: 'uniqueVisitors' },
      { header: 'Campaigns', value: (r) => join(r.campaignNames) },
      { header: 'Registered', value: (r) => (r.registered ? 'yes' : 'no') },
      { header: 'Blocked', value: (r) => (r.blocked ? 'yes' : 'no') },
      { header: 'First click', key: 'firstSeen' },
      { header: 'Last click', key: 'lastSeen' },
    ],
  },
  visitors: {
    rows: async (range, query) => (await traffic.getVisitors(range, { ...query, ...BIG }, PAGING)).items,
    columns: [
      { header: 'Visitor ID', key: 'visitorId' },
      { header: 'Last IP', key: 'lastIp' },
      { header: 'All IPs', value: (r) => join(r.ips) },
      { header: 'First seen', key: 'firstSeen' },
      { header: 'Last seen', key: 'lastSeen' },
      { header: 'Sessions', key: 'visitCount' },
      { header: 'Page views', key: 'pageViews' },
      { header: 'Device', key: 'device' },
      { header: 'Browser', key: 'browser' },
      { header: 'OS', key: 'os' },
      { header: 'First source', key: 'firstChannel' },
      { header: 'Latest source', key: 'lastChannel' },
      { header: 'Landing page', key: 'firstLanding' },
      { header: 'Customer ID', key: 'customerId' },
    ],
  },
  registrations: {
    rows: async (range, query) => (await traffic.getRegistrations(range, { ...query, ...BIG }, PAGING)).items,
    columns: [
      { header: 'Registered', key: 'createdAt' },
      { header: 'Customer ID', key: 'customerId' },
      { header: 'First name', value: (r) => r.customer?.first_name || r.firstName },
      { header: 'Last name', value: (r) => r.customer?.last_name || r.lastName },
      { header: 'Email', key: 'email' },
      { header: 'Registration IP', key: 'ip' },
      { header: 'Channel', key: 'channel' },
      { header: 'Source', key: 'source' },
      { header: 'Medium', key: 'medium' },
      { header: 'Campaign ID', key: 'campaignId' },
      { header: 'Campaign name', key: 'campaignName' },
      { header: 'Keyword', key: 'keyword' },
      { header: 'First touch channel', value: (r) => r.firstTouch?.channel },
      { header: 'Device', key: 'device' },
      { header: 'Browser', key: 'browser' },
      { header: 'Same-IP registrations (30d)', key: 'sameIpCount30d' },
      { header: 'Flagged', value: (r) => (r.flagged ? 'yes' : 'no') },
      { header: 'Review status', key: 'reviewStatus' },
      { header: 'Review note', key: 'reviewNote' },
    ],
  },
  'blocked-ips': {
    rows: async (_range, query) => (await ipBlocks.listBlocks({ ...query, ...BIG }, PAGING)).items,
    columns: [
      { header: 'IP / range', key: 'value' },
      { header: 'Type', key: 'kind' },
      { header: 'IP version', key: 'version' },
      { header: 'Status', key: 'status' },
      { header: 'Mode', key: 'mode' },
      { header: 'Expires', key: 'expiresAt' },
      { header: 'Reason', key: 'reason' },
      { header: 'Blocked at', key: 'createdAt' },
      { header: 'Blocked by', value: (r) => r.createdBy?.email || r.createdBy?.user_id },
      { header: 'Unblocked at', key: 'unblockedAt' },
      { header: 'Unblocked by', value: (r) => r.unblockedBy?.email || r.unblockedBy?.user_id },
      { header: 'Unblock reason', key: 'unblockReason' },
    ],
  },
  audit: {
    rows: async (range, query) => (await listAuditLogs(range, { ...query, ...BIG }, PAGING)).items,
    columns: [
      { header: 'Time', key: 'createdAt' },
      { header: 'Admin', value: (r) => r.adminEmail || r.adminId },
      { header: 'Role', key: 'adminRole' },
      { header: 'Action', key: 'action' },
      { header: 'Target', key: 'target' },
      { header: 'Reason / note', key: 'reason' },
      { header: 'Details', value: (r) => (r.meta ? JSON.stringify(r.meta) : '') },
      { header: 'Admin IP', key: 'ip' },
    ],
  },
};

async function exportReport(report, range, query, actor) {
  const def = REPORTS[report];
  if (!def) throw new HttpError('NOT_FOUND', `Unknown report "${report}". Use one of: ${Object.keys(REPORTS).join(', ')}.`);
  const rows = (await def.rows(range, query)).slice(0, MAX_ROWS);
  const filters = Object.fromEntries(Object.entries(query).filter(([k, v]) => !['page', 'limit'].includes(k) && v !== '' && v !== undefined));
  await recordAudit(actor, { action: 'report.export', target: report, meta: { report, rows: rows.length, filters } });
  const datePart = report === 'blocked-ips' ? new Date().toISOString().slice(0, 10) : `${range.fromDay}_${range.toDay}`;
  return { filename: `pickmymaid-${report}-${datePart}.csv`, csv: toCsv(def.columns, rows), rows: rows.length };
}

module.exports = { exportReport, REPORTS, MAX_ROWS };
