const dns = require("dns");
try {
  dns.setDefaultResultOrder?.("ipv4first");
} catch (e) {
  console.warn("dns.setDefaultResultOrder not available on this Node version");
}

const path = require('path');
const express = require('express');
require('dotenv').config();
const logger = require('morgan');
const cors = require('cors');
const cookieSession = require('cookie-session');
const cookieParser = require('cookie-parser');
const passport = require('passport');
const mongoose = require('mongoose');

const { connectDatabase } = require('./config/databaseConnection');
const { fixCustomerAccountIdIndex } = require('./migrations/customerAccountIdIndex');
require('./config/passport'); // registers Google/Facebook/Apple/Local strategies (auth) + serialize/deserialize (shared by payment routes too)
const { authRoutes, authRoutesV2, paymentRoutes, paymentV2Routes, internalRoutes, couponRoutes } = require('./routes');
const { seedDefaultCouponService } = require('./services/coupon.service');
const { ipBlocker } = require('./middleware/ipBlocker');
const { startIpBlockCache } = require('./utils/traffic/ipBlockCache');

const app = express();
const ONE_YEAR = 365 * 24 * 60 * 60 * 1000;

const IS_PROD = process.env.NODE_ENV === 'production';

app.use(logger(IS_PROD ? 'combined' : 'dev'));

// TLS terminates at the Ingress; trust X-Forwarded-Proto so secure cookies can be set.
// req.ip = client address added by the nearest TRUST_PROXY_HOPS proxies (ingress-nginx = 1).
// See k8s/README.md "Real client IPs". Never set it higher than the real proxy count.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 1);

// Same cookie name + COOKIE_KEY as Backend1, so a session cookie set by
// this service's /api/v2/auth/local (or OAuth) login is readable there too.
// The frontend (www.pickmymaid.com) and API (api.pickmymaid.com) share a
// registrable domain; SameSite=None; Secure also covers other frontend origins.
app.use(
  cookieSession({
    name: "session",
    keys: [process.env.COOKIE_KEY],
    maxAge: ONE_YEAR,
    sameSite: IS_PROD ? 'none' : 'lax',
    secure: IS_PROD,
  })
);

app.use(function (req, _, next) {
  if (req.session && !req.session.regenerate) {
    req.session.regenerate = (cb) => cb();
  }
  if (req.session && !req.session.save) {
    req.session.save = (cb) => cb();
  }
  next();
});

app.use(cookieParser());
app.use(passport.initialize());
app.use(passport.session());

app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use(express.json({ limit: '10mb' }));

app.use(cors({
  origin: true,
  credentials: true,
}));

// server.js exits the process if this rejects (initial connect isn't retried).
// Blocked IPs get 403 before any auth/payment route (admin login, webhooks and admins are exempt).
app.use(ipBlocker);

const dbReady = connectDatabase().then(() => {
  startIpBlockCache();
  fixCustomerAccountIdIndex().catch((error) => console.error('customers.account_id index fix failed:', error.message));
  seedDefaultCouponService().catch((error) => console.error('Coupon seeding failed:', error.message));
});

app.get('/', (req, res) => res.send('Pickmymaid Backend2 (auth + payment)'));
app.get('/health', (req, res) => res.status(200).send({ status: 'ok', service: 'backend2-auth-payment' }));
// Readiness: only take traffic while MongoDB is connected. Kept separate from
// /health (liveness) so a DB outage pulls pods from rotation instead of restarting them.
app.get('/ready', (req, res) => {
  const ready = mongoose.connection.readyState === 1;
  res.status(ready ? 200 : 503).send({ status: ready ? 'ready' : 'db-unavailable', service: 'backend2-auth-payment' });
});

// Images referenced by outgoing emails (e.g. the logo in the OTP mail). Mounted
// under /api/v1/auth so the existing Ingress prefix already routes it here.
app.use('/api/v1/auth/email-assets', express.static(path.join(__dirname, 'assets', 'email'), { maxAge: '30d' }));

app.use('/api/v1/auth', authRoutes);
app.use('/api/v2/auth', authRoutesV2);
// Before /api/v1/payment so its PATCH /:id route never sees "coupons".
app.use('/api/v1/payment/coupons', couponRoutes);
app.use('/api/v1/payment', paymentRoutes);
app.use('/api/v2/payment', paymentV2Routes);
// Not exposed via nginx/Ingress — cluster/network-internal calls only
// (currently just Backend1's admin "verify payment" action).
app.use('/internal', internalRoutes);

module.exports = { app, dbReady };
