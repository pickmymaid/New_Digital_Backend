// IP helpers for Traffic & Security: client IP resolution, normalisation, CIDR math.
// KEEP IN SYNC: identical copy in Backend2/src/utils/traffic/ip.js (both services share MongoDB).
const net = require('net');

const V4_BITS = 32;
const V6_BITS = 128;
// Narrowest-allowed ranges: a wider block risks cutting off a whole carrier or country.
const MIN_PREFIX = { 4: 16, 6: 48 };

// Never blockable: private, loopback, link-local, CGNAT, multicast, reserved.
// Blocking these would hit our own proxies/load balancer, not a visitor.
const RESERVED_RANGES = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
  '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8',
];

class IpValueError extends Error {}

/** Strips IPv4-mapped IPv6 (::ffff:1.2.3.4), zone ids and brackets, then canonicalises. Returns null if not an IP. */
function normalizeIp(raw) {
  if (typeof raw !== 'string') return null;
  let ip = raw.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) ip = ip.slice(7);
  const version = net.isIP(ip);
  if (version === 4) return ip;
  if (version === 6) return bigIntToIp(ipToBigInt(ip, 6), 6);
  return null;
}

/** The visitor's IP as Express resolved it via `trust proxy` (see app.js), normalised. */
function getClientIp(req) {
  return normalizeIp(req.ip || req.socket?.remoteAddress || '') || null;
}

function ipToBigInt(ip, version) {
  if (version === 4) {
    return ip.split('.').reduce((acc, octet) => (acc << 8n) + BigInt(Number(octet)), 0n);
  }
  let [head, tail] = ip.includes('::') ? ip.split('::') : [ip, null];
  // An embedded IPv4 tail (e.g. ::ffff:1.2.3.4 or 64:ff9b::1.2.3.4) counts as two hextets.
  const expandV4 = (parts) =>
    parts.flatMap((p) => {
      if (!p.includes('.')) return [p];
      const n = ipToBigInt(p, 4);
      return [(n >> 16n).toString(16), (n & 0xffffn).toString(16)];
    });
  const headParts = head ? expandV4(head.split(':')) : [];
  const tailParts = tail ? expandV4(tail.split(':')) : [];
  const missing = tail === null ? 0 : 8 - headParts.length - tailParts.length;
  const parts = [...headParts, ...Array(missing).fill('0'), ...tailParts];
  return parts.reduce((acc, h) => (acc << 16n) + BigInt(parseInt(h || '0', 16)), 0n);
}

/** RFC 5952 canonical text form for IPv6, dotted quad for IPv4. */
function bigIntToIp(n, version) {
  if (version === 4) {
    return [24n, 16n, 8n, 0n].map((s) => Number((n >> s) & 0xffn)).join('.');
  }
  const hextets = [];
  for (let s = 112n; s >= 0n; s -= 16n) hextets.push(Number((n >> s) & 0xffffn));
  // Compress the longest run (2+) of zero hextets.
  let best = { start: -1, len: 0 };
  for (let i = 0; i < 8; ) {
    if (hextets[i] !== 0) { i += 1; continue; }
    let j = i;
    while (j < 8 && hextets[j] === 0) j += 1;
    if (j - i > best.len) best = { start: i, len: j - i };
    i = j;
  }
  const hex = hextets.map((h) => h.toString(16));
  if (best.len < 2) return hex.join(':');
  const left = hex.slice(0, best.start).join(':');
  const right = hex.slice(best.start + best.len).join(':');
  return `${left}::${right}`;
}

function rangeOf(networkBig, prefix, version) {
  const bits = BigInt(version === 4 ? V4_BITS : V6_BITS);
  const hostBits = bits - BigInt(prefix);
  const mask = ((1n << bits) - 1n) ^ ((1n << hostBits) - 1n);
  const start = networkBig & mask;
  const end = start | ((1n << hostBits) - 1n);
  return { start, end };
}

/**
 * Parses an admin-entered block value: a single IPv4/IPv6 address or a CIDR range.
 * Returns { value, kind: 'ip'|'cidr', version, network, prefix, start, end } with the
 * value canonicalised (host bits cleared: 94.200.12.34/24 -> 94.200.12.0/24).
 * Throws IpValueError with a user-facing message.
 */
function parseBlockValue(input, { enforceMinPrefix = true } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new IpValueError('Enter an IP address or CIDR range.');
  const raw = input.trim();
  const [addrPart, prefixPart, extra] = raw.split('/');
  if (extra !== undefined) throw new IpValueError(`"${raw}" is not a valid IP address or range.`);
  const addr = normalizeIp(addrPart);
  if (!addr) throw new IpValueError(`"${raw}" is not a valid IP address or range.`);
  const version = net.isIP(addr);
  const bits = version === 4 ? V4_BITS : V6_BITS;

  let prefix = bits;
  if (prefixPart !== undefined) {
    if (!/^\d{1,3}$/.test(prefixPart)) throw new IpValueError(`"${raw}" has an invalid prefix length.`);
    prefix = Number(prefixPart);
    if (prefix > bits) throw new IpValueError(`IPv${version} prefix length must be at most /${bits}.`);
  }
  if (enforceMinPrefix && prefix < MIN_PREFIX[version]) {
    throw new IpValueError(`Ranges wider than /${MIN_PREFIX[version]} are not allowed for IPv${version}: that could block a whole carrier.`);
  }

  const { start, end } = rangeOf(ipToBigInt(addr, version), prefix, version);
  const network = bigIntToIp(start, version);
  const kind = prefix === bits ? 'ip' : 'cidr';
  return { value: kind === 'ip' ? network : `${network}/${prefix}`, kind, version, network, prefix, start, end };
}

/** True when `ip` (normalised string) falls inside a parsed rule. */
function ruleContains(rule, ip) {
  const version = net.isIP(ip);
  if (!version || version !== rule.version) return false;
  const n = ipToBigInt(ip, version);
  return n >= rule.start && n <= rule.end;
}

/** Rebuilds a parsed rule from a stored IpBlock document (value + version). */
function ruleFromBlock(block) {
  return parseBlockValue(block.value, { enforceMinPrefix: false });
}

const reservedRules = RESERVED_RANGES.map((r) => parseBlockValue(r, { enforceMinPrefix: false }));

/** True when any part of the rule overlaps a private/reserved range. */
function overlapsReserved(rule) {
  return reservedRules.some((r) => r.version === rule.version && rule.start <= r.end && r.start <= rule.end);
}

function isPublicIp(ip) {
  const n = normalizeIp(ip);
  if (!n) return false;
  return !overlapsReserved(parseBlockValue(n, { enforceMinPrefix: false }));
}

/** Parses IP_BLOCK_ALLOWLIST (comma-separated IPs/CIDRs that may never be blocked). */
function parseAllowlist(envValue) {
  return String(envValue || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap((v) => {
      try {
        return [parseBlockValue(v, { enforceMinPrefix: false })];
      } catch {
        console.error(`IP_BLOCK_ALLOWLIST: ignoring invalid entry "${v}"`);
        return [];
      }
    });
}

/** Leading-text prefilter so CIDR lookups can use the `ip` index before exact matching in JS. */
function indexPrefixFor(rule) {
  if (rule.kind === 'ip') return null;
  if (rule.version === 4) {
    const octets = Math.floor(rule.prefix / 8);
    return `${rule.network.split('.').slice(0, octets).join('.')}.`;
  }
  // Canonical IPv6 text always starts with the full first hextet when the prefix covers it.
  const first = rule.network.split(':')[0];
  return rule.prefix >= 16 && first ? `${first}:` : null;
}

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

module.exports = {
  IpValueError,
  MIN_PREFIX,
  normalizeIp,
  getClientIp,
  parseBlockValue,
  ruleContains,
  ruleFromBlock,
  overlapsReserved,
  isPublicIp,
  parseAllowlist,
  indexPrefixFor,
  escapeRegex,
  ipToBigInt,
  bigIntToIp,
};
