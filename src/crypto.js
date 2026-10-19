import crypto from 'node:crypto';

// SESSION_SECRET 하나에서 용도별 키를 따로 뽑아 쓴다.
export function deriveKeys(secret) {
  const ikm = secret ? Buffer.from(secret, 'utf8') : crypto.randomBytes(32);
  const derive = (label) =>
    Buffer.from(crypto.hkdfSync('sha256', ikm, 'ghe-html-viewer/v1', label, 32));
  return {
    session: derive('session'),
    state: derive('oauth-state'),
    cap: derive('capability'),
    capIv: derive('capability-iv'),
    etag: derive('etag'),
  };
}

// AES-256-GCM 으로 암호화 + 위변조 방지. 결과는 URL/쿠키에 그대로 넣을 수 있는 base64url.
// purpose 를 AAD 로 묶어서, 세션 쿠키를 링크 토큰 자리에 넣는 식의 바꿔치기를 막는다.
// ivKey 를 주면 IV 를 내용의 HMAC 으로 만든다(SIV 방식): 같은 내용이면 같은 토큰이 나와서
// 브라우저 캐시가 살고, 내용이 다르면 IV 도 달라서 GCM 의 IV 재사용 문제가 생기지 않는다.
export function seal(key, purpose, obj, { ivKey = null } = {}) {
  const json = JSON.stringify(obj);
  const iv = ivKey
    ? crypto.createHmac('sha256', ivKey).update(purpose).update('\0').update(json).digest().subarray(0, 12)
    : crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

export function unseal(key, purpose, token) {
  if (typeof token !== 'string' || token.length < 40 || token.length > 8192) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length < 29) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    const obj = JSON.parse(plain.toString('utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

export function randomId(bytes = 18) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function shortHash(key, value) {
  return crypto.createHmac('sha256', key).update(value).digest('base64url').slice(0, 22);
}
