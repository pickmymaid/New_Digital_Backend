// Traffic-source classification and user-agent parsing for Traffic & Security.
// KEEP IN SYNC: identical copy in Backend2/src/utils/traffic/attribution.js.

const CHANNELS = ['Google Ads', 'Paid Other', 'Campaign', 'Organic Search', 'Social', 'Referral', 'Direct'];

// Query parameters the website forwards (pick_frontend/pmm/src/lib/tracking/attribution.ts).
const ATTRIBUTION_PARAMS = [
  'gclid', 'gbraid', 'wbraid',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'pmm_adgroup', 'pmm_match', 'pmm_network', 'pmm_device',
];
const MAX_PARAM_LENGTH = 256;

const PAID_MEDIUM = /^(cpc|ppc|paid|paid[-_ ]?search|sem|cpm|cpv|display|banner|paid[-_ ]?social)$/i;
const GOOGLE_SOURCE = /(^|\W)(google|adwords|gads)(\W|$)/i;

const SEARCH_ENGINES = [
  [/(^|\.)google\.[a-z.]+$/, 'google'],
  [/(^|\.)bing\.com$/, 'bing'],
  [/(^|\.)yahoo\.[a-z.]+$/, 'yahoo'],
  [/(^|\.)duckduckgo\.com$/, 'duckduckgo'],
  [/(^|\.)yandex\.[a-z.]+$/, 'yandex'],
  [/(^|\.)baidu\.com$/, 'baidu'],
  [/(^|\.)ecosia\.org$/, 'ecosia'],
  [/(^|\.)search\.brave\.com$/, 'brave'],
];

const SOCIAL_SITES = [
  [/(^|\.)(facebook\.com|fb\.com|fb\.me)$/, 'facebook'],
  [/(^|\.)instagram\.com$/, 'instagram'],
  [/(^|\.)(t\.co|twitter\.com|x\.com)$/, 'x'],
  [/(^|\.)(linkedin\.com|lnkd\.in)$/, 'linkedin'],
  [/(^|\.)(youtube\.com|youtu\.be)$/, 'youtube'],
  [/(^|\.)tiktok\.com$/, 'tiktok'],
  [/(^|\.)pinterest\.[a-z.]+$/, 'pinterest'],
  [/(^|\.)reddit\.com$/, 'reddit'],
  [/(^|\.)(whatsapp\.com|wa\.me)$/, 'whatsapp'],
  [/(^|\.)snapchat\.com$/, 'snapchat'],
  [/(^|\.)(t\.me|telegram\.org)$/, 'telegram'],
  [/(^|\.)threads\.net$/, 'threads'],
];

const clip = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);

/** Keeps only known attribution params, trimmed and length-capped. */
function cleanParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return {};
  const out = {};
  for (const key of ATTRIBUTION_PARAMS) {
    const v = clip(params[key], MAX_PARAM_LENGTH);
    if (v) out[key] = v;
  }
  return out;
}

function hostOf(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

const matchHost = (host, table) => table.find(([re]) => re.test(host))?.[1];

/**
 * Classifies one arrival (landing-page query params + external referrer) into a channel.
 * Google Ads = an ad click id (gclid/gbraid/wbraid) or a paid medium from a Google source.
 * `isAdClick` is true only with a click id: that is what Google bills for.
 */
function classifyTraffic({ params, referrer } = {}) {
  const p = cleanParams(params);
  const refHost = hostOf(referrer);
  const clickId = p.gclid || p.gbraid || p.wbraid;
  const base = {
    campaignId: p.utm_campaign || null,
    keyword: p.utm_term || null,
    content: p.utm_content || null,
    adGroup: p.pmm_adgroup || null,
    matchType: p.pmm_match || null,
    network: p.pmm_network || null,
    adDevice: p.pmm_device || null,
    gclid: p.gclid || null,
    gbraid: p.gbraid || null,
    wbraid: p.wbraid || null,
    isAdClick: Boolean(clickId),
    referrerHost: refHost || null,
  };

  if (clickId) {
    return { ...base, channel: 'Google Ads', source: p.utm_source || 'google', medium: p.utm_medium || 'cpc' };
  }
  if (p.utm_medium && PAID_MEDIUM.test(p.utm_medium)) {
    const source = p.utm_source || refHost || '(not set)';
    return { ...base, channel: GOOGLE_SOURCE.test(source) ? 'Google Ads' : 'Paid Other', source, medium: p.utm_medium };
  }
  if (p.utm_source || p.utm_campaign || p.utm_medium) {
    return { ...base, channel: 'Campaign', source: p.utm_source || refHost || '(not set)', medium: p.utm_medium || '(not set)' };
  }
  if (refHost) {
    const engine = matchHost(refHost, SEARCH_ENGINES);
    if (engine) return { ...base, channel: 'Organic Search', source: engine, medium: 'organic' };
    const social = matchHost(refHost, SOCIAL_SITES);
    if (social) return { ...base, channel: 'Social', source: social, medium: 'social' };
    return { ...base, channel: 'Referral', source: refHost, medium: 'referral' };
  }
  return { ...base, channel: 'Direct', source: '(direct)', medium: '(none)' };
}

const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|python-requests|python-urllib|curl\/|wget|httpclient|okhttp|go-http-client|java\/|phantomjs|selenium|puppeteer|playwright|scrapy|axios\/|node-fetch|facebookexternalhit|preview/i;

/** Small, dependency-free UA parser: enough for device/browser/os breakdowns and bot flags. */
function parseUserAgent(ua) {
  const s = typeof ua === 'string' ? ua.slice(0, 512) : '';
  const isBot = !s || BOT_UA.test(s);

  let device = 'desktop';
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(s)) device = 'tablet';
  else if (/Mobi|iPhone|iPod|Android|Windows Phone|IEMobile|Opera Mini/i.test(s)) device = 'mobile';

  let browser = 'Other';
  if (/Edg(A|iOS)?\//.test(s)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(s)) browser = 'Opera';
  else if (/SamsungBrowser\//.test(s)) browser = 'Samsung Internet';
  else if (/(Chrome|CriOS)\//.test(s)) browser = 'Chrome';
  else if (/(Firefox|FxiOS)\//.test(s)) browser = 'Firefox';
  else if (/Safari\//.test(s)) browser = 'Safari';

  let os = 'Other';
  if (/Windows NT/.test(s)) os = 'Windows';
  else if (/Android/.test(s)) os = 'Android';
  else if (/iPhone|iPad|iPod/.test(s)) os = 'iOS';
  else if (/CrOS/.test(s)) os = 'ChromeOS';
  else if (/Mac OS X|Macintosh/.test(s)) os = 'macOS';
  else if (/Linux/.test(s)) os = 'Linux';

  return { device, browser, os, isBot };
}

const VALID_VISITOR_ID = /^[A-Za-z0-9-]{8,64}$/;
const VALID_SESSION_ID = /^[A-Za-z0-9_-]{8,80}$/;

module.exports = {
  CHANNELS,
  ATTRIBUTION_PARAMS,
  cleanParams,
  classifyTraffic,
  parseUserAgent,
  hostOf,
  clip,
  VALID_VISITOR_ID,
  VALID_SESSION_ID,
};
