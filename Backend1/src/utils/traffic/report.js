// Pure helpers for the Traffic & Security reports: date ranges, paging, CSV, click-fraud scoring.
const moment = require('moment-timezone');
const { HttpError } = require('../httpError');

const TIMEZONE = 'Asia/Dubai'; // report days are UAE calendar days
const MAX_RANGE_DAYS = 366;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** ?from=YYYY-MM-DD&to=YYYY-MM-DD (UAE days, inclusive). Defaults to the last 30 days. */
function parseRange(query = {}) {
  const today = moment.tz(TIMEZONE).startOf('day');
  const toDay = query.to ? moment.tz(String(query.to), 'YYYY-MM-DD', true, TIMEZONE) : today.clone();
  const fromDay = query.from ? moment.tz(String(query.from), 'YYYY-MM-DD', true, TIMEZONE) : toDay.clone().subtract(29, 'days');
  if ((query.from && !DAY_RE.test(String(query.from))) || (query.to && !DAY_RE.test(String(query.to))) || !fromDay.isValid() || !toDay.isValid()) {
    throw new HttpError('BAD_REQUEST', 'from and to must be dates in YYYY-MM-DD format.');
  }
  if (fromDay.isAfter(toDay)) throw new HttpError('BAD_REQUEST', '"from" must be on or before "to".');
  if (toDay.diff(fromDay, 'days') + 1 > MAX_RANGE_DAYS) throw new HttpError('BAD_REQUEST', `The date range can be at most ${MAX_RANGE_DAYS} days.`);
  return {
    from: fromDay.clone().startOf('day').toDate(),
    to: toDay.clone().endOf('day').toDate(),
    fromDay: fromDay.format('YYYY-MM-DD'),
    toDay: toDay.format('YYYY-MM-DD'),
  };
}

/** Every UAE day in the range, for zero-filled charts. */
function daysInRange(range) {
  const days = [];
  const cursor = moment.tz(range.fromDay, TIMEZONE);
  const end = moment.tz(range.toDay, TIMEZONE);
  while (!cursor.isAfter(end)) {
    days.push(cursor.format('YYYY-MM-DD'));
    cursor.add(1, 'day');
  }
  return days;
}

function parsePaging(query = {}, { defaultLimit = 25, maxLimit = 100 } = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

const paged = (items, total, { page, limit }) => ({ items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 10000) / 100 : 0);

/** CSV with formula-injection protection: referrers, keywords and names are visitor-controlled. */
function toCsv(columns, rows) {
  const cell = (value) => {
    if (value === null || value === undefined) return '';
    let s = value instanceof Date ? value.toISOString() : Array.isArray(value) ? value.join('; ') : String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.map((c) => cell(c.header)).join(',')];
  for (const row of rows) lines.push(columns.map((c) => cell(typeof c.value === 'function' ? c.value(row) : row[c.key])).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`; // BOM so Excel reads UTF-8
}

const SUSPICIOUS_THRESHOLDS = { minClicks: 3, burstPerHour: 3, minVisitors: 3, minCampaigns: 2 };
const LEVELS = { high: 60, medium: 35, low: 15 };

/**
 * Scores one IP's Google Ads clicks for invalid-click signals. Higher = more suspicious.
 * stats: { clicks, maxClicksPerHour, uniqueVisitors, campaigns, botClicks, bounces, registered }
 * Returns { score, level: 'high'|'medium'|'low'|null, reasons[] }.
 */
function scoreAdIp(stats, t = SUSPICIOUS_THRESHOLDS) {
  const reasons = [];
  let score = 0;
  if (stats.clicks >= t.minClicks) {
    score += 15 + Math.min(25, (stats.clicks - t.minClicks) * 5);
    reasons.push(`${stats.clicks} ad clicks${stats.registered ? '' : ' without registering'}`);
  }
  if (stats.maxClicksPerHour >= t.burstPerHour) {
    score += 25;
    reasons.push(`${stats.maxClicksPerHour} ad clicks within one hour`);
  }
  if (stats.uniqueVisitors >= t.minVisitors) {
    score += 20;
    reasons.push(`${stats.uniqueVisitors} different browsers (cookies cleared or several devices)`);
  }
  if (stats.campaigns >= t.minCampaigns) {
    score += 10;
    reasons.push(`clicked ads from ${stats.campaigns} campaigns`);
  }
  if (stats.botClicks > 0) {
    score += 40;
    reasons.push(`${stats.botClicks} click(s) from an automated browser`);
  }
  if (stats.clicks >= 2 && stats.bounces === stats.clicks) {
    score += 10;
    reasons.push('left after one page on every click');
  }
  if (stats.registered && score > 0) {
    score = Math.round(score / 2);
    reasons.push('a registered customer uses this IP (score halved)');
  }
  score = Math.min(100, score);
  const level = score >= LEVELS.high ? 'high' : score >= LEVELS.medium ? 'medium' : score >= LEVELS.low ? 'low' : null;
  return { score, level, reasons };
}

/** ?level=high → high only; medium → medium+high; low → every flagged IP. */
const levelAtLeast = (level, min) => {
  const order = { low: 1, medium: 2, high: 3 };
  return Boolean(level) && order[level] >= (order[min] || 1);
};

module.exports = {
  TIMEZONE,
  parseRange,
  daysInRange,
  parsePaging,
  paged,
  pct,
  toCsv,
  scoreAdIp,
  levelAtLeast,
  SUSPICIOUS_THRESHOLDS,
};
