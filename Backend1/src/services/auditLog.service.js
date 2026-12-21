// Admin audit trail for Traffic & Security actions.
const q = require('../queries/traffic.queries');
const { parsePaging, paged } = require('../utils/traffic/report');
const { escapeRegex } = require('../utils/traffic/ip');

const ACTIONS = ['ip.block', 'ip.unblock', 'registration.review', 'campaign.map', 'campaign.unmap', 'report.export'];
const emailCache = new Map(); // user_id -> { email, at }
const EMAIL_TTL_MS = 10 * 60 * 1000;

async function adminEmail(userId) {
  if (!userId) return undefined;
  const hit = emailCache.get(userId);
  if (hit && Date.now() - hit.at < EMAIL_TTL_MS) return hit.email;
  const email = await q.findAdminEmail(userId).catch(() => undefined);
  emailCache.set(userId, { email, at: Date.now() });
  return email;
}

/** actor: { user_id, role, ip, userAgent } from the request (see controllers/traffic.controller.js). */
async function recordAudit(actor, { action, target, reason, meta }) {
  return q.createAuditLog({
    adminId: actor.user_id,
    adminEmail: await adminEmail(actor.user_id),
    adminRole: actor.role,
    action,
    target,
    reason,
    meta: meta || {},
    ip: actor.ip,
    userAgent: actor.userAgent?.slice(0, 512),
  });
}

function auditFilter(range, { action, search } = {}) {
  const filter = { createdAt: { $gte: range.from, $lte: range.to } };
  if (action && ACTIONS.includes(action)) filter.action = action;
  if (search) {
    const re = new RegExp(escapeRegex(String(search).slice(0, 100)), 'i');
    filter.$or = [{ target: re }, { adminEmail: re }, { adminId: re }, { reason: re }];
  }
  return filter;
}

async function listAuditLogs(range, query, pagingOptions) {
  const paging = parsePaging(query, pagingOptions);
  const { items, total } = await q.findAuditLogs(auditFilter(range, query), paging);
  return paged(items, total, paging);
}

module.exports = { recordAudit, adminEmail, listAuditLogs, ACTIONS };
