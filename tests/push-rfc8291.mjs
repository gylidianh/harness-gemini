// Verifies the push sender against the published RFC, not against itself.
//
// RFC 8291 §5/Appendix A gives a fixed salt, sender key, receiver key, auth secret and the
// exact body a push service must receive. Matching that body byte for byte is the only local
// proof that a real browser will be able to decrypt what we send; there is no browser here to
// ask. VAPID is checked by verifying our own JWT with the public half.

import { createCipheriv, createDecipheriv, createECDH, createHmac, verify, createPublicKey } from 'node:crypto';
import {
  createVapidKeyPair, encryptPush, parseSubscription, vapidAuthorization, validateVapidKeys,
} from '../relay-server/push.mjs';

const results = [];
function check(name, condition, note = '') {
  results.push({ name, ok: Boolean(condition), note });
}

async function throws(fn) {
  try { await fn(); return ''; } catch (error) { return error?.message ?? String(error); }
}

const b64 = value => Buffer.from(value, 'base64url');

// ---- RFC 8291 Appendix A --------------------------------------------------------------
const VECTOR = {
  plaintext: 'When I grow up, I want to be a watermelon',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml'
    + 'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT'
    + 'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

const vectorBody = encryptPush({
  plaintext: VECTOR.plaintext,
  subscription: { endpoint: 'https://push.example.net/x', keys: { p256dh: VECTOR.uaPublic, auth: VECTOR.auth } },
  salt: b64(VECTOR.salt),
  sender: { privateKey: b64(VECTOR.asPrivate), publicKey: b64(VECTOR.asPublic) },
});

check(
  'RFC 8291 vector body matches byte for byte',
  vectorBody.toString('base64url') === VECTOR.body,
  vectorBody.toString('base64url') === VECTOR.body ? `${vectorBody.length} bytes` : `got ${vectorBody.toString('base64url')}`,
);

/**
 * The receive half, written from RFC 8291 §3.4 in the opposite direction: it reads the salt,
 * record size and sender key out of the header instead of assuming them. A real browser does
 * exactly this, so recovering the plaintext here is what proves the delimiter is in the right
 * place — the ciphertext never shows it directly.
 */
function decryptPush({ body, privateKey, auth }) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const sealed = body.subarray(21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(privateKey, 'base64url'));
  const secret = ecdh.computeSecret(asPublic);
  const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
  const expand = (prk, info, length) => hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info'), Buffer.from([0]), ecdh.getPublicKey(), asPublic]);
  const ikm = expand(hmac(Buffer.from(auth, 'base64url'), secret), keyInfo, 32);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0])]), 16);
  const nonce = expand(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce'), Buffer.from([0])]), 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
}

const recovered = decryptPush({ body: vectorBody, privateKey: VECTOR.uaPrivate, auth: VECTOR.auth });
check(
  'the receiver recovers the plaintext plus one 0x02 delimiter',
  recovered.equals(Buffer.concat([Buffer.from(VECTOR.plaintext, 'utf8'), Buffer.from([0x02])])),
  recovered.subarray(0, -1).toString('utf8'),
);
check('push body is 86 header + 42 padded + 16 tag', vectorBody.length === 144);

const roundTrip = encryptPush({
  plaintext: '需要你批准：node --check',
  subscription: { endpoint: 'https://push.example.net/send/abc', keys: { p256dh: VECTOR.uaPublic, auth: VECTOR.auth } },
});
check(
  'a message to a random subscription also round-trips',
  decryptPush({ body: roundTrip, privateKey: VECTOR.uaPrivate, auth: VECTOR.auth }).subarray(0, -1).toString('utf8') === '需要你批准：node --check',
);

const header = vectorBody.subarray(0, 86);
check('header is 86 octets', header.length === 86);
check('header carries the sender key', header.subarray(21, 86).equals(b64(VECTOR.asPublic)));
check('record size is 4096', header.readUInt32BE(16) === 4096);

// ---- envelope shape -------------------------------------------------------------------
const subscription = {
  endpoint: 'https://push.example.net/send/abc',
  keys: { p256dh: VECTOR.uaPublic, auth: VECTOR.auth },
};
const fresh = encryptPush({ plaintext: 'hello', subscription });
check('a fresh message uses a random salt', !fresh.subarray(0, 16).equals(b64(VECTOR.salt)));
check('a fresh message uses a fresh sender key', !fresh.subarray(21, 86).equals(b64(VECTOR.asPublic)));
check('two messages never share a salt', !encryptPush({ plaintext: 'hello', subscription }).subarray(0, 16)
  .equals(encryptPush({ plaintext: 'hello', subscription }).subarray(0, 16)));

// ---- input validation ------------------------------------------------------------------
check('refuses a plain-http endpoint', (await throws(() => parseSubscription({ endpoint: 'http://push.example.net/x', keys: { p256dh: VECTOR.uaPublic, auth: VECTOR.auth } }))).length > 0);
check('refuses a short auth secret', (await throws(() => parseSubscription({ endpoint: 'https://p.example/x', keys: { p256dh: VECTOR.uaPublic, auth: 'AAAA' } }))).length > 0);
check('refuses a key that is not 65 octets', (await throws(() => parseSubscription({ endpoint: 'https://p.example/x', keys: { p256dh: VECTOR.uaPublic.slice(0, 80), auth: VECTOR.auth } }))).length > 0);
check('refuses a key without the 0x04 prefix', (await throws(() => parseSubscription({ endpoint: 'https://p.example/x', keys: { p256dh: 'A' + VECTOR.uaPublic.slice(1), auth: VECTOR.auth } }))).length > 0);
check('refuses an empty payload', (await throws(() => encryptPush({ plaintext: '', subscription }))).length > 0);
check('refuses a payload over the push limit', (await throws(() => encryptPush({ plaintext: 'x'.repeat(4097), subscription }))).length > 0);

// ---- VAPID (RFC 8292) ------------------------------------------------------------------
const vapid = createVapidKeyPair();
check('vapid public key is 65 octets starting with 0x04', b64(vapid.publicKey).length === 65 && b64(vapid.publicKey)[0] === 0x04);
check('vapid keys validate', Boolean(validateVapidKeys(vapid)));
check('a corrupted private key is refused', (await throws(() => validateVapidKeys({ ...vapid, privateKey: 'AAAA' }))).length > 0);

const header401 = vapidAuthorization({ endpoint: 'https://push.example.net/send/abc', keys: vapid, subject: 'mailto:me@example.com', now: Date.UTC(2026, 0, 2, 3, 4, 5) });
check('authorization is a vapid header', header401.startsWith('vapid t='));
const [, tokenPart, keyPart] = /^vapid t=([^,]+),k=(.+)$/.exec(header401) ?? [];
check('authorization carries our public key', keyPart === vapid.publicKey);

const [jwtHeader, jwtClaims, jwtSignature] = String(tokenPart ?? '').split('.');
const decodedHeader = JSON.parse(Buffer.from(jwtHeader ?? '', 'base64url').toString('utf8'));
const decodedClaims = JSON.parse(Buffer.from(jwtClaims ?? '', 'base64url').toString('utf8'));
check('jwt header is alg ES256', decodedHeader.alg === 'ES256' && decodedHeader.typ === 'JWT');
check('audience is the push service origin', decodedClaims.aud === 'https://push.example.net');
check('subject is passed through', decodedClaims.sub === 'mailto:me@example.com');
check('expiry is twelve hours out', decodedClaims.exp === Math.floor(Date.UTC(2026, 0, 2, 3, 4, 5) / 1000) + 12 * 3600);

const jwk = createPublicKey({
  key: {
    kty: 'EC', crv: 'P-256',
    x: b64(vapid.publicKey).subarray(1, 33).toString('base64url'),
    y: b64(vapid.publicKey).subarray(33, 65).toString('base64url'),
  },
  format: 'jwk',
});
const signatureOk = verify(
  'sha256',
  Buffer.from(`${jwtHeader}.${jwtClaims}`),
  { key: jwk, dsaEncoding: 'ieee-p1363' },
  b64(jwtSignature),
);
check('jwt signature verifies with the public key', signatureOk);
check('jwt signature is 64 octets', b64(jwtSignature).length === 64);

const otherVapid = createVapidKeyPair();
const otherJwk = createPublicKey({
  key: {
    kty: 'EC', crv: 'P-256',
    x: b64(otherVapid.publicKey).subarray(1, 33).toString('base64url'),
    y: b64(otherVapid.publicKey).subarray(33, 65).toString('base64url'),
  },
  format: 'jwk',
});
check('a foreign key does not verify the signature', !verify(
  'sha256',
  Buffer.from(`${jwtHeader}.${jwtClaims}`),
  { key: otherJwk, dsaEncoding: 'ieee-p1363' },
  b64(jwtSignature),
));

const failures = results.filter(item => !item.ok);
for (const item of results) {
  console.log(`${item.ok ? 'ok  ' : 'FAIL'} ${item.name}${item.note ? ` — ${item.note}` : ''}`);
}
console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
if (failures.length) process.exitCode = 1;
