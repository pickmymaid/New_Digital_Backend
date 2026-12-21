// Rejects requests from blocked IPs with 403, before any route runs.
// Never blocks: health checks, cluster-internal routes, payment gateway callbacks, admin login,
// or any request carrying a valid admin JWT ("admin accounts are never blocked").
// KEEP IN SYNC: identical copy in Backend2/src/middleware/ipBlocker.js.
const jwt = require('jsonwebtoken');
const { getClientIp } = require('../utils/traffic/ip');
const { isIpBlocked } = require('../utils/traffic/ipBlockCache');
const { TrafficEventModel } = require('../models/traffic/traffic.models');

const ADMIN_ROLES = ['SA', 'A', 'Marketing'];
const EXEMPT_PATHS = [/^\/(health|ready)?$/, /^\/internal\//, /^\/api\/v1\/auth\/admin\/login/, /webhook/i, /^\/api\/v2\/payment\/acknowledge\//, /^\/api\/v1\/auth\/email-assets\//];
const LOG_EVERY_MS = 60 * 1000;
const lastLogged = new Map();

function hasAdminToken(req) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return false;
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || '');
    return ADMIN_ROLES.includes(decoded?.role);
  } catch {
    return false;
  }
}

/** At most one "blocked" log row per IP per minute per pod, so a flood can't flood the DB. */
function logBlocked(ip, req) {
  const now = Date.now();
  if (now - (lastLogged.get(ip) || 0) < LOG_EVERY_MS) return;
  if (lastLogged.size > 10000) lastLogged.clear();
  lastLogged.set(ip, now);
  TrafficEventModel.create({ type: 'blocked', ip, path: req.originalUrl.slice(0, 512), method: req.method }).catch(() => {});
}

function ipBlocker(req, res, next) {
  const ip = getClientIp(req);
  // Cheap in-memory check first; the exemptions below only run for blocked IPs.
  if (!ip || !isIpBlocked(ip)) return next();
  if (req.method === 'OPTIONS') return next();
  if (EXEMPT_PATHS.some((re) => re.test(req.path))) return next();
  if (hasAdminToken(req)) return next();

  logBlocked(ip, req);
  return res.status(403).send({
    status: 'Forbidden',
    statusCode: 403,
    message: 'Access from your network has been blocked. If you think this is a mistake, please contact Pickmymaid support.',
  });
}

module.exports = { ipBlocker };
