'use strict';

const { connect } = require('node:http2');
const { sign, createPrivateKey, createHash } = require('node:crypto');
const { normalizeDestination, lifetimeSeconds, androidPackage } = require('./deviceNoticePolicy');

const fcmScope = 'https://www.googleapis.com/auth/firebase.messaging';
const googleTokenUrl = 'https://oauth2.googleapis.com/token';
const cachedTokens = new Map();
const apnsTokens = new Map();
const apnsReasons = Object.freeze({
  BadCertificate:'BAD_CERTIFICATE', BadCertificateEnvironment:'BAD_CERTIFICATE_ENVIRONMENT',
  BadCollapseId:'BAD_COLLAPSE_ID', BadDeviceToken:'BAD_DEVICE_TOKEN', BadExpirationDate:'BAD_EXPIRATION_DATE',
  BadMessageId:'BAD_MESSAGE_ID', BadPath:'BAD_PATH', BadPriority:'BAD_PRIORITY', BadPushType:'BAD_PUSH_TYPE', BadTopic:'BAD_TOPIC',
  DeviceTokenNotForTopic:'DEVICE_TOKEN_NOT_FOR_TOPIC', DuplicateHeaders:'DUPLICATE_HEADERS',
  ExpiredProviderToken:'EXPIRED_PROVIDER_TOKEN', Forbidden:'FORBIDDEN', IdleTimeout:'IDLE_TIMEOUT',
  InternalServerError:'INTERNAL_SERVER_ERROR', InvalidProviderToken:'INVALID_PROVIDER_TOKEN',
  MethodNotAllowed:'METHOD_NOT_ALLOWED', MissingProviderToken:'MISSING_PROVIDER_TOKEN', MissingTopic:'MISSING_TOPIC',
  PayloadEmpty:'PAYLOAD_EMPTY', PayloadTooLarge:'PAYLOAD_TOO_LARGE', ServiceUnavailable:'SERVICE_UNAVAILABLE',
  Shutdown:'SHUTDOWN', TooManyProviderTokenUpdates:'TOO_MANY_PROVIDER_TOKEN_UPDATES',
  TooManyRequests:'TOO_MANY_REQUESTS', TopicDisallowed:'TOPIC_DISALLOWED', Unregistered:'UNREGISTERED'
});

function apnsConfiguration(env) {
  const supplied=[env.DEVICE_PUSH_APNS_KEY_ID,env.DEVICE_PUSH_APNS_TEAM_ID,env.DEVICE_PUSH_APNS_PRIVATE_KEY];
  if (supplied.some(value=>value==null || typeof value==='string' && !value.trim())) return {state:'MISSING'};
  const [rawId,rawTeam,rawKey]=supplied;
  if (typeof rawId!=='string' || typeof rawTeam!=='string') return {state:'INVALID_IDS'};
  const keyId=rawId.trim(),teamId=rawTeam.trim();
  // Real Apple identifiers and isolated synthetic identifiers are supported.
  // Ownership is established by Apple's response, never by this shape check.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(keyId) || !/^[A-Za-z0-9_-]{1,128}$/.test(teamId)) return {state:'INVALID_IDS'};
  try {
    if (typeof rawKey!=='string' || Buffer.byteLength(rawKey)>32768) throw new Error('Invalid key');
    let text=rawKey.trim();
    if (text.startsWith('"') && text.endsWith('"')) {
      text=JSON.parse(text);
      if (typeof text!=='string') throw new Error('Invalid key');
    }
    text=text.replace(/\\r\\n/g,'\n').replace(/\\n/g,'\n').replace(/\r\n/g,'\n').trim();
    let key;
    if (text.startsWith('-----BEGIN ')) key=createPrivateKey(text);
    else {
      const encoded=text.replace(/\s+/g,'');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length%4===1) throw new Error('Invalid key');
      const bytes=Buffer.from(encoded,'base64');
      if (bytes.toString('base64').replace(/=+$/,'')!==encoded.replace(/=+$/,'')) throw new Error('Invalid key');
      key=bytes.toString('utf8').trimStart().startsWith('-----BEGIN ')?createPrivateKey(bytes.toString('utf8').replace(/\\r\\n/g,'\n').replace(/\\n/g,'\n')):
        createPrivateKey({key:bytes,format:'der',type:'pkcs8'});
    }
    if (key.asymmetricKeyType!=='ec' || !['prime256v1','secp256r1','P-256'].includes(key.asymmetricKeyDetails?.namedCurve)) throw new Error('Invalid key');
    const fingerprint=createHash('sha256').update(key.export({format:'der',type:'pkcs8'})).digest('hex');
    return {state:'READY',key,keyId,teamId,fingerprint};
  } catch { return {state:'INVALID_KEY'}; }
}
function apnsReadiness(env=process.env) { return apnsConfiguration(env).state; }

function credentials(env) {
  try { return JSON.parse(env.DEVICE_PUSH_FCM_SERVICE_ACCOUNT_JSON || 'null'); } catch { return null; }
}
function configured(platform, env = process.env) {
  if (platform === 'web') return Boolean(env.DEVICE_PUSH_VAPID_PUBLIC_KEY && env.DEVICE_PUSH_VAPID_PRIVATE_KEY);
  if (platform === 'android') {
    const fcm = credentials(env);
    return Boolean(/^[a-z][a-z0-9-]{3,62}$/.test(fcm?.project_id || '') && fcm.client_email && fcm.private_key);
  }
  return platform==='ios' && apnsReadiness(env)==='READY';
}
function jwt(header, claims, key, algorithm, encoding) {
  const parts = [header, claims].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  return parts + '.' + sign(algorithm, Buffer.from(parts), encoding ? { key, dsaEncoding: encoding } : key).toString('base64url');
}
async function googleBearer(account, scope, fetcher = fetch) {
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = account.client_email + '|' + scope + '|' + (account.private_key_id || '');
  const cached = cachedTokens.get(cacheKey);
  if (cached?.expiry > now + 60) return cached.token;
  const assertion = jwt({ alg: 'RS256', typ: 'JWT' }, { iss: account.client_email, scope,
    aud: googleTokenUrl, iat: now, exp: now + 3600 }, account.private_key, 'RSA-SHA256');
  const response = await fetcher(googleTokenUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  if (!response.ok) throw new Error('Google authentication rejected');
  const data = await response.json();
  if (typeof data.access_token !== 'string') throw new Error('Google authentication response invalid');
  cachedTokens.set(cacheKey, { token: data.access_token, expiry: now + Math.min(Number(data.expires_in) || 0, 3600) });
  return data.access_token;
}
function outcome(status, { dead = false, retry = false } = {}) {
  if (status >= 200 && status < 300) return { status: 'accepted', code: 'HTTP_' + status };
  return { status: retry ? 'retry' : 'failed', code: 'HTTP_' + status, dead };
}
async function sendWeb(destination, payload, env) {
  try {
    const result = await require('web-push').sendNotification(destination, JSON.stringify(payload), {
      TTL: lifetimeSeconds, timeout: 8000, contentEncoding: 'aes128gcm', urgency: 'normal',
      vapidDetails: { subject: 'mailto:info@voxelveda.com', publicKey: env.DEVICE_PUSH_VAPID_PUBLIC_KEY, privateKey: env.DEVICE_PUSH_VAPID_PRIVATE_KEY }
    });
    return outcome(result.statusCode);
  } catch (error) {
    if (Number.isInteger(error.statusCode)) return outcome(error.statusCode, { dead: [404,410].includes(error.statusCode), retry: error.statusCode === 429 });
    return { status: 'uncertain', code: 'WEB_TRANSPORT_UNKNOWN' };
  }
}
async function sendFcm(destination, payload, env, fetcher) {
  const account = credentials(env);
  let bearer;
  try { bearer = await googleBearer(account, fcmScope, fetcher); }
  catch { return { status: 'retry', code: 'FCM_AUTH_UNAVAILABLE' }; }
  try {
    const response = await fetcher(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token: destination.token, data: { kind: payload.kind },
        notification: { title: payload.title, body: payload.body },
        android: { restricted_package_name: androidPackage, ttl: `${lifetimeSeconds}s`, notification: { tag: payload.tag, visibility: 'PRIVATE' } } } })
    });
    const data = response.ok ? null : await response.json().catch(() => null);
    const unregistered = data?.error?.details?.some(item => item?.errorCode === 'UNREGISTERED');
    return outcome(response.status, { dead: Boolean(unregistered), retry: response.status === 429 });
  } catch { return { status: 'uncertain', code: 'FCM_TRANSPORT_UNKNOWN' }; }
}
function sendApns(destination, payload, env) {
  const account=apnsConfiguration(env);
  if (account.state!=='READY') return Promise.resolve({status:account.state==='MISSING'?'retry':'failed',
    code:account.state==='INVALID_KEY'?'APNS_KEY_INVALID':account.state==='INVALID_IDS'?'APNS_INVALID_IDS':'APNS_NOT_CONFIGURED',dead:false});
  const host = env.DEVICE_PUSH_APNS_SANDBOX === 'true' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  let bearer,cacheKey;
  try {
    const now = Math.floor(Date.now() / 1000);
    cacheKey=account.teamId+'/'+account.keyId+'/'+account.fingerprint;
    let cached = apnsTokens.get(cacheKey);
    if (!cached || cached.createdAt < now - 3000) {
      cached = { createdAt: now, bearer: jwt({ alg: 'ES256', kid: account.keyId },
        { iss: account.teamId, iat: now }, account.key, 'sha256', 'ieee-p1363') };
      apnsTokens.set(cacheKey, cached);
      if (apnsTokens.size>16) apnsTokens.delete(apnsTokens.keys().next().value);
    }
    bearer = cached.bearer;
  } catch { return Promise.resolve({ status: 'failed', code: 'APNS_KEY_INVALID', dead:false }); }
  return new Promise(resolve => {
    let client;
    let responseStatus = 0;
    let responseBody = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client?.destroy();
      resolve(result);
    };
    const unknown = () => finish({ status: 'uncertain', code: 'APNS_TRANSPORT_UNKNOWN' });
    const timer = setTimeout(unknown, 8000);
    let request;
    try {
      client=connect(host);
      client.on('error', unknown);
      request = client.request({ ':method': 'POST', ':path': '/3/device/' + destination.token,
      authorization: 'bearer ' + bearer, 'apns-topic': androidPackage, 'apns-push-type': 'alert',
      'apns-priority':'10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + lifetimeSeconds), 'apns-collapse-id': payload.tag });
    } catch { unknown(); return; }
    request.on('response', headers => { responseStatus = Number(headers[':status']); });
    request.on('error', unknown);
    request.on('data', chunk => { if (responseBody.length < 2048) responseBody += String(chunk).slice(0,2048-responseBody.length); });
    request.on('end', () => {
      if (!responseStatus) return unknown();
      let reason;
      try { reason = JSON.parse(responseBody).reason; } catch {}
      if (responseStatus>=200 && responseStatus<300) return finish(outcome(responseStatus));
      const known=typeof reason==='string' && Object.hasOwn(apnsReasons,reason);
      if (responseStatus===403 && reason==='ExpiredProviderToken' && apnsTokens.get(cacheKey)?.bearer===bearer) apnsTokens.delete(cacheKey);
      // Explicit HTTP rejection is distinct from a connection whose outcome
      // cannot be known. Only Apple's definitive 410 Unregistered retires the
      // destination; topic, credentials and environment failures retain consent.
      const retry=[429,500,503].includes(responseStatus) || responseStatus===403 && reason==='ExpiredProviderToken' || responseStatus===400 && reason==='IdleTimeout';
      finish({status:retry?'retry':'failed',code:known?'APNS_'+apnsReasons[reason]:'APNS_HTTP_'+responseStatus,
        dead:responseStatus===410 && reason==='Unregistered'});
    });
    try { request.end(JSON.stringify({ aps: { alert: { title: payload.title, body: payload.body }, sound: 'default' }, kind: payload.kind })); }
    catch { unknown(); }
  });
}
async function sendDeviceNotice(platform, raw, payload, env = process.env, fetcher = fetch) {
  const destination = normalizeDestination(platform, raw);
  if (!destination) return { status: 'failed', code: 'DESTINATION_INVALID', dead: true };
  if (platform==='ios') return sendApns(destination,payload,env);
  if (!configured(platform, env)) return { status: 'retry', code: 'PROVIDER_UNAVAILABLE' };
  if (platform === 'web') return sendWeb(destination, payload, env);
  if (platform === 'android') return sendFcm(destination, payload, env, fetcher);
  return sendApns(destination, payload, env);
}

module.exports = { configured, apnsReadiness, googleBearer, sendDeviceNotice };
