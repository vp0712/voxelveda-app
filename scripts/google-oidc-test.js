'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const oidc = require('../services/googleOidcService');

async function main() {
  const fixtureConfig = { GOOGLE_OAUTH_ENABLED: 'true', GOOGLE_OAUTH_CLIENT_ID: '123456789-syntheticclient.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-local-oauth-credential' };
  assert.equal(oidc.configuration({ ...fixtureConfig, GOOGLE_OAUTH_ENABLED: 'false' }), null);
  assert.equal(oidc.configuration({ ...fixtureConfig, GOOGLE_OAUTH_CLIENT_ID: 'other.example' }), null);
  assert.equal(oidc.configuration({ ...fixtureConfig, GOOGLE_OAUTH_CLIENT_SECRET: '' }), null);
  const config = oidc.configuration(fixtureConfig);
  assert.equal(new URL(config.redirectUri).pathname, '/api/auth/google/callback');
  const state = { state: oidc.proof(), nonce: oidc.proof(), verifier: oidc.proof() };
  const authorize = new URL(oidc.authorizationUrl(config, state));
  assert.equal(authorize.origin, 'https://accounts.google.com');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('code_challenge'), crypto.createHash('sha256').update(state.verifier).digest('base64url'));
  assert.equal(authorize.searchParams.get('nonce'), state.nonce);
  assert.equal(authorize.searchParams.get('state'), state.state);
  assert(!authorize.toString().includes(config.clientSecret));
  assert(!authorize.toString().includes(state.verifier));

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyId = 'fixture-google-rsa';
  const keys = [{ ...publicKey.export({ format: 'jwk' }), kid: keyId, use: 'sig', alg: 'RS256' }];
  const clock = Math.floor(Date.now() / 1000);
  const claims = { iss: 'https://accounts.google.com', aud: config.clientId, sub: '147258369', nonce: state.nonce,
    email: 'Synthetic.Google.Account@Gmail.com', email_verified: true, name: 'Synthetic Google Account', exp: clock + 300, iat: clock };
  const signed = (changes = {}, signingKey = privateKey, keyid = keyId) => jwt.sign(
    Object.fromEntries(Object.entries({ ...claims, ...changes }).filter(([, value]) => value !== undefined)), signingKey, { algorithm: 'RS256', keyid });
  const extract = token => oidc.validateIdentity(token, { clientId: config.clientId, nonce: state.nonce, keys, now: clock * 1000 });
  assert.deepEqual(extract(signed()), { subject: claims.sub, email: claims.email.toLowerCase(), name: claims.name, authoritativeEmail: true });
  assert.equal(extract(signed({ email: 'user@workspace.example', hd: 'workspace.example' })).authoritativeEmail, true);
  assert.equal(extract(signed({ email: 'user@workspace.example', hd: 'other.example' })).authoritativeEmail, false);
  const rejected = [
    signed({ iss: 'https://evil.example' }), signed({ aud: 'other-app' }), signed({ aud: [config.clientId, 'other-app'] }),
    signed({ azp: 'other-app' }), signed({ exp: clock - 60 }), signed({ exp: undefined }),
    signed({ iat: clock - 700 }), signed({ iat: clock + 60 }), signed({ nonce: oidc.proof() }),
    signed({ email_verified: false }), signed({ email_verified: 'true' }), signed({ sub: '<unsafe>' }),
    signed({}, privateKey, 'different-key'), jwt.sign(claims, 'a-local-synthetic-key', { algorithm: 'HS256', keyid: keyId }),
    signed({}, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey)
  ];
  for (const token of rejected) assert.equal(extract(token), null);

  const seen = [];
  const answer = await oidc.exchangeGoogleCode(config, '4/synthetic-local-code', state, async (url, options) => {
    seen.push(url);
    assert.equal(options.redirect, 'error');
    assert(options.signal instanceof AbortSignal);
    if (seen.length === 1) {
      assert.equal(options.method, 'POST');
      assert.equal(options.body.get('code_verifier'), state.verifier);
      assert.equal(options.body.get('client_secret'), config.clientSecret);
      assert.equal(options.body.get('redirect_uri'), config.redirectUri);
      return Response.json({ id_token: signed(), access_token: 'ignored-synthetic-value' });
    }
    return Response.json({ keys });
  });
  assert.equal(answer.subject, claims.sub);
  assert.deepEqual(seen, ['https://oauth2.googleapis.com/token', 'https://www.googleapis.com/oauth2/v3/certs']);
  assert.equal(await oidc.exchangeGoogleCode(config, '\n', state, () => assert.fail('Malformed code must never be exchanged.')), null);
  await assert.rejects(oidc.exchangeGoogleCode(config, 'fixture-code', state, async () => new Response('x'.repeat(65537))), /too large/);
  console.log('Google OIDC verification passed for pinned configuration, PKCE, signed identity, expiry, issuer, audience, nonce, email authority, and bounded exchange. Provider requests were simulated.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
