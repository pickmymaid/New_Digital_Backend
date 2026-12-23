const express = require('express');
const c = require('../controllers/traffic.controller');
const { validateJwtToken } = require('../middleware/jwtValidator');
const { roleValidator } = require('../middleware/roleValidator');

// Traffic & Security admin APIs — Super Admin (SA) and Marketing, like the dashboard nav.
const trafficAccess = [validateJwtToken, roleValidator(['SA', 'Marketing'])];

/**
 * @openapi
 * components:
 *   parameters:
 *     TrafficFrom:
 *       in: query
 *       name: from
 *       schema: { type: string, format: date, example: '2026-11-22' }
 *       description: First UAE calendar day (inclusive). Defaults to 29 days before `to`.
 *     TrafficTo:
 *       in: query
 *       name: to
 *       schema: { type: string, format: date, example: '2026-12-21' }
 *       description: Last UAE calendar day (inclusive). Defaults to today. Max range 366 days.
 *     TrafficPage:
 *       in: query
 *       name: page
 *       schema: { type: integer, minimum: 1, default: 1 }
 *     TrafficLimit:
 *       in: query
 *       name: limit
 *       schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
 *     TrafficSearchIp:
 *       in: query
 *       name: search
 *       schema: { type: string }
 *       description: IP prefix, e.g. `94.200.` or a full address.
 */

const traffic = express.Router();
traffic.use(trafficAccess);

/**
 * @openapi
 * /api/v1/admin/traffic/overview:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: Traffic overview — totals, daily chart, channels, recent admin actions
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ $ref: '#/components/parameters/TrafficFrom' }, { $ref: '#/components/parameters/TrafficTo' }]
 *     responses:
 *       200: { description: 'data: { totals, daily[], channels[], recentActions[] }' }
 *       401: { description: Missing token or not a Super Admin }
 */
traffic.get('/overview', c.getOverview);

/**
 * @openapi
 * /api/v1/admin/traffic/my-ip:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: The IP the backend sees for the calling admin (checks the real-IP setup)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: 'data: { ip }. A 10.x/172.x value means the load balancer is not passing client IPs.' }
 */
traffic.get('/my-ip', c.getMyIp);

/**
 * @openapi
 * /api/v1/admin/traffic/sources:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: Sessions grouped by channel / source / medium
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - in: query
 *         name: channel
 *         schema: { type: string, enum: [Google Ads, Paid Other, Campaign, Organic Search, Social, Referral, Direct] }
 *     responses:
 *       200: { description: 'data: { items: [{ channel, source, medium, sessions, uniqueIps, uniqueVisitors, registrations, conversionRate, lastSeen }] }' }
 */
traffic.get('/sources', c.getSources);

/**
 * @openapi
 * /api/v1/admin/traffic/sources/ips:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: IPs behind one channel + source (paginated)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - { in: query, name: channel, required: true, schema: { type: string } }
 *       - { in: query, name: source, required: true, schema: { type: string } }
 *       - $ref: '#/components/parameters/TrafficSearchIp'
 *       - $ref: '#/components/parameters/TrafficPage'
 *       - $ref: '#/components/parameters/TrafficLimit'
 *     responses:
 *       200: { description: 'data: { items: [{ ip, clicks, sessions, uniqueVisitors, keywords, devices, networks, campaigns, registered, customers, firstSeen, lastSeen, blocked }], total, page, totalPages }' }
 */
traffic.get('/sources/ips', c.getSourceIps);

/**
 * @openapi
 * /api/v1/admin/traffic/campaigns:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: Campaigns (Google Ads by default) with clicks, IPs, registrations and conversion
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - { in: query, name: channel, schema: { type: string, default: Google Ads, description: 'A channel name or "all"' } }
 *       - { in: query, name: network, schema: { type: string, enum: [g, s, d, ytv, vp, x] } }
 *       - { in: query, name: device, schema: { type: string, enum: [mobile, desktop, tablet] } }
 *     responses:
 *       200: { description: 'data: { items: [{ campaignId, campaignName, channel, source, medium, clicks, sessions, uniqueIps, uniqueVisitors, registrations, conversionRate, lastSeen }] }' }
 */
traffic.get('/campaigns', c.getCampaigns);

/**
 * @openapi
 * /api/v1/admin/traffic/campaigns/{campaignId}/ips:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: IPs one campaign brought in (paginated). Use "(not set)" for ad clicks without a campaign id.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: campaignId, required: true, schema: { type: string } }
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - $ref: '#/components/parameters/TrafficSearchIp'
 *       - $ref: '#/components/parameters/TrafficPage'
 *       - $ref: '#/components/parameters/TrafficLimit'
 *     responses:
 *       200: { description: Same row shape as /sources/ips }
 */
traffic.get('/campaigns/:campaignId/ips', c.getCampaignIps);

/**
 * @openapi
 * /api/v1/admin/traffic/ads/suspicious-ips:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: IPs whose Google Ads clicks look invalid, scored 0–100 with reasons
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - { in: query, name: level, schema: { type: string, enum: [high, medium, low], default: medium }, description: Minimum risk level }
 *       - $ref: '#/components/parameters/TrafficSearchIp'
 *       - $ref: '#/components/parameters/TrafficPage'
 *       - $ref: '#/components/parameters/TrafficLimit'
 *     responses:
 *       200: { description: 'data: { items: [{ ip, score, level, reasons, clicks, botClicks, maxClicksPerHour, uniqueVisitors, campaignNames, registered, blocked, lastSeen }], total, page, totalPages, summary: { high, medium, low, suspiciousClicks }, thresholds }' }
 */
traffic.get('/ads/suspicious-ips', c.getSuspiciousAdIps);

/**
 * @openapi
 * /api/v1/admin/traffic/ads/exclusions:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: Google Ads IP exclusion list built from active blocks (and optionally high-risk IPs)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - { in: query, name: include, schema: { type: string, enum: [blocked, blocked+high], default: blocked } }
 *       - { in: query, name: format, schema: { type: string, enum: [json, txt] }, description: txt downloads a plain-text file }
 *     responses:
 *       200: { description: 'data: { entries[], count, total, limit: 500, sources: { blocked, suspicious }, notes[], warning? }' }
 */
traffic.get('/ads/exclusions', c.getAdsExclusions);

/**
 * @openapi
 * /api/v1/admin/traffic/visitors:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: One row per browser (first-party visitor id) seen in the range
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - { in: query, name: search, schema: { type: string }, description: IP prefix, visitor id or customer id }
 *       - { in: query, name: device, schema: { type: string, enum: [mobile, desktop, tablet] } }
 *       - { in: query, name: channel, schema: { type: string }, description: Latest source channel }
 *       - { in: query, name: registered, schema: { type: string, enum: ['true', 'false'] } }
 *       - $ref: '#/components/parameters/TrafficPage'
 *       - $ref: '#/components/parameters/TrafficLimit'
 *     responses:
 *       200: { description: 'data: { items: [{ visitorId, lastIp, ips, firstSeen, lastSeen, visitCount, pageViews, device, browser, os, firstChannel, lastChannel, firstLanding, customerId, blocked }], total, page, totalPages }' }
 */
traffic.get('/visitors', c.getVisitors);

/**
 * @openapi
 * /api/v1/admin/traffic/ip/{ip}:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: Everything known about one IP — sessions, campaigns, registrations, logins, blocks, activity
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: ip, required: true, schema: { type: string, example: 94.200.12.34 } }]
 *     responses:
 *       200: { description: 'data: { ip, summary, sessions[], registrations[], blocks[], logs[] }' }
 *       400: { description: Not a valid IP }
 */
traffic.get('/ip/:ip', c.getIpDetail);

/**
 * @openapi
 * /api/v1/admin/traffic/registrations:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: New customers with registration IP, source, campaign and same-IP flags
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - { in: query, name: search, schema: { type: string }, description: Name, email, IP or customer id }
 *       - { in: query, name: channel, schema: { type: string } }
 *       - { in: query, name: flagged, schema: { type: string, enum: ['true'] } }
 *       - { in: query, name: reviewStatus, schema: { type: string, enum: [none, pending, reviewed, suspicious] } }
 *       - $ref: '#/components/parameters/TrafficPage'
 *       - $ref: '#/components/parameters/TrafficLimit'
 *     responses:
 *       200: { description: 'data: { items: [{ _id, customerId, customer, email, ip, ipBlocked, channel, source, medium, campaignId, campaignName, keyword, firstTouch, device, browser, sameIpCount30d, flagged, reviewStatus, reviewNote, createdAt }], total, page, totalPages }' }
 */
traffic.get('/registrations', c.getRegistrations);

/**
 * @openapi
 * /api/v1/admin/traffic/registrations/{id}/review:
 *   patch:
 *     tags: [Traffic & Security]
 *     summary: Record the outcome of reviewing a flagged registration
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reviewStatus]
 *             properties:
 *               reviewStatus: { type: string, enum: [reviewed, suspicious, pending] }
 *               reviewNote: { type: string, maxLength: 1000 }
 *     responses:
 *       200: { description: Updated registration }
 *       404: { description: Registration not found }
 */
traffic.patch('/registrations/:id/review', c.reviewRegistration);

/**
 * @openapi
 * /api/v1/admin/traffic/campaign-map:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: Named campaigns plus campaign ids seen without a name
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: 'data: { items: [{ campaignId, name, notes, updatedAt }], unmapped: [{ campaignId, sessions, lastSeen }] }' }
 *   put:
 *     tags: [Traffic & Security]
 *     summary: Create or rename a campaign id → name mapping
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [campaignId, name]
 *             properties:
 *               campaignId: { type: string, example: '21934567890' }
 *               name: { type: string, maxLength: 200, example: 'Dubai maids — Search' }
 *               notes: { type: string, maxLength: 500 }
 *     responses:
 *       200: { description: Saved mapping }
 */
traffic.get('/campaign-map', c.getCampaignMap);
traffic.put('/campaign-map', c.saveCampaignName);

/**
 * @openapi
 * /api/v1/admin/traffic/campaign-map/{campaignId}:
 *   delete:
 *     tags: [Traffic & Security]
 *     summary: Remove a campaign name (reports show the raw id again)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: campaignId, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Removed }
 *       404: { description: No name saved for this id }
 */
traffic.delete('/campaign-map/:campaignId', c.deleteCampaignName);

/**
 * @openapi
 * /api/v1/admin/traffic/export/{report}:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: Download a report as CSV with the same filters as its page (max 50,000 rows, audit-logged)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: report
 *         required: true
 *         schema: { type: string, enum: [campaigns, campaign-ips, sources, suspicious-ips, visitors, registrations, blocked-ips, audit] }
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *     responses:
 *       200:
 *         description: CSV file
 *         content: { text/csv: { schema: { type: string } } }
 */
traffic.get('/export/:report', c.exportCsv);

const ipBlocks = express.Router();
ipBlocks.use(trafficAccess);

/**
 * @openapi
 * /api/v1/admin/ip-blocks:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: List IP blocks
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [active, expired, unblocked, all], default: active } }
 *       - { in: query, name: search, schema: { type: string }, description: IP, range or reason }
 *       - $ref: '#/components/parameters/TrafficPage'
 *       - $ref: '#/components/parameters/TrafficLimit'
 *     responses:
 *       200: { description: 'data: { items: [{ _id, value, kind, version, status, mode, expiresAt, reason, createdBy, createdAt, unblockedAt, unblockReason }], total, page, totalPages, activeCount }' }
 *   post:
 *     tags: [Traffic & Security]
 *     summary: Block an IP or CIDR range (call /preview first)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [value, reason, mode]
 *             properties:
 *               value: { type: string, example: 94.200.12.34, description: 'IPv4/IPv6 or CIDR (no wider than /16 IPv4, /48 IPv6)' }
 *               reason: { type: string, minLength: 3, maxLength: 500 }
 *               mode: { type: string, enum: [temporary, permanent] }
 *               expiresAt: { type: string, format: date-time, description: Required for temporary (max 366 days ahead) }
 *     responses:
 *       201: { description: Blocked. Applies on every server within about a minute. }
 *       400: { description: Invalid, private/reserved or allowlisted value }
 *       409: { description: Already blocked }
 */
ipBlocks.get('/', c.listIpBlocks);
ipBlocks.post('/', c.createIpBlock);

/**
 * @openapi
 * /api/v1/admin/ip-blocks/preview:
 *   post:
 *     tags: [Traffic & Security]
 *     summary: Impact check — visitors and registered customers a block would affect (last 30 days)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [value], properties: { value: { type: string, example: 94.200.12.0/24 } } }
 *     responses:
 *       200: { description: 'data: { value, kind, version, matchedIps, recentVisitors, registeredCustomers, customers[], alreadyBlocked, includesYourIp }' }
 *       400: { description: Invalid value }
 */
ipBlocks.post('/preview', c.previewIpBlock);

/**
 * @openapi
 * /api/v1/admin/ip-blocks/{id}/unblock:
 *   patch:
 *     tags: [Traffic & Security]
 *     summary: Lift an active block
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { reason: { type: string, maxLength: 500 } } }
 *     responses:
 *       200: { description: Unblocked }
 *       404: { description: Block not found }
 *       409: { description: Block already expired or unblocked }
 */
ipBlocks.patch('/:id/unblock', c.unblockIp);

const auditLogs = express.Router();
auditLogs.use(trafficAccess);

/**
 * @openapi
 * /api/v1/admin/audit-logs:
 *   get:
 *     tags: [Traffic & Security]
 *     summary: Admin audit log (blocks, unblocks, reviews, campaign names, exports)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - $ref: '#/components/parameters/TrafficFrom'
 *       - $ref: '#/components/parameters/TrafficTo'
 *       - { in: query, name: action, schema: { type: string, enum: [ip.block, ip.unblock, registration.review, campaign.map, campaign.unmap, report.export] } }
 *       - { in: query, name: search, schema: { type: string }, description: Target, admin or reason }
 *       - $ref: '#/components/parameters/TrafficPage'
 *       - $ref: '#/components/parameters/TrafficLimit'
 *     responses:
 *       200: { description: 'data: { items: [{ createdAt, adminId, adminEmail, adminRole, action, target, reason, meta, ip }], total, page, totalPages }' }
 */
auditLogs.get('/', c.getAuditLogs);

module.exports = { trafficRoutes: traffic, ipBlockRoutes: ipBlocks, auditLogRoutes: auditLogs };
