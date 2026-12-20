// Verifies the X-Twilio-Signature header so only Twilio can hit the voice webhooks.
// Algorithm: base64(HMAC-SHA1(authToken, fullUrl + each POST param name+value, sorted by name)).
import crypto from 'node:crypto';

export function computeSignature(authToken, url, params = {}) {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  return crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

export function isValidSignature(authToken, signature, url, params) {
  if (!authToken || !signature) return false;
  const expected = computeSignature(authToken, url, params);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
