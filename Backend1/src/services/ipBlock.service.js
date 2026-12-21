// Manual IP / CIDR blocking from the admin panel. Nothing here blocks automatically:
// suspicious IPs are only suggested; an admin previews the impact, then confirms.
const mongoose = require('mongoose');
const q = require('../queries/traffic.queries');
const { HttpError } = require('../utils/httpError');
const { blockStatusFilter, blockStatusOf } = require('../models/traffic/traffic.models');
const { parseBlockValue, ruleContains, overlapsReserved, indexPrefixFor, escapeRegex, IpValueError } = require('../utils/traffic/ip');
const { refreshIpBlocks, allowlist } = require('../utils/traffic/ipBlockCache');
const { parsePaging, paged } = require('../utils/traffic/report');
const { recordAudit, adminEmail } = require('./auditLog.service');

const PREVIEW_DAYS = 30;
const MAX_TEMPORARY_DAYS = 366;
const STATUSES = ['active', 'expired', 'unblocked', 'all'];

/** Validates a block value and refuses ranges we must never block. Throws HttpError(400). */
function parseBlockable(value) {
  let rule;
  try {
    rule = parseBlockValue(value);
  } catch (error) {
    if (error instanceof IpValueError) throw new HttpError('BAD_REQUEST', error.message);
    throw error;
  }
  if (overlapsReserved(rule)) {
    throw new HttpError('BAD_REQUEST', `${rule.value} is a private or reserved address (load balancer, internal network). It cannot be blocked.`);
  }
  const protectedRule = allowlist.find((a) => a.version === rule.version && rule.start <= a.end && a.start <= rule.end);
  if (protectedRule) throw new HttpError('BAD_REQUEST', `${rule.value} overlaps ${protectedRule.value}, which is on the server's never-block list (IP_BLOCK_ALLOWLIST).`);
  return rule;
}

async function listBlocks(query = {}, pagingOptions) {
  const paging = parsePaging(query, pagingOptions);
  const status = STATUSES.includes(query.status) ? query.status : 'active';
  const filter = { ...blockStatusFilter(status) };
  const search = String(query.search || '').trim().slice(0, 100);
  if (search) {
    const re = new RegExp(escapeRegex(search), 'i');
    filter.$and = [{ $or: [{ value: re }, { reason: re }] }];
  }
  const [{ items, total }, activeCount] = await Promise.all([q.findBlocks(filter, paging), q.countActiveBlocks()]);
  const now = new Date();
  return { ...paged(items.map((b) => ({ ...b, status: blockStatusOf(b, now) })), total, paging), activeCount };
}

/** Recent IPs (sessions + registrations) inside the rule, found via an indexed text prefix. */
async function matchingIps(rule, since) {
  if (rule.kind === 'ip') return [rule.value];
  const prefix = indexPrefixFor(rule);
  const ipFilter = prefix ? { $regex: `^${escapeRegex(prefix)}` } : { $ne: null };
  const [sessionIps, regIps] = await Promise.all([q.recentSessionIps(since, ipFilter), q.recentRegistrationIps(ipFilter)]);
  return [...new Set([...sessionIps, ...regIps])].filter((ip) => ip && ruleContains(rule, ip));
}

/** "Check impact" before blocking: how many visitors and customers this rule would hit. */
async function previewBlock(value, actorIp) {
  const rule = parseBlockable(value);
  const since = new Date(Date.now() - PREVIEW_DAYS * 24 * 60 * 60 * 1000);
  const ips = await matchingIps(rule, since);
  const [visitorIds, regs, loginCustomerIds, existing] = await Promise.all([
    ips.length ? q.distinctVisitorsForIps(ips, since) : [],
    ips.length ? q.registrationsOnIps(ips) : [],
    ips.length ? q.loginCustomersOnIps(ips, since) : [],
    q.findActiveBlockByValue(rule.value),
  ]);

  const customers = new Map(regs.map((r) => [r.customerId, { customerId: r.customerId, firstName: r.firstName, email: r.email, ip: r.ip }]));
  clean(loginCustomerIds).forEach((id) => {
    if (!customers.has(id)) customers.set(id, { customerId: id, ip: undefined });
  });

  return {
    value: rule.value,
    kind: rule.kind,
    version: rule.version,
    matchedIps: ips.length,
    recentVisitors: visitorIds.length,
    registeredCustomers: customers.size,
    customers: [...customers.values()].slice(0, 20),
    alreadyBlocked: Boolean(existing),
    includesYourIp: Boolean(actorIp && ruleContains(rule, actorIp)),
  };
}

function clean(arr) {
  return (arr || []).filter(Boolean);
}

async function createBlock(body = {}, actor) {
  const rule = parseBlockable(body.value);
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) throw new HttpError('BAD_REQUEST', 'A reason of 3–500 characters is required.');
  const mode = body.mode === 'permanent' ? 'permanent' : body.mode === 'temporary' ? 'temporary' : null;
  if (!mode) throw new HttpError('BAD_REQUEST', 'mode must be temporary or permanent.');

  let expiresAt = null;
  if (mode === 'temporary') {
    expiresAt = new Date(body.expiresAt);
    const now = Date.now();
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now + 60 * 1000) {
      throw new HttpError('BAD_REQUEST', 'expiresAt must be a date/time in the future.');
    }
    if (expiresAt.getTime() > now + MAX_TEMPORARY_DAYS * 24 * 60 * 60 * 1000) {
      throw new HttpError('BAD_REQUEST', `A temporary block can last at most ${MAX_TEMPORARY_DAYS} days. Use a permanent block instead.`);
    }
  }

  if (await q.findActiveBlockByValue(rule.value)) throw new HttpError('CONFLICT', `${rule.value} is already blocked.`);

  const block = await q.createBlock({
    value: rule.value,
    kind: rule.kind,
    version: rule.version,
    network: rule.network,
    prefix: rule.prefix,
    mode,
    expiresAt,
    reason,
    createdBy: { user_id: actor.user_id, role: actor.role, email: await adminEmail(actor.user_id) },
  });
  await recordAudit(actor, { action: 'ip.block', target: rule.value, reason, meta: { mode, expiresAt, kind: rule.kind, blockId: block._id } });
  await refreshIpBlocks().catch((error) => console.error('IP block refresh failed:', error.message));
  return { ...block.toObject(), status: 'active' };
}

async function unblock(id, body = {}, actor) {
  if (!mongoose.isValidObjectId(id)) throw new HttpError('BAD_REQUEST', 'Invalid block id.');
  const block = await q.findBlockById(id);
  if (!block) throw new HttpError('NOT_FOUND', 'Block not found.');
  if (blockStatusOf(block) !== 'active') throw new HttpError('CONFLICT', `This block is already ${blockStatusOf(block)}.`);
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';

  const updated = await q.updateBlock(id, {
    unblockedAt: new Date(),
    unblockedBy: { user_id: actor.user_id, role: actor.role, email: await adminEmail(actor.user_id) },
    unblockReason: reason || undefined,
  });
  await recordAudit(actor, { action: 'ip.unblock', target: block.value, reason: reason || undefined, meta: { blockId: block._id, blockedReason: block.reason } });
  await refreshIpBlocks().catch((error) => console.error('IP block refresh failed:', error.message));
  return { ...updated, status: 'unblocked' };
}

module.exports = { listBlocks, previewBlock, createBlock, unblock, parseBlockable };
