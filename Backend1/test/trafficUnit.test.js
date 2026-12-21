// Pure-function tests for Traffic & Security (no DB).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ip = require('../src/utils/traffic/ip');
const { classifyTraffic, parseUserAgent, cleanParams } = require('../src/utils/traffic/attribution');
const { scoreAdIp, toCsv, parseRange, levelAtLeast } = require('../src/utils/traffic/report');

test('normalizeIp canonicalises IPv4, IPv4-mapped IPv6 and IPv6', () => {
  assert.equal(ip.normalizeIp(' 94.200.12.34 '), '94.200.12.34');
  assert.equal(ip.normalizeIp('::ffff:94.200.12.34'), '94.200.12.34');
  assert.equal(ip.normalizeIp('2001:0DB8:0000:0000:0000:0000:0000:0001'), '2001:db8::1');
  assert.equal(ip.normalizeIp('[2001:db8::1]'), '2001:db8::1');
  assert.equal(ip.normalizeIp('not-an-ip'), null);
  assert.equal(ip.normalizeIp('999.1.1.1'), null);
});

test('parseBlockValue clears host bits and enforces the minimum prefix', () => {
  const r = ip.parseBlockValue('94.200.12.34/24');
  assert.equal(r.value, '94.200.12.0/24');
  assert.equal(r.kind, 'cidr');
  assert.equal(ip.parseBlockValue('94.200.12.34/32').kind, 'ip');
  assert.equal(ip.parseBlockValue('2001:db8:1:2::5/48').value, '2001:db8:1::/48');
  assert.throws(() => ip.parseBlockValue('94.0.0.0/8'), ip.IpValueError);
  assert.throws(() => ip.parseBlockValue('2001:db8::/32'), ip.IpValueError);
  assert.throws(() => ip.parseBlockValue('1.2.3.4/33'), ip.IpValueError);
  assert.throws(() => ip.parseBlockValue('1.2.3'), ip.IpValueError);
});

test('ruleContains and reserved-range detection', () => {
  const rule = ip.parseBlockValue('94.200.12.0/23');
  assert.ok(ip.ruleContains(rule, '94.200.13.255'));
  assert.ok(!ip.ruleContains(rule, '94.200.14.0'));
  assert.ok(!ip.ruleContains(rule, '2001:db8::1'));
  assert.ok(ip.overlapsReserved(ip.parseBlockValue('10.0.0.5')));
  assert.ok(ip.overlapsReserved(ip.parseBlockValue('192.168.1.0/24')));
  assert.ok(ip.overlapsReserved(ip.parseBlockValue('::1')));
  assert.ok(!ip.overlapsReserved(ip.parseBlockValue('94.200.12.34')));
  assert.equal(ip.indexPrefixFor(ip.parseBlockValue('94.200.12.0/20')), '94.200.');
  assert.equal(ip.indexPrefixFor(ip.parseBlockValue('2001:db8::/48')), '2001:');
});

test('classifyTraffic: Google Ads click ids win and carry campaign details', () => {
  const r = classifyTraffic({
    params: { gclid: 'abc', utm_campaign: '2193', utm_term: 'maid dubai', pmm_network: 'g', pmm_device: 'm', pmm_adgroup: '77' },
    referrer: 'https://www.google.com/',
  });
  assert.equal(r.channel, 'Google Ads');
  assert.equal(r.isAdClick, true);
  assert.equal(r.source, 'google');
  assert.equal(r.medium, 'cpc');
  assert.equal(r.campaignId, '2193');
  assert.equal(r.keyword, 'maid dubai');
  assert.equal(r.network, 'g');
});

test('classifyTraffic: paid, campaign, organic, social, referral, direct', () => {
  assert.equal(classifyTraffic({ params: { utm_source: 'google', utm_medium: 'cpc' } }).channel, 'Google Ads');
  assert.equal(classifyTraffic({ params: { utm_source: 'google', utm_medium: 'cpc' } }).isAdClick, false);
  assert.equal(classifyTraffic({ params: { utm_source: 'facebook', utm_medium: 'paid_social' } }).channel, 'Paid Other');
  assert.equal(classifyTraffic({ params: { utm_source: 'newsletter', utm_campaign: 'dec' } }).channel, 'Campaign');
  assert.equal(classifyTraffic({ referrer: 'https://www.google.ae/' }).channel, 'Organic Search');
  assert.equal(classifyTraffic({ referrer: 'https://l.facebook.com/x' }).source, 'facebook');
  assert.equal(classifyTraffic({ referrer: 'https://blog.example.org/post' }).channel, 'Referral');
  assert.equal(classifyTraffic({}).channel, 'Direct');
});

test('cleanParams keeps only known keys, trimmed and capped', () => {
  const out = cleanParams({ gclid: ` ${'x'.repeat(300)} `, evil: '1', utm_source: '' });
  assert.deepEqual(Object.keys(out), ['gclid']);
  assert.equal(out.gclid.length, 256);
});

test('parseUserAgent detects device, browser, OS and bots', () => {
  const iphone = parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  assert.deepEqual(iphone, { device: 'mobile', browser: 'Safari', os: 'iOS', isBot: false });
  const chrome = parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36');
  assert.equal(chrome.browser, 'Chrome');
  assert.equal(chrome.device, 'desktop');
  assert.equal(parseUserAgent('Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/120.0').isBot, true);
  assert.equal(parseUserAgent('').isBot, true);
});

test('scoreAdIp: repeat clicks + burst + cleared cookies = high; registered halves', () => {
  const stats = { clicks: 8, maxClicksPerHour: 5, uniqueVisitors: 4, campaigns: 1, botClicks: 0, bounces: 8, registered: false };
  const high = scoreAdIp(stats);
  assert.equal(high.level, 'high');
  assert.ok(high.reasons.some((r) => r.includes('within one hour')));
  const reg = scoreAdIp({ ...stats, registered: true });
  assert.ok(reg.score < high.score);
  assert.equal(scoreAdIp({ clicks: 2, maxClicksPerHour: 1, uniqueVisitors: 1, campaigns: 1, botClicks: 0, bounces: 0 }).level, null);
  assert.equal(scoreAdIp({ clicks: 1, maxClicksPerHour: 1, uniqueVisitors: 1, campaigns: 1, botClicks: 1, bounces: 0 }).level, 'medium');
  assert.ok(levelAtLeast('high', 'medium'));
  assert.ok(!levelAtLeast('low', 'medium'));
});

test('toCsv escapes quotes/commas and neutralises spreadsheet formulas', () => {
  const csv = toCsv([{ header: 'A', key: 'a' }, { header: 'B', value: (r) => r.b }], [{ a: '=HYPERLINK("x")', b: 'x, "y"' }]);
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
  assert.ok(csv.includes('"x, ""y"""'));
});

test('parseRange validates days and caps the range', () => {
  const r = parseRange({ from: '2026-12-01', to: '2026-12-21' });
  assert.equal(r.fromDay, '2026-12-01');
  assert.equal(r.from.toISOString(), '2026-11-30T20:00:00.000Z'); // midnight in Dubai (UTC+4)
  assert.throws(() => parseRange({ from: '2026-12-22', to: '2026-12-21' }));
  assert.throws(() => parseRange({ from: '2024-01-01', to: '2026-12-21' }));
  assert.throws(() => parseRange({ from: 'yesterday' }));
});

test('Google Ads exclusion entries use wildcards for IPv4 ranges', () => {
  const { exclusionEntries } = require('../src/services/traffic.service');
  assert.deepEqual(exclusionEntries(ip.parseBlockValue('94.200.12.34')).entries, ['94.200.12.34']);
  assert.deepEqual(exclusionEntries(ip.parseBlockValue('94.200.12.0/24')).entries, ['94.200.12.*']);
  assert.deepEqual(exclusionEntries(ip.parseBlockValue('94.200.0.0/16')).entries, ['94.200.*.*']);
  assert.deepEqual(exclusionEntries(ip.parseBlockValue('94.200.12.0/23')).entries, ['94.200.12.*', '94.200.13.*']);
  assert.equal(exclusionEntries(ip.parseBlockValue('94.200.12.16/30')).entries.length, 4);
});

test('files shared with Backend2 are identical (both services share MongoDB)', (t) => {
  const shared = [
    'src/utils/traffic/ip.js',
    'src/utils/traffic/attribution.js',
    'src/utils/traffic/ipBlockCache.js',
    'src/models/traffic/traffic.models.js',
    'src/middleware/ipBlocker.js',
    'src/services/trafficCapture.service.js',
  ];
  const root = path.join(__dirname, '..', '..');
  if (!fs.existsSync(path.join(root, 'Backend2'))) return t.skip('Backend2 not checked out');
  for (const file of shared) {
    const a = fs.readFileSync(path.join(root, 'Backend1', file), 'utf8');
    const b = fs.readFileSync(path.join(root, 'Backend2', file), 'utf8');
    assert.equal(a, b, `${file} differs between Backend1 and Backend2`);
  }
});
