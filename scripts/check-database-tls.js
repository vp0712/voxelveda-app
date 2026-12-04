'use strict';

const { probeTlsOnce } = require('../services/databaseRuntimeService');

// Use the existing connection settings and only the trusted TLS path. This
// reads server status on a temporary connection and never changes the pool.
probeTlsOnce(true).then((result) => {
  const evidence = {
    verified: result.succeeded,
    cipher: result.cipher,
    certificate_verified: result.certificate_verification,
    hostname_verified: result.identity_verification,
    error_code: result.error_code
  };
  console.log(JSON.stringify(evidence));
  if (!evidence.verified) process.exitCode = 1;
});
