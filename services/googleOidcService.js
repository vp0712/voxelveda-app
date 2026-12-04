'use strict';

const { createHash, createPublicKey, randomBytes, timingSafeEqual } = require('node:crypto');
const jwt = require('jsonwebtoken');
const urls = require('../config/urls');

const issuer = ['https://accounts.google.com', 'accounts.google.com'];
const authorizationEndpoint = 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const keysEndpoint = 'https://www.googleapis.com/oauth2/v3/certs';
const callbackPath = '/api/auth/google/callback';
const proofPattern = /^[A-Za-z0-9_-]{43}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const proof = () => randomBytes(32).toString('base64url');

function configuration(env = process.env) {
  const clientId = String(env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = String(env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();
  if (env.GOOGLE_OAUTH_ENABLED !== 'true' || !/^\d+-[A-Za-z0-9_-]{8,150}\.apps\.googleusercontent\.com$/.test(clientId) ||
      !/^[A-Za-z0-9._-]{16,200}$/.test(clientSecret)) return null;
  return { clientId, clientSecret, origin: urls.app, redirectUri: urls.absolute(callbackPath) };
}

function authorizationUrl(config, { state, nonce, verifier }) {
  const query = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
    scope: 'openid email profile', state, nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', prompt: 'select_account'
  });
  return `${authorizationEndpoint}?${query}`;
}

function validateIdentity(idToken, { clientId, nonce, keys, now = Date.now() }) {
  if (typeof idToken !== 'string' || idToken.length > 16384 || !proofPattern.test(nonce)) return null;
  try {
    const decoded = jwt.decode(idToken, { complete: true });
    if (decoded?.header?.alg !== 'RS256' || !/^[A-Za-z0-9_-]{1,150}$/.test(decoded.header.kid || '')) return null;
    const jwk = keys.find(key => key?.kid === decoded.header.kid && key.kty === 'RSA' && key.use === 'sig' && key.alg === 'RS256');
    if (!jwk) return null;
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    if (publicKey.asymmetricKeyDetails?.modulusLength < 2048) return null;
    const clock = Math.floor(now / 1000);
    const identity = jwt.verify(idToken, publicKey, { issuer, audience: clientId, algorithms: ['RS256'], clockTimestamp: clock, clockTolerance: 10 });
    const audience = Array.isArray(identity.aud) ? identity.aud : [identity.aud];
    if (audience.length !== 1 || audience[0] !== clientId || (identity.azp !== undefined && identity.azp !== clientId) ||
        !Number.isInteger(identity.exp) || !Number.isInteger(identity.iat) || identity.iat > clock + 10 || identity.iat < clock - 600 ||
        !proofPattern.test(identity.nonce || '') || !timingSafeEqual(Buffer.from(nonce), Buffer.from(identity.nonce)) ||
        typeof identity.sub !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(identity.sub) || identity.email_verified !== true || typeof identity.email !== 'string') return null;
    const email = identity.email.trim().toLowerCase();
    if (email.length > 180 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
    const domain = email.split('@')[1];
    const name = typeof identity.name === 'string' ? Array.from(identity.name.replace(/[\u0000-\u001f\u007f]/g, '').trim()).slice(0, 120).join('') : '';
    return { subject: identity.sub, email, name: name || 'Customer',
      authoritativeEmail: domain === 'gmail.com' || (typeof identity.hd === 'string' && identity.hd.toLowerCase() === domain) };
  } catch { return null; }
}

async function remoteJson(fetcher, url, options) {
  const response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok || !response.body) throw Error('Google Identity request failed');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 65536) throw Error('Google Identity reply is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function exchangeGoogleCode(config, code, state, fetcher = fetch) {
  if (typeof code !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(code)) return null;
  const result = await remoteJson(fetcher, tokenEndpoint, { method: 'POST', body: new URLSearchParams({
    grant_type: 'authorization_code', code, client_id: config.clientId, client_secret: config.clientSecret,
    redirect_uri: config.redirectUri, code_verifier: state.verifier
  }) });
  if (!result || typeof result.id_token !== 'string') return null;
  const { keys } = await remoteJson(fetcher, keysEndpoint, {});
  return Array.isArray(keys) && keys.length <= 20 ? validateIdentity(result.id_token, { clientId: config.clientId, nonce: state.nonce, keys }) : null;
}

module.exports = { configuration, authorizationUrl, validateIdentity, exchangeGoogleCode, proof, hash, proofPattern };
