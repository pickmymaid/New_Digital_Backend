const express = require('express');
const { emailClickCapture, getCategoryAnalyticsDataController, saveCategoryForAnalyticsController } = require('../controllers/analytics.controllers');
const { recordVisit } = require('../controllers/traffic.controller');
const { validateJwtToken } = require('../middleware/jwtValidator');
const { roleValidator } = require('../middleware/roleValidator');

const router = express.Router();

/**
 * @openapi
 * /api/v1/analytics/category-usage:
 *   post:
 *     tags: [Analytics V1]
 *     summary: Record a category usage event
 *     description: Tracks which service categories are viewed or clicked by users. No auth required — optionally enriched with user_id from JWT if present.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [category]
 *             properties:
 *               category: { type: string, example: Cooking }
 *               user_id: { type: string, description: Optional — if the user is authenticated }
 *     responses:
 *       200:
 *         description: Event recorded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SuccessResponse'
 */
router.post('/category-usage', saveCategoryForAnalyticsController)

/**
 * @openapi
 * /api/v1/analytics/category-analytics:
 *   get:
 *     tags: [Analytics V1]
 *     summary: Get category analytics data
 *     description: Returns aggregated category usage statistics. Requires SA role.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date filter (YYYY-MM-DD)
 *       - in: query
 *         name: to
 *         schema:
 *           type: string
 *           format: date
 *         description: End date filter (YYYY-MM-DD)
 *     responses:
 *       200:
 *         description: Category analytics data
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       category: { type: string }
 *                       count: { type: integer }
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/category-analytics',validateJwtToken, roleValidator(['SA']), getCategoryAnalyticsDataController)

/**
 * @openapi
 * /api/v1/analytics/email-click-capture:
 *   post:
 *     tags: [Analytics V1]
 *     summary: Capture an email link click event
 *     description: Records when a user clicks a link from a marketing email. Used to track email campaign effectiveness.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [type]
 *             properties:
 *               type: { type: string, description: Event type identifier, example: subscription-cta }
 *               email: { type: string, format: email, description: Optional sender email }
 *     responses:
 *       200:
 *         description: Click event recorded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SuccessResponse'
 */
router.post('/email-click-capture', emailClickCapture)

/**
 * @openapi
 * /api/v1/analytics/visit:
 *   post:
 *     tags: [Traffic & Security]
 *     summary: Website visit beacon (public, sent by the website's VisitTracker)
 *     description: >
 *       Records the visitor's IP (taken server-side, never from the body), traffic source and
 *       Google Ads click data. `visit` starts a session; `pageview` adds a page to it.
 *       Replies 204 immediately; capture errors are only logged. Rate-limited to 120/min per IP.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [type, visitorId, sessionId, path]
 *             properties:
 *               type: { type: string, enum: [visit, pageview] }
 *               visitorId: { type: string, example: 3f2b8c1e-6f4a-4a7e-9d2c-1b2a3c4d5e6f }
 *               sessionId: { type: string, example: s_3f2b8c1e6f4a4a7e9d2c1b2a3c4d5e6f }
 *               path: { type: string, example: /filipino-maid-in-dubai }
 *               landingPage: { type: string }
 *               referrer: { type: string, example: 'https://www.google.com/' }
 *               params:
 *                 type: object
 *                 description: Landing-page query params (gclid, gbraid, wbraid, utm_*, pmm_adgroup, pmm_match, pmm_network, pmm_device)
 *                 example: { gclid: Cj0KCQiA, utm_source: google, utm_medium: cpc, utm_campaign: '21934567890', utm_term: maid in dubai }
 *     responses:
 *       204: { description: Accepted }
 *       400: { description: Invalid event }
 *       403: { description: The IP is blocked }
 *       429: { description: Too many events from this IP }
 */
router.post('/visit', recordVisit)

module.exports = router;
