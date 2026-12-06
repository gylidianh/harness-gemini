// The receive half of RFC 8291, for tests that need to prove a real browser could read what
// the relay sent. It reads the salt, record size and sender key out of the header rather than
// assuming them, which is what a browser does.
//
// tests/push-rfc8291.mjs keeps its own copy on purpose: that file checks a published vector and
// must be able to fail on its own, without depending on a helper that could be edited to agree
// with the implementation it is testing.

import { createDecipheriv, createECDH, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const expand = (prk, info, length) => hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);

export function decryptPush({ body, privateKey, auth }) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const sealed = body.subarray(21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(privateKey, 'base64url'));
  const secret = ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info'), Buffer.from([0]), ecdh.getPublicKey(), asPublic]);
  const ikm = expand(hmac(Buffer.from(auth, 'base64url'), secret), keyInfo, 32);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0])]), 16);
  const nonce = expand(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce'), Buffer.from([0])]), 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const padded = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  // The trailing 0x02 delimiter is the last record marker, not part of the message.
  return padded.subarray(0, padded.length - 1);
}

/** A browser-shaped subscription: what pushManager.subscribe reports, plus the private half. */
export function subscriptionKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]);
  const auth = randomBytes(16).toString("base64url");
  return {
    // One auth secret, used both to subscribe and to decrypt: a second one would silently
    // make every decryption fail.
    auth,
    privateKey: privateKey.export({ format: "jwk" }).d,
    subscription: {
      endpoint: `https://push.example.net/send/${randomBytes(8).toString("hex")}`,
      keys: { p256dh: raw.toString("base64url"), auth },
    },
  };
}
