'use strict';

function isPublicCustomerRegistrationEnabled(env = process.env) {
  return env.ALLOW_PUBLIC_CUSTOMER_REGISTRATION === 'true';
}

module.exports = { isPublicCustomerRegistrationEnabled };
