'use strict';

const { hasPermission } = require('./authorizationService');

function crmLaunchStatus(user, env = process.env) {
  if (env.VV_WHATSAPP_CRM_ENABLED !== 'true') return 404;
  // Browser cookies with Domain=voxelveda.com would also be sent to the CRM.
  const cookieDomain = String(env.COOKIE_DOMAIN || '').trim().replace(/^\./, '').toLowerCase();
  if (cookieDomain && cookieDomain !== 'app.voxelveda.com') return 404;
  return user?.id && hasPermission(user, 'EDIT_CUSTOMERS') ? 200 : 403;
}

module.exports = { crmLaunchStatus };
