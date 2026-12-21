// In-memory copy of the active IP blocks, refreshed from MongoDB every minute.
// Every request checks this list (no DB hit). A change made in the admin panel applies at once
// on the pod that handled it and on every other pod/service within REFRESH_MS.
// KEEP IN SYNC: identical copy in Backend2/src/utils/traffic/ipBlockCache.js.
const net = require('net');
const { IpBlockModel, blockStatusFilter } = require('../../models/traffic/traffic.models');
const { parseAllowlist, ruleContains } = require('./ip');

const REFRESH_MS = 60 * 1000;

let blockList = new net.BlockList();
let activeCount = 0;
let timer = null;
const allowlist = parseAllowlist(process.env.IP_BLOCK_ALLOWLIST);

async function refreshIpBlocks() {
  const rows = await IpBlockModel.find(blockStatusFilter('active'), { network: 1, prefix: 1, version: 1, kind: 1 }).lean();
  const next = new net.BlockList();
  for (const row of rows) {
    const type = row.version === 6 ? 'ipv6' : 'ipv4';
    try {
      if (row.kind === 'ip') next.addAddress(row.network, type);
      else next.addSubnet(row.network, row.prefix, type);
    } catch (error) {
      console.error(`Skipping invalid IP block ${row._id}:`, error.message);
    }
  }
  blockList = next;
  activeCount = rows.length;
  return activeCount;
}

/** Loads the list now and keeps it fresh. Keeps the last good list if MongoDB is unreachable. */
function startIpBlockCache() {
  if (timer) return;
  const run = () => refreshIpBlocks().catch((error) => console.error('IP block refresh failed:', error.message));
  run();
  timer = setInterval(run, REFRESH_MS);
  timer.unref?.();
}

function stopIpBlockCache() {
  if (timer) clearInterval(timer);
  timer = null;
}

const isAllowlisted = (ip) => allowlist.some((rule) => ruleContains(rule, ip));

/** True when the (normalised) IP is under an active block and not allowlisted. */
function isIpBlocked(ip) {
  const version = ip ? net.isIP(ip) : 0;
  if (!version || activeCount === 0) return false;
  if (!blockList.check(ip, version === 6 ? 'ipv6' : 'ipv4')) return false;
  return !isAllowlisted(ip);
}

module.exports = { startIpBlockCache, stopIpBlockCache, refreshIpBlocks, isIpBlocked, isAllowlisted, allowlist, REFRESH_MS };
