// Traffic & Security HTTP layer: parse the request, call a service, send the standard envelope.
const { responseHandler } = require('../utils/responseHandler/responseHandler');
const { HttpError } = require('../utils/httpError');
const { getClientIp } = require('../utils/traffic/ip');
const { parseRange } = require('../utils/traffic/report');
const traffic = require('../services/traffic.service');
const ipBlocks = require('../services/ipBlock.service');
const { listAuditLogs } = require('../services/auditLog.service');
const { exportReport } = require('../services/trafficExport.service');
const { parsePageEvent, recordPageEvent } = require('../services/trafficCapture.service');

const actorOf = (req) => ({ user_id: req.user?.user_id, role: req.user?.role, ip: getClientIp(req), userAgent: req.headers['user-agent'] });

function sendError(res, error) {
  if (error instanceof HttpError) return responseHandler(res, error.status, null, { message: error.message });
  console.error('Traffic & Security error:', error);
  return responseHandler(res, 'INTERNAL_SERVER_ERROR');
}

/** Wraps a handler `(req) => data`; `status` is the success httpStatus key. */
const handle = (fn, status = 'OK') => async (req, res) => {
  try {
    const result = await fn(req);
    const message = result?.message;
    const data = result && 'data' in result && 'message' in result ? result.data : result;
    return responseHandler(res, status, data, message ? { message } : undefined);
  } catch (error) {
    return sendError(res, error);
  }
};

const withRange = (fn) => (req) => fn(parseRange(req.query), req);

/* ---------- public: website visit beacon ---------- */

const RATE_LIMIT = 120; // beacons per IP per minute per pod
const rateWindow = new Map();

function overRateLimit(ip) {
  const minute = Math.floor(Date.now() / 60000);
  const entry = rateWindow.get(ip);
  if (!entry || entry.minute !== minute) {
    if (rateWindow.size > 50000) rateWindow.clear();
    rateWindow.set(ip, { minute, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT;
}

const recordVisit = (req, res) => {
  const event = parsePageEvent(req.body);
  if (!event) return responseHandler(res, 'BAD_REQUEST', null, { message: 'Invalid visit event.' });
  const ip = getClientIp(req);
  if (ip && overRateLimit(ip)) return responseHandler(res, 'TOO_MANY_REQUESTS');
  // Reply at once: the beacon is fire-and-forget and must never slow the website down.
  res.status(204).end();
  recordPageEvent(event, { ip, userAgent: req.headers['user-agent'] }).catch((error) => console.error('Visit capture failed:', error.message));
};

/* ---------- admin: reports ---------- */

const getOverview = handle(withRange((range) => traffic.getOverview(range)));
const getSources = handle(withRange((range, req) => traffic.getSources(range, req.query)));
const getSourceIps = handle(withRange((range, req) => traffic.getSourceIps(range, req.query)));
const getCampaigns = handle(withRange((range, req) => traffic.getCampaigns(range, req.query)));
const getCampaignIps = handle(withRange((range, req) => traffic.getCampaignIps(range, req.params.campaignId, req.query)));
const getSuspiciousAdIps = handle(withRange((range, req) => traffic.getSuspiciousAdIps(range, req.query)));
const getVisitors = handle(withRange((range, req) => traffic.getVisitors(range, req.query)));
const getIpDetail = handle((req) => traffic.getIpDetail(req.params.ip));
const getRegistrations = handle(withRange((range, req) => traffic.getRegistrations(range, req.query)));
const reviewRegistration = handle((req) => traffic.reviewRegistration(req.params.id, req.body, actorOf(req)));
const getCampaignMap = handle(() => traffic.getCampaignMap());
const saveCampaignName = handle((req) => traffic.saveCampaignName(req.body, actorOf(req)));
const deleteCampaignName = handle((req) => traffic.deleteCampaignName(req.params.campaignId, actorOf(req)));
const getAuditLogs = handle(withRange((range, req) => listAuditLogs(range, req.query)));
const getMyIp = handle((req) => ({ ip: getClientIp(req) }));

/** JSON for the panel, or ?format=txt to download the list for pasting into Google Ads. */
async function getAdsExclusions(req, res) {
  try {
    const data = await traffic.getAdsExclusions(parseRange(req.query), req.query);
    if (req.query.format !== 'txt') return responseHandler(res, 'OK', data);
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="pickmymaid-google-ads-ip-exclusions.txt"',
      'Access-Control-Expose-Headers': 'Content-Disposition',
    });
    return res.status(200).send(`${data.entries.join('\n')}\n`);
  } catch (error) {
    return sendError(res, error);
  }
}

async function exportCsv(req, res) {
  try {
    const { filename, csv } = await exportReport(req.params.report, parseRange(req.query), req.query, actorOf(req));
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Access-Control-Expose-Headers': 'Content-Disposition',
      'Cache-Control': 'no-store',
    });
    return res.status(200).send(csv);
  } catch (error) {
    return sendError(res, error);
  }
}

/* ---------- admin: IP blocks ---------- */

const listIpBlocks = handle((req) => ipBlocks.listBlocks(req.query));
const previewIpBlock = handle((req) => ipBlocks.previewBlock(req.body?.value, getClientIp(req)));
const createIpBlock = handle(async (req) => {
  const block = await ipBlocks.createBlock(req.body, actorOf(req));
  return { data: block, message: `${block.value} blocked. All servers apply it within about a minute.` };
}, 'CREATED');
const unblockIp = handle(async (req) => {
  const block = await ipBlocks.unblock(req.params.id, req.body, actorOf(req));
  return { data: block, message: `${block.value} unblocked.` };
});

module.exports = {
  recordVisit,
  getOverview,
  getSources,
  getSourceIps,
  getCampaigns,
  getCampaignIps,
  getSuspiciousAdIps,
  getAdsExclusions,
  getVisitors,
  getIpDetail,
  getRegistrations,
  reviewRegistration,
  getCampaignMap,
  saveCampaignName,
  deleteCampaignName,
  getAuditLogs,
  getMyIp,
  exportCsv,
  listIpBlocks,
  previewIpBlock,
  createIpBlock,
  unblockIp,
};
