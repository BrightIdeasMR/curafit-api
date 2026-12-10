import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { migrateLocal } from '../scripts/local-migrations.mjs';
import cloudflareEntry from '../server/cloudflare-entry.mjs';

function b64url(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

// Minimal pure-WebCrypto ASN.1/DER X.509 v3 certificate chain generator for ES256 x5c tests
const derConcat = (...parts) => Buffer.concat(parts.map(p => Buffer.from(p)));
const derLen = len => {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  let v = len;
  while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const derTlv = (tag, content) => {
  const buf = Buffer.from(content);
  return derConcat([tag], derLen(buf.length), buf);
};
const derSeq = (...items) => derTlv(0x30, derConcat(...items));
const derSet = (...items) => derTlv(0x31, derConcat(...items));
const derInt = n => {
  const arr = [];
  let v = n;
  do { arr.unshift(v & 0xff); v >>= 8; } while (v > 0);
  if (arr[0] & 0x80) arr.unshift(0x00);
  return derTlv(0x02, arr);
};
const derOid = bytes => derTlv(0x06, bytes);
const derUtf8 = s => derTlv(0x0c, Buffer.from(s, 'utf8'));
const derUtcTime = date => {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derTlv(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
};
const derBitString = payload => derTlv(0x03, derConcat([0x00], payload));
const ecdsaRawToDer = rawSig => {
  const raw = Buffer.from(rawSig);
  const trimInt = slice => {
    let i = 0;
    while (i < slice.length - 1 && slice[i] === 0 && !(slice[i + 1] & 0x80)) i++;
    const trimmed = slice.subarray(i);
    return trimmed[0] & 0x80 ? derConcat([0x00], trimmed) : trimmed;
  };
  return derSeq(
    derTlv(0x02, trimInt(raw.subarray(0, 32))),
    derTlv(0x02, trimInt(raw.subarray(32, 64)))
  );
};

// OID 1.2.840.10045.4.3.2 (ecdsa-with-SHA256)
const ECDSA_SHA256_ALG = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
// OID 2.5.4.3 (commonName)
const makeName = cn => derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), derUtf8(cn))));

async function createDerCert({ serial, subjectCn, issuerCn, notBefore, notAfter, publicKey, signingPrivateKey }) {
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', publicKey));
  const tbs = derSeq(
    derTlv(0xa0, derInt(2)), // v3
    derInt(serial),
    ECDSA_SHA256_ALG,
    makeName(issuerCn),
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    makeName(subjectCn),
    spki
  );
  const rawSig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingPrivateKey, tbs);
  return derSeq(tbs, ECDSA_SHA256_ALG, derBitString(ecdsaRawToDer(rawSig)));
}

async function signEs256Jws(payload, headerExtra, privateKey) {
  const h = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', ...headerExtra }));
  const b = b64url(JSON.stringify(payload));
  const rawSig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(`${h}.${b}`));
  return `${h}.${b}.${b64url(rawSig)}`;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, '0')).join('');
}

test('Phase 2 Webhook Security Hardening: Apple ASSN v2 x5c+G3 pin & Google Pub/Sub RS256 OIDC', async t => {
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/server/index.js',
    compatibilityDate: '2025-10-11',
    compatibilityFlags: ['nodejs_als'],
    d1Databases: ['DB'],
    bindings: {
      AUTH_JWT_SECRET: 'webhook-security-hardening-secret-256b',
      STRICT_STORE_VERIFICATION: 'true'
    }
  });

  try {
    const db = await mf.getD1Database('DB');
    await migrateLocal(db);

    const nowMs = Date.now();
    const validFrom = new Date(nowMs - 3600_000);
    const validTo = new Date(nowMs + 86400_000 * 30);

    // Build 3-cert ECDSA P-256 chain (leaf -> intermediate -> testRoot)
    const rootKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const interKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const leafKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

    const rootDer = await createDerCert({ serial: 1, subjectCn: 'Test Apple Root', issuerCn: 'Test Apple Root', notBefore: validFrom, notAfter: validTo, publicKey: rootKp.publicKey, signingPrivateKey: rootKp.privateKey });
    const interDer = await createDerCert({ serial: 2, subjectCn: 'Test Apple WWDR', issuerCn: 'Test Apple Root', notBefore: validFrom, notAfter: validTo, publicKey: interKp.publicKey, signingPrivateKey: rootKp.privateKey });
    const leafDer = await createDerCert({ serial: 3, subjectCn: 'Test Apple Leaf', issuerCn: 'Test Apple WWDR', notBefore: validFrom, notAfter: validTo, publicKey: leafKp.publicKey, signingPrivateKey: interKp.privateKey });
    const rootPin = await sha256Hex(rootDer);

    const x5cValid = [leafDer.toString('base64'), interDer.toString('base64'), rootDer.toString('base64')];

    // RSA-2048 JWKS keypair for Google Pub/Sub OIDC
    const rsaKp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const rsaPubJwk = await crypto.subtle.exportKey('jwk', rsaKp.publicKey);
    rsaPubJwk.kid = 'pubsub-k1'; rsaPubJwk.use = 'sig'; rsaPubJwk.alg = 'RS256';
    const signRsaJwt = async payload => {
      const h = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'pubsub-k1' }));
      const b = b64url(JSON.stringify(payload));
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsaKp.privateKey, new TextEncoder().encode(`${h}.${b}`));
      return `${h}.${b}.${b64url(sig)}`;
    };

    const baseEnv = {
      DB: db,
      STRICT_STORE_VERIFICATION: 'true',
      APPLE_BUNDLE_ID: 'com.brightideas.curafit',
      APPLE_TRUSTED_ROOT_SHA256_PINS: rootPin,
      GOOGLE_JWKS_JSON: JSON.stringify({ keys: [rsaPubJwk] }),
      GOOGLE_PUBSUB_OIDC_AUDIENCE: 'https://curafit-api.bright-ideas.workers.dev/v1/webhooks/google-play',
      GOOGLE_PUBSUB_SERVICE_ACCOUNT_EMAIL: 'curafit-pubsub@curafit.iam.gserviceaccount.com'
    };

    const postWebhook = (path, { headers = {}, body, envExtra = {} }) => cloudflareEntry.fetch(
      new Request(`https://curafit-api.bright-ideas.workers.dev${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body)
      }),
      { ...baseEnv, ...envExtra },
      { waitUntil() {} }
    );

    // Seed active Apple & Google Play subscriptions in D1
    await db.prepare(
      "INSERT INTO coaching_subscriptions(user_id,provider,external_tx_id,product_id,status,trial_used,auto_renew_enabled,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)"
    ).bind('wh-apple-user', 'apple', 'apple-orig-99', 'curafit_pro.monthly', 'active', 1, 1, '2028-01-01T00:00:00Z', new Date(nowMs).toISOString()).run();

    await db.prepare(
      "INSERT INTO coaching_subscriptions(user_id,provider,external_tx_id,product_id,status,trial_used,auto_renew_enabled,expires_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)"
    ).bind('wh-gp-user', 'google', 'gp-tok-99', 'curafit_pro.annual', 'active', 1, 1, '2028-01-01T00:00:00Z', new Date(nowMs).toISOString()).run();

    await t.test('1. Apple ASSN v2 valid x5c chain + pinned root succeeds (200) and updates subscription', async () => {
      const txJws = await signEs256Jws({
        transactionId: 'tx-100',
        originalTransactionId: 'apple-orig-99',
        bundleId: 'com.brightideas.curafit',
        productId: 'curafit_pro.monthly',
        expiresDate: Date.now() - 60000
      }, { x5c: x5cValid }, leafKp.privateKey);

      const signedPayload = await signEs256Jws({
        notificationType: 'EXPIRED',
        notificationUUID: 'uuid-apple-ok-1',
        data: { bundleId: 'com.brightideas.curafit', signedTransactionInfo: txJws }
      }, { x5c: x5cValid }, leafKp.privateKey);

      const res = await postWebhook('/v1/webhooks/apple', { body: { signedPayload } });
      assert.equal(res.status, 200);
      const subRow = await db.prepare("SELECT status FROM coaching_subscriptions WHERE user_id='wh-apple-user'").first();
      assert.equal(subRow.status, 'expired');
    });

    await t.test('2. Apple ASSN v2 fails closed (401) on unpinned root, tampered sig, expired leaf, or bundleId mismatch', async () => {
      const signedPayload = await signEs256Jws({
        notificationType: 'DID_RENEW',
        notificationUUID: 'uuid-apple-bad-1',
        data: { bundleId: 'com.brightideas.curafit' }
      }, { x5c: x5cValid }, leafKp.privateKey);

      // Unpinned root (without test pin)
      const resUnpinned = await postWebhook('/v1/webhooks/apple', {
        body: { signedPayload },
        envExtra: { APPLE_TRUSTED_ROOT_SHA256_PINS: '' }
      });
      assert.equal(resUnpinned.status, 401);

      // Tampered JWS signature
      const [h, b, s] = signedPayload.split('.');
      const tampered = `${h}.${b}.${s.slice(0, -2)}AA`;
      const resTampered = await postWebhook('/v1/webhooks/apple', { body: { signedPayload: tampered } });
      assert.equal(resTampered.status, 401);

      // Expired leaf cert
      const expLeaf = await createDerCert({
        serial: 99,
        subjectCn: 'Expired Leaf',
        issuerCn: 'Test Apple WWDR',
        notBefore: new Date(nowMs - 86400_000 * 10),
        notAfter: new Date(nowMs - 3600_000),
        publicKey: leafKp.publicKey,
        signingPrivateKey: interKp.privateKey
      });
      const expiredPayload = await signEs256Jws({
        notificationType: 'DID_RENEW',
        notificationUUID: 'uuid-apple-exp',
        data: { bundleId: 'com.brightideas.curafit' }
      }, { x5c: [expLeaf.toString('base64'), interDer.toString('base64'), rootDer.toString('base64')] }, leafKp.privateKey);
      const resExpired = await postWebhook('/v1/webhooks/apple', { body: { signedPayload: expiredPayload } });
      assert.equal(resExpired.status, 401);

      // Wrong bundleId
      const wrongBundlePayload = await signEs256Jws({
        notificationType: 'DID_RENEW',
        notificationUUID: 'uuid-apple-bundle',
        data: { bundleId: 'com.evil.clone' }
      }, { x5c: x5cValid }, leafKp.privateKey);
      const resBundle = await postWebhook('/v1/webhooks/apple', { body: { signedPayload: wrongBundlePayload } });
      assert.equal(resBundle.status, 401);
    });

    await t.test('3. Google Pub/Sub OIDC verifies RS256 JWKS, audience, email_verified, email & fail-closed base64 (400)', async () => {
      const iat = Math.floor(nowMs / 1000);
      const goodBearer = await signRsaJwt({
        iss: 'https://accounts.google.com',
        aud: 'https://curafit-api.bright-ideas.workers.dev/v1/webhooks/google-play',
        email: 'curafit-pubsub@curafit.iam.gserviceaccount.com',
        email_verified: true,
        iat,
        exp: iat + 3600
      });

      const rtdnData = Buffer.from(JSON.stringify({
        subscriptionNotification: { notificationType: 13, purchaseToken: 'gp-tok-99', subscriptionId: 'curafit_pro.annual' }
      })).toString('base64');

      const resOk = await postWebhook('/v1/webhooks/google-play', {
        headers: { Authorization: `Bearer ${goodBearer}` },
        body: { message: { messageId: 'pubsub-msg-1', data: rtdnData } }
      });
      assert.equal(resOk.status, 200);
      const subRow = await db.prepare("SELECT status FROM coaching_subscriptions WHERE user_id='wh-gp-user'").first();
      assert.equal(subRow.status, 'expired');

      // Malformed base64 message.data -> 400 (never 500 or silent 200)
      const resBadB64 = await postWebhook('/v1/webhooks/google-play', {
        headers: { Authorization: `Bearer ${goodBearer}` },
        body: { message: { messageId: 'pubsub-msg-bad', data: '%%%not-base64%%%' } }
      });
      assert.equal(resBadB64.status, 400);

      // Wrong audience -> 401
      const badAudJwt = await signRsaJwt({
        iss: 'https://accounts.google.com',
        aud: 'https://other.worker.dev',
        email: 'curafit-pubsub@curafit.iam.gserviceaccount.com',
        email_verified: true,
        iat,
        exp: iat + 3600
      });
      const resBadAud = await postWebhook('/v1/webhooks/google-play', {
        headers: { Authorization: `Bearer ${badAudJwt}` },
        body: { message: { messageId: 'pubsub-msg-2', data: rtdnData } }
      });
      assert.equal(resBadAud.status, 401);

      // email_verified: false -> 401
      const unverifiedEmailJwt = await signRsaJwt({
        iss: 'https://accounts.google.com',
        aud: 'https://curafit-api.bright-ideas.workers.dev/v1/webhooks/google-play',
        email: 'curafit-pubsub@curafit.iam.gserviceaccount.com',
        email_verified: false,
        iat,
        exp: iat + 3600
      });
      const resUnverified = await postWebhook('/v1/webhooks/google-play', {
        headers: { Authorization: `Bearer ${unverifiedEmailJwt}` },
        body: { message: { messageId: 'pubsub-msg-3', data: rtdnData } }
      });
      assert.equal(resUnverified.status, 401);
    });
  } finally {
    await mf.dispose();
  }
});
