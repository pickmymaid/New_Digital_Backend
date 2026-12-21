const adminRoutes = require('./admin.routes');
const jobRoutes = require('./jobapplication.routes');
const jobFrontendRoutes = require('./jobfrontend.routes');
const contactRoutes = require('./contact.routes');
const blogRoutes = require('./blog.routes');
const maidsV2Routes = require('./v2/maids.routes');
const analyticsRoutes = require('./analytics.routes');
const testRoutes = require('./test.routes');
const skillRoutes = require('./skill.routes');
const { trafficRoutes, ipBlockRoutes, auditLogRoutes } = require('./traffic.routes');

module.exports = {
  trafficRoutes,
  ipBlockRoutes,
  auditLogRoutes,
  adminRoutes,
  jobRoutes,
  jobFrontendRoutes,
  contactRoutes,
  blogRoutes,
  maidsV2Routes,
  analyticsRoutes,
  testRoutes,
  skillRoutes,
};
