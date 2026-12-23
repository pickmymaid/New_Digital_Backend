# Traffic & Security

Tracks which IP addresses visit pickmymaid.com and where they came from (especially
Google Ads campaigns), links new registrations to that history, scores Google Ads clicks
for click fraud, and lets a Super Admin block suspicious IPs by hand from the admin panel.

Three codebases are involved:

| Part | Where | Role |
|---|---|---|
| Website | `pick_frontend/pmm` | Sends a visit beacon per page; sends `tracking` with registration |
| Backend1 | `Backend1/` | Stores visits, serves every admin report, manages blocks and the audit log |
| Backend2 | `Backend2/` | Records registrations and logins with their IP |
| Admin panel | `New_Dashboard_Pick` → Traffic & Security (SA and Marketing) | The 9 pages below |

Both backends share one MongoDB and enforce IP blocks on every request.

---

## 1. How data is captured

```
Visitor clicks a Google ad
  → lands on pickmymaid.com/...?gclid=…&utm_campaign=<campaign id>&utm_term=<keyword>&pmm_*=…
  → VisitTracker (browser, idle time) POST api.pickmymaid.com/api/v1/analytics/visit
        { type: "visit", visitorId, sessionId, path, referrer, params }
  → Backend1 takes the IP from the connection (never from the body),
    classifies the source, parses the user agent, and writes:
        traffic_sessions  (one per visit: IP, channel, campaign, keyword, device, pages)
        traffic_visitors  (one per browser: all IPs, first/last source)
        traffic_events    (raw per-IP activity log)
  → each further page in the session: { type: "pageview" } → pageViews + 1

Visitor registers (OTP verified)
  → POST /api/v1/auth/customer/verify-otp { email, otp, tracking: { visitorId, sessionId, firstTouch, lastTouch } }
  → Backend2 creates the account (unchanged), then in the background writes
        traffic_registrations (IP, source/campaign, device, same-IP count, flag)
    and marks the visitor/session as registered.

Customer logs in (email/password or Google)
  → Backend2 writes a "login" event with the IP.
```

* **Visitor id** – a random first-party id (`pmm_vid` cookie + localStorage). Clearing
  cookies gives a new id, which is itself a fraud signal (many "devices" on one IP).
* **Session** – a new session starts after 30 minutes idle or when the visitor arrives
  through a different campaign/ad click.
* **Tracking never breaks the site.** The beacon is fire-and-forget (204 at once), the
  backend only logs capture errors, and a missing/garbage `tracking` value never fails
  registration.
* Beacons are rate-limited to 120 per minute per IP per server; bots are recorded but
  flagged (`isBot`) from the user agent.

### Channel classification (`utils/traffic/attribution.js`)

| Channel | Rule |
|---|---|
| Google Ads | URL has `gclid`, `gbraid` or `wbraid` (a billable ad click), or a paid `utm_medium` (cpc, ppc, paid…) with a Google source |
| Paid Other | Paid `utm_medium` from any other source (e.g. Facebook ads) |
| Campaign | Any other `utm_*` tags (newsletter, WhatsApp blast…) |
| Organic Search | Referrer is a search engine (Google, Bing, Yahoo, DuckDuckGo…) |
| Social | Referrer is a social site (Facebook, Instagram, X, LinkedIn, TikTok, YouTube, WhatsApp…) |
| Referral | Any other external referrer |
| Direct | No tags and no referrer |
| Unknown | Registrations that arrived without any tracking data (old app versions, blocked storage) |

A registration is credited to the **last non-direct touch** in the past 90 days (stored in
the browser), so an ad click on Monday still gets credit for a direct sign-up on Thursday.
The first touch is kept too.

### Google Ads setup (required for campaign reports)

1. **Auto-tagging ON** (Google Ads → Admin → Account settings). This adds `gclid`.
2. **Final URL suffix** at account level (Admin → Account settings → Tracking):
   ```
   utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_term={keyword}&pmm_adgroup={adgroupid}&pmm_match={matchtype}&pmm_network={network}&pmm_device={device}
   ```
   Google fills in the `{…}` values on every click. The campaign arrives as its numeric ID;
   give it a readable name on the **Campaign Names** page.

---

## 2. The admin pages

All pages share one date range (UAE calendar days, max 366 days) and are open to Super Admin and Marketing.

| Page | What it shows | API |
|---|---|---|
| **Traffic Overview** | Sessions, unique visitors/IPs, registrations, conversion, Google Ads sessions/registrations, flagged registrations, active blocks; daily chart; table by channel; latest admin actions; "Your IP" check | `GET /admin/traffic/overview`, `GET /admin/traffic/my-ip` |
| **Google Ads Campaigns** | Per campaign: ad clicks, sessions, unique IPs, visitors, registrations, conversion, last click. Filter by network (Search, Display, YouTube…) and device. Click a campaign → every IP it brought, with keywords, devices, whether it registered, and how many campaigns that IP clicked | `GET /admin/traffic/campaigns`, `GET /admin/traffic/campaigns/:id/ips` |
| **Suspicious Ad Clicks** | IPs whose ad clicks look invalid, scored 0–100 (see §3), with reasons, plus the **Google Ads IP exclusion list** to copy/download | `GET /admin/traffic/ads/suspicious-ips`, `GET /admin/traffic/ads/exclusions` |
| **Traffic Sources** | Sessions by channel / source / medium with conversion; pie chart; click a row → its IPs | `GET /admin/traffic/sources`, `GET /admin/traffic/sources/ips` |
| **Visitors & IPs** | One row per browser: last IP, other IPs, sessions, pages, device, first/latest source, landing page, customer id | `GET /admin/traffic/visitors` |
| **Registered Client IPs** | Every new customer with registration IP, source, campaign, keyword, first touch, device and same-IP count; flagged ones can be reviewed (genuine / suspicious) | `GET /admin/traffic/registrations`, `PATCH /admin/traffic/registrations/:id/review` |
| **Campaign Names** | Name Google Ads campaign IDs; lists IDs seen without a name | `GET/PUT /admin/traffic/campaign-map`, `DELETE /admin/traffic/campaign-map/:id` |
| **Blocked IPs** | Active/expired/unblocked blocks; block an IP or range; unblock with a reason | `GET/POST /admin/ip-blocks`, `POST /admin/ip-blocks/preview`, `PATCH /admin/ip-blocks/:id/unblock` |
| **Audit Log** | Every block, unblock, review, campaign rename and export: who, when, from which IP | `GET /admin/audit-logs` |

**IP detail** (click any IP anywhere): first/last seen, sessions with source and campaign,
devices, registrations, logins, blocked requests, block history and the last 200 events —
`GET /admin/traffic/ip/:ip`.

**CSV export** on every list (same filters, max 50,000 rows, logged in the audit log) —
`GET /admin/traffic/export/:report` with `report` = campaigns, campaign-ips, sources,
suspicious-ips, visitors, registrations, blocked-ips, audit.

All paths are under `/api/v1` and documented in Swagger (`/api-docs`, tag
"Traffic & Security"). Responses use the usual envelope: `{ status, statusCode, message, data }`.

---

## 3. Suspicious ad clicks (click-fraud scoring)

Only sessions with a Google click id count. Per IP, in the selected range:

| Signal | Points |
|---|---|
| 3+ ad clicks | 15, +5 per extra click (max +25) |
| 3+ ad clicks within one hour | 25 |
| 3+ different visitor ids (cookies cleared / several devices) | 20 |
| Clicked ads from 2+ campaigns | 10 |
| Any click from an automated browser (headless, Selenium…) | 40 |
| Left after one page on every click | 10 |
| A registered customer uses this IP | score halved |

**High** ≥ 60, **Medium** ≥ 35, **Low** ≥ 15. Nothing is blocked automatically: offices,
hotels and mobile carriers (UAE carriers share IPs heavily) can look busy too. An admin
reviews, opens the IP detail, and decides.

**Repeated registrations.** When 3 or more accounts (`REGISTRATION_FLAG_THRESHOLD`) are
created from one IP within 30 days, all of them are flagged "pending review" on the
Registered Client IPs page. Again, nothing is blocked automatically.

---

## 4. Blocking an IP

1. Admin clicks **Block IP** (from any list, the IP detail, or the Blocked IPs page).
2. Enters an IP (`94.200.12.34`, `2001:db8::1`) or a range (`94.200.12.0/24`; no wider than
   /16 for IPv4 or /48 for IPv6), a reason, and temporary (with expiry, max 366 days) or
   permanent.
3. **Check impact** (`/ip-blocks/preview`) shows how many IPs, visitors and registered
   customers in the last 30 days the rule would hit, and lists those customers.
4. **Block** saves it. The server that handled the request applies it immediately; every
   other Backend1/Backend2 pod reloads the list within one minute.

What a blocked IP gets: **HTTP 403** on every API call of both backends, so it cannot list
maids, register, log in, pay or send tracking beacons. Each blocked request is logged (at
most once per minute per IP) and shows in the IP detail.

Never blocked:
* any request with a valid admin JWT, plus the admin login itself ("admin accounts are never
  blocked"), so an admin on a blocked network can still work;
* health checks, cluster-internal routes, payment gateway webhooks and the payment return page
  (so a payment already made is still confirmed);
* private/reserved addresses (load balancer, cluster network): refused at creation;
* anything in `IP_BLOCK_ALLOWLIST` (e.g. the office IP).

Limits to know:
* **Blocking does not stop Google charging for ad clicks.** Use the exclusion list on the
  Suspicious Ad Clicks page and paste it into Google Ads → Campaign → Settings → Additional
  settings → IP exclusions (max 500 per campaign; IPv4 ranges are converted to `*` wildcards).
* The block is enforced by the API, not by Cloudflare: a blocked visitor can still load the
  website's HTML pages, but every action that calls the API fails. Blocking page loads too
  would need a Cloudflare WAF rule (not part of this change).
* Some ad-blockers may block the visit beacon, so visitor counts are a lower bound;
  registrations are always recorded server-side.

---

## 5. Real client IPs (production must-do)

`api.pickmymaid.com` → DigitalOcean Load Balancer → ingress-nginx → pods. Without PROXY
protocol the LB hides the visitor's address and every request looks like it came from a
`10.x` node IP. Then all visitors collapse into one IP and blocks would hit everyone
or no one.

Apply once (see `k8s/README.md` → "Real client IPs"):
```
helm upgrade ingress-nginx ingress-nginx/ingress-nginx -n ingress-nginx \
  --reuse-values -f k8s/ingress-nginx-values.yaml
```
Then check the "Your IP" chip on Traffic Overview shows your public IP. Until this is done,
the reports show one internal IP for everyone and blocks never match anyone.

The docker-compose/nginx deployment already forwards the client IP (`nginx/proxy_params.conf`).

---

## 6. Data stored and retention

| Collection | Contents | Kept |
|---|---|---|
| `traffic_sessions` | One per visit | 400 days (TTL) |
| `traffic_visitors` | One per browser | 400 days after last seen (TTL) |
| `traffic_events` | Raw visit/pageview/register/login/blocked log | 90 days (TTL) |
| `traffic_registrations` | One per new customer | Kept |
| `ip_blocks` | Blocks incl. expired/unblocked history | Kept |
| `campaign_names` | Campaign id → name | Kept |
| `admin_audit_logs` | Admin actions | Kept |

IP addresses are personal data (UAE PDPL). The privacy policy should mention that visit
IPs and traffic sources are recorded for security and fraud prevention.

---

## 7. Configuration

| Variable | Default | Meaning |
|---|---|---|
| `TRUST_PROXY_HOPS` | `1` | Proxies in front of the pods (ingress-nginx). Never higher than reality, or clients can fake IPs |
| `IP_BLOCK_ALLOWLIST` | empty | Comma-separated IPs/CIDRs that can never be blocked |
| `REGISTRATION_FLAG_THRESHOLD` | `3` | Same-IP sign-ups in 30 days that flag registrations (min 2) |

Set in `k8s/01-configmap.yaml` (`shared-config`, read by both backends).

---

## 8. Code map

| Concern | Files |
|---|---|
| IP parsing, CIDR math, reserved ranges | `src/utils/traffic/ip.js` (both backends) |
| Channel classification, UA parsing | `src/utils/traffic/attribution.js` (both) |
| Collections + indexes | `src/models/traffic/traffic.models.js` (both) |
| Block list cache + 403 middleware | `src/utils/traffic/ipBlockCache.js`, `src/middleware/ipBlocker.js` (both) |
| Writing visits / registrations / logins | `src/services/trafficCapture.service.js` (both) |
| Reports, scoring, exclusions | `Backend1/src/services/traffic.service.js`, `src/utils/traffic/report.js` |
| Blocks / audit / CSV | `Backend1/src/services/ipBlock.service.js`, `auditLog.service.js`, `trafficExport.service.js` |
| DB queries | `Backend1/src/queries/traffic.queries.js` |
| HTTP | `Backend1/src/controllers/traffic.controller.js`, `src/routes/traffic.routes.js`, `src/routes/analytics.routes.js` (`/visit`) |
| Backend2 hooks | `controllers/auth.controller.js` (verify-otp, v1 login), `routes/v2/auth.routes.js` (local + Google login) |

The six "(both)" files must stay identical. `Backend1/test/trafficUnit.test.js` fails the
build if they drift.

Tests: `Backend1/test/trafficUnit.test.js` (pure logic), `Backend1/test/trafficApi.test.js`
(end-to-end: ad clicks → reports → registration → block/unblock → export/audit),
`Backend2/test/trafficRegistration.test.js` (verify-otp attribution, same-IP flagging, 403s).
