// Shared WebCrypto & Outbound HTTP Utilities for External Providers
// Centralizes PEM/DER parsing, ES256/X.509 ASSN v2 verification, Google JWKS RS256 OIDC verification,
// cached Google Service Account OAuth2 tokens, and bounded-timeout outbound fetch.

import { base64UrlEncodeBytes } from './auth.mjs';
import { createApiError } from './logger.mjs';

const GOOGLE_TOKEN_CACHE = new Map();
const GOOGLE_TOKEN_TTL_BUFFER_MS = 5 * 60 * 1000;
const JWKS_CACHE = new Map();
export const DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS = 8000;

export const APPLE_ROOT_CA_G3_SHA256 = '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179';

export function fetchWithTimeout(url, init = {}, timeoutMs = DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  return fetch(url, signal && !init.signal ? { ...init, signal } : init);
}

export function pemToDer(pem) {
  const clean = String(pem || '').replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export function b64ToBytes(str, urlSafe = false) {
  let b64 = String(str || '').trim();
  if (urlSafe) {
    b64 = b64.replace(/-/g, '+').replace(/_/g, '/');
  }
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256HexBytes(bytes) {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function signEs256Jwt({ header, payload, privateKeyPem }) {
  const enc = new TextEncoder();
  const h = base64UrlEncodeBytes(enc.encode(JSON.stringify({ alg: 'ES256', ...header })));
  const p = base64UrlEncodeBytes(enc.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(privateKeyPem),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${h}.${p}`));
  return `${h}.${p}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

export async function getGoogleServiceAccountToken(serviceAccountJson, scope, timeoutMs = DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS) {
  const sa = typeof serviceAccountJson === 'string' ? JSON.parse(serviceAccountJson) : serviceAccountJson;
  if (!sa?.client_email || !sa?.private_key) {
    throw new Error('Invalid Google service account credentials.');
  }
  const cacheKey = `${sa.client_email}:${scope}`;
  const cached = GOOGLE_TOKEN_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + GOOGLE_TOKEN_TTL_BUFFER_MS) {
    return { accessToken: cached.accessToken, projectId: sa.project_id || null };
  }
  const enc = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const header = base64UrlEncodeBytes(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = base64UrlEncodeBytes(enc.encode(JSON.stringify({
    iss: sa.client_email,
    scope,
    aud: tokenUri,
    iat: now,
    exp: now + 3600
  })));
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${header}.${claim}`));
  const assertion = `${header}.${claim}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
  const res = await fetchWithTimeout(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString()
  }, timeoutMs);
  if (!res.ok) throw new Error(`Google OAuth token exchange failed (${res.status})`);
  const data = await res.json();
  if (typeof data?.access_token !== 'string' || !data.access_token.trim()) {
    throw new Error('Google OAuth token response missing access_token.');
  }
  const expiresInMs = Math.max(60, Number(data?.expires_in || 3600)) * 1000;
  GOOGLE_TOKEN_CACHE.set(cacheKey, { accessToken: data.access_token, expiresAt: Date.now() + expiresInMs });
  return { accessToken: data.access_token, projectId: sa.project_id || null };
}

// --- Shared JWKS RS256 JWT Verification (Google OIDC & Google Cloud Pub/Sub) ---

async function loadJwks(jwksUrl, jwksOverride, forceRefresh = false, cacheTtlMs = 300_000) {
  if (jwksOverride) {
    return typeof jwksOverride === 'string' ? JSON.parse(jwksOverride) : jwksOverride;
  }
  const cached = JWKS_CACHE.get(jwksUrl);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.jwks;
  }
  let res;
  try {
    res = await fetchWithTimeout(jwksUrl);
  } catch {
    throw createApiError('Unable to fetch JWKS verification keys.', 503, { code: 'AUTH_JWKS_UNAVAILABLE', retryable: true });
  }
  if (!res.ok) {
    throw createApiError('Unable to fetch JWKS verification keys.', 503, { code: 'AUTH_JWKS_UNAVAILABLE', retryable: true });
  }
  const jwks = await res.json();
  JWKS_CACHE.set(jwksUrl, { jwks, expiresAt: Date.now() + cacheTtlMs });
  return jwks;
}

export async function verifyRs256JwtWithJwks(
  jwt,
  {
    jwksUrl = 'https://www.googleapis.com/oauth2/v3/certs',
    expectedIssuers = null,
    expectedAudience = null,
    nowSec = Math.floor(Date.now() / 1000),
    jwksOverride = null,
    cacheTtlMs = 300_000
  } = {}
) {
  const parts = String(jwt || '').trim().split('.');
  if (parts.length !== 3) {
    throw new Error('JWT must contain 3 segments.');
  }
  const dec = new TextDecoder('utf-8', { fatal: true });
  const header = JSON.parse(dec.decode(b64ToBytes(parts[0], true)));
  const payload = JSON.parse(dec.decode(b64ToBytes(parts[1], true)));
  const sigBytes = b64ToBytes(parts[2], true);
  if (header?.alg !== 'RS256') {
    throw new Error('Unexpected JWT signing algorithm.');
  }

  let jwks = await loadJwks(jwksUrl, jwksOverride, false, cacheTtlMs);
  let jwk = header.kid ? (jwks?.keys || []).find(k => k.kid === header.kid) : (jwks?.keys || [])[0];
  if (!jwk && header.kid && !jwksOverride) {
    jwks = await loadJwks(jwksUrl, null, true, cacheTtlMs);
    jwk = (jwks?.keys || []).find(k => k.kid === header.kid);
  }
  if (!jwk) {
    throw new Error('Matching JWKS verification key not found.');
  }
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, sigBytes, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!valid) {
    throw new Error('Invalid JWT RS256 signature.');
  }
  if (typeof payload.exp !== 'number' || nowSec > payload.exp + 60) {
    throw new Error('JWT has expired.');
  }
  if (typeof payload.nbf === 'number' && nowSec + 60 < payload.nbf) {
    throw new Error('JWT is not yet valid.');
  }
  if (Array.isArray(expectedIssuers) && expectedIssuers.length > 0 && !expectedIssuers.includes(payload.iss)) {
    throw new Error('JWT issuer mismatch.');
  }
  if (expectedAudience && payload.aud !== expectedAudience) {
    throw new Error('JWT audience mismatch.');
  }
  return { header, payload };
}

export async function verifyGooglePubSubOidc(authHeader, env, nowMs = Date.now()) {
  const match = String(authHeader || '').trim().match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw new Error('Missing Pub/Sub Bearer OIDC token.');
  }
  const expectedAudience = String(env?.GOOGLE_PUBSUB_OIDC_AUDIENCE || '').trim();
  const expectedEmail = String(env?.GOOGLE_PUBSUB_SERVICE_ACCOUNT_EMAIL || '').trim();
  const jwksOverride = env?.GOOGLE_JWKS_JSON || env?.OAUTH_GOOGLE_JWKS_JSON || null;
  const { payload } = await verifyRs256JwtWithJwks(match[1], {
    jwksUrl: env?.OAUTH_GOOGLE_JWKS_URI || 'https://www.googleapis.com/oauth2/v3/certs',
    expectedIssuers: ['https://accounts.google.com', 'accounts.google.com'],
    expectedAudience: expectedAudience || null,
    nowSec: Math.floor(nowMs / 1000),
    jwksOverride
  });
  if (payload.email_verified !== true) {
    throw new Error('Pub/Sub OIDC service account email is not verified.');
  }
  if (expectedEmail && payload.email !== expectedEmail) {
    throw new Error('Pub/Sub OIDC service account email mismatch.');
  }
  return payload;
}

// --- Pure WebCrypto ASN.1/DER X.509 + ES256 Verification (Apple ASSN v2) ---

function readAsn1Tlv(bytes, offset = 0) {
  if (offset >= bytes.length) throw new Error('ASN.1 unexpected end of buffer.');
  const tag = bytes[offset];
  let lenByte = bytes[offset + 1];
  if (lenByte === undefined || lenByte === 0x80) throw new Error('Unsupported ASN.1 length.');
  let length = 0;
  let contentStart = offset + 2;
  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const octets = lenByte & 0x7f;
    if (octets === 0 || octets > 4 || offset + 2 + octets > bytes.length) {
      throw new Error('Invalid ASN.1 multi-byte length.');
    }
    for (let i = 0; i < octets; i++) {
      length = (length << 8) | bytes[offset + 2 + i];
    }
    contentStart = offset + 2 + octets;
  }
  const end = contentStart + length;
  if (end > bytes.length) throw new Error('ASN.1 element exceeds buffer.');
  return { tag, start: offset, contentStart, end, length };
}

function listAsn1Children(bytes, parentTlv) {
  const children = [];
  let pos = parentTlv.contentStart;
  while (pos < parentTlv.end) {
    const child = readAsn1Tlv(bytes, pos);
    children.push(child);
    pos = child.end;
  }
  if (pos !== parentTlv.end) throw new Error('ASN.1 sequence alignment error.');
  return children;
}

function decodeAsn1Oid(bytes, tlv) {
  if (tlv.tag !== 0x06 || tlv.length < 1) throw new Error('Expected ASN.1 OID.');
  const first = bytes[tlv.contentStart];
  const parts = [Math.floor(first / 40), first % 40];
  let val = 0;
  for (let i = tlv.contentStart + 1; i < tlv.end; i++) {
    const b = bytes[i];
    val = (val << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) {
      parts.push(val);
      val = 0;
    }
  }
  return parts.join('.');
}

function decodeAsn1TimeMs(bytes, tlv) {
  const str = new TextDecoder().decode(bytes.subarray(tlv.contentStart, tlv.end));
  if (tlv.tag === 0x17) {
    // UTCTime: YYMMDDHHMMSSZ
    const m = str.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
    if (!m) throw new Error('Invalid UTCTime.');
    const yy = Number(m[1]);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    return Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  if (tlv.tag === 0x18) {
    // GeneralizedTime: YYYYMMDDHHMMSSZ
    const m = str.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z$/);
    if (!m) throw new Error('Invalid GeneralizedTime.');
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  throw new Error('Unexpected X.509 time tag.');
}

function derEcdsaSigToP1363(derBytes, coordLen) {
  const seq = readAsn1Tlv(derBytes, 0);
  if (seq.tag !== 0x30) throw new Error('Invalid DER ECDSA signature.');
  const parts = listAsn1Children(derBytes, seq);
  if (parts.length !== 2 || parts[0].tag !== 0x02 || parts[1].tag !== 0x02) {
    throw new Error('Invalid ECDSA r/s integers.');
  }
  const out = new Uint8Array(coordLen * 2);
  for (let idx = 0; idx < 2; idx++) {
    let raw = derBytes.subarray(parts[idx].contentStart, parts[idx].end);
    while (raw.length > coordLen && raw[0] === 0x00) raw = raw.subarray(1);
    if (raw.length > coordLen) throw new Error('ECDSA coordinate overflow.');
    out.set(raw, idx * coordLen + (coordLen - raw.length));
  }
  return out;
}

function parseX509CertificateDer(derBytes) {
  const certTlv = readAsn1Tlv(derBytes, 0);
  if (certTlv.tag !== 0x30 || certTlv.end !== derBytes.length) throw new Error('Invalid X.509 certificate.');
  const certParts = listAsn1Children(derBytes, certTlv);
  if (certParts.length !== 3) throw new Error('Invalid X.509 top-level fields.');

  const [tbsTlv, sigAlgTlv, sigValTlv] = certParts;
  const tbsBytes = derBytes.subarray(tbsTlv.start, tbsTlv.end);
  const tbsFields = listAsn1Children(derBytes, tbsTlv);

  let idx = 0;
  if (tbsFields[0]?.tag === 0xa0) idx = 1; // optional explicit [0] version
  // serialNumber(idx), signature(idx+1), issuer(idx+2), validity(idx+3), subject(idx+4), spki(idx+5)
  const validityTlv = tbsFields[idx + 3];
  const spkiTlv = tbsFields[idx + 5];
  if (!validityTlv || !spkiTlv) throw new Error('Missing X.509 validity or SPKI.');

  const validityTimes = listAsn1Children(derBytes, validityTlv);
  const notBeforeMs = decodeAsn1TimeMs(derBytes, validityTimes[0]);
  const notAfterMs = decodeAsn1TimeMs(derBytes, validityTimes[1]);

  const spkiBytes = derBytes.slice(spkiTlv.start, spkiTlv.end);
  const spkiChildren = listAsn1Children(derBytes, spkiTlv);
  const spkiAlgChildren = listAsn1Children(derBytes, spkiChildren[0]);
  const keyOid = decodeAsn1Oid(derBytes, spkiAlgChildren[0]);
  const keyParamOid = spkiAlgChildren[1]?.tag === 0x06 ? decodeAsn1Oid(derBytes, spkiAlgChildren[1]) : null;

  const sigAlgChildren = listAsn1Children(derBytes, sigAlgTlv);
  const sigAlgOid = decodeAsn1Oid(derBytes, sigAlgChildren[0]);

  if (sigValTlv.tag !== 0x03 || sigValTlv.length < 2) throw new Error('Invalid X.509 signature BIT STRING.');
  const sigBitString = derBytes.subarray(sigValTlv.contentStart + 1, sigValTlv.end); // skip unused-bits byte

  return {
    derBytes,
    tbsBytes,
    notBeforeMs,
    notAfterMs,
    spkiBytes,
    keyOid,
    keyParamOid,
    sigAlgOid,
    sigBitString
  };
}

async function importSpkiPublicKey(parsedCert) {
  if (parsedCert.keyOid === '1.2.840.10045.2.1') {
    const namedCurve = parsedCert.keyParamOid === '1.3.132.0.34' ? 'P-384' : 'P-256';
    return crypto.subtle.importKey('spki', parsedCert.spkiBytes, { name: 'ECDSA', namedCurve }, false, ['verify']);
  }
  if (parsedCert.keyOid === '1.2.840.113549.1.1.1') {
    return crypto.subtle.importKey('spki', parsedCert.spkiBytes, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  }
  throw new Error(`Unsupported X.509 key algorithm OID: ${parsedCert.keyOid}`);
}

async function verifyCertSignedBy(childCert, issuerCert) {
  const key = await importSpkiPublicKey(issuerCert);
  if (childCert.sigAlgOid === '1.2.840.10045.4.3.2') {
    const p1363 = derEcdsaSigToP1363(childCert.sigBitString, issuerCert.keyParamOid === '1.3.132.0.34' ? 48 : 32);
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, p1363, childCert.tbsBytes);
  }
  if (childCert.sigAlgOid === '1.2.840.10045.4.3.3') {
    const p1363 = derEcdsaSigToP1363(childCert.sigBitString, issuerCert.keyParamOid === '1.3.132.0.34' ? 48 : 32);
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-384' }, key, p1363, childCert.tbsBytes);
  }
  if (childCert.sigAlgOid === '1.2.840.113549.1.1.11') {
    return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, childCert.sigBitString, childCert.tbsBytes);
  }
  throw new Error(`Unsupported X.509 signature OID: ${childCert.sigAlgOid}`);
}

export async function verifyAppleJwsWithX5c(jws, { trustedRootPins = [], nowMs = Date.now() } = {}) {
  const parts = String(jws || '').trim().split('.');
  if (parts.length !== 3) throw new Error('Apple JWS must have 3 segments.');
  const dec = new TextDecoder('utf-8', { fatal: true });
  const header = JSON.parse(dec.decode(b64ToBytes(parts[0], true)));
  const payload = JSON.parse(dec.decode(b64ToBytes(parts[1], true)));
  const sigBytes = b64ToBytes(parts[2], true);

  if (header?.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length < 2 || header.x5c.length > 5) {
    throw new Error('Apple JWS requires ES256 and a valid x5c certificate chain.');
  }

  const parsedChain = header.x5c.map(certB64 => parseX509CertificateDer(b64ToBytes(certB64, false)));
  for (const cert of parsedChain) {
    if (nowMs < cert.notBeforeMs || nowMs > cert.notAfterMs) {
      throw new Error('Certificate in Apple x5c chain is expired or not yet valid.');
    }
  }

  const pins = new Set([APPLE_ROOT_CA_G3_SHA256, ...trustedRootPins.map(p => String(p).trim().toLowerCase())]);
  const rootCert = parsedChain[parsedChain.length - 1];
  const rootFp = (await sha256HexBytes(rootCert.derBytes)).toLowerCase();
  if (!pins.has(rootFp)) {
    throw new Error('Apple x5c root certificate is not pinned to a trusted Root CA.');
  }

  for (let i = 0; i < parsedChain.length - 1; i++) {
    const ok = await verifyCertSignedBy(parsedChain[i], parsedChain[i + 1]);
    if (!ok) throw new Error(`Apple x5c chain link ${i} signature verification failed.`);
  }

  const leafKey = await importSpkiPublicKey(parsedChain[0]);
  const sigValid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    leafKey,
    sigBytes,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!sigValid) {
    throw new Error('Apple JWS ES256 signature verification failed.');
  }
  return { header, payload };
}
