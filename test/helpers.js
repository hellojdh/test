import http from 'node:http';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createMockGhe } from './mock-ghe.js';

export const SECRET = 'test-secret-'.padEnd(48, 'x');

// 가짜 GHE + 이 서비스를 띄운다. clock.t 를 바꾸면 서비스의 현재 시각이 바뀐다.
export async function startStack({ mode = 'oauth', env = {}, ghe: gheOpts } = {}) {
  const mock = createMockGhe(gheOpts);
  const gheOrigin = await mock.listen();
  const clock = { t: Date.now() };
  const logs = [];
  let handler = null;
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const baseEnv = {
    GHE_URL: gheOrigin,
    GHE_API_URL: `${gheOrigin}/api/v3`,
    PUBLIC_URL: origin,
    SESSION_SECRET: SECRET,
    ACCESS_LOG: '1',
    ...(mode === 'oauth' ? { OAUTH_CLIENT_ID: 'cid', OAUTH_CLIENT_SECRET: 'csecret' } : { GHE_TOKEN: 'tok-svc' }),
    ...env,
  };
  const { cfg, errors } = loadConfig(baseEnv);
  if (errors.length) throw new Error(errors.join('\n'));
  const logger = { log: (m) => logs.push(m), error: (m) => logs.push(`ERR ${m?.stack || m}`), warn: (m) => logs.push(m) };
  handler = createApp(cfg, { now: () => clock.t, logger });

  return {
    origin,
    gheOrigin,
    mock,
    cfg,
    clock,
    logs,
    browser: () => new Browser(),
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      await mock.close();
    },
  };
}

const DEST_MODE = { document: 'navigate', iframe: 'navigate', empty: 'cors' };

// 쿠키를 기억하고 Sec-Fetch-* 헤더를 직접 지정할 수 있는 아주 작은 HTTP 클라이언트.
// (Node 의 fetch 는 sec-fetch-mode 를 마음대로 붙이고 경로를 정규화해서 테스트에 맞지 않는다)
export class Browser {
  constructor() {
    this.jar = new Map(); // host → Map(name → value)
  }

  cookiesFor(host) {
    if (!this.jar.has(host)) this.jar.set(host, new Map());
    return this.jar.get(host);
  }

  // url: 절대 URL. 경로는 그대로(정규화 없이) 보낸다.
  // dest: 'document' | 'iframe' | 'style' | 'script' | 'image' | 'empty'(fetch) | null(헤더 없음)
  request(url, { method = 'GET', dest = 'document', headers = {}, cookies = true, body } = {}) {
    const m = /^(https?:\/\/[^/]+)(\/.*)?$/.exec(url);
    if (!m) throw new Error(`bad url ${url}`);
    const u = new URL(m[1]);
    const path = m[2] || '/';
    const h = { ...headers };
    if (dest) {
      h['sec-fetch-dest'] = dest;
      h['sec-fetch-mode'] = DEST_MODE[dest] || 'no-cors';
      h['sec-fetch-site'] = 'none';
    }
    const jar = this.cookiesFor(u.host);
    if (cookies && jar.size > 0) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    return new Promise((resolve, reject) => {
      const req = http.request({ host: u.hostname, port: u.port, method, path, headers: h }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          for (const sc of [].concat(res.headers['set-cookie'] || [])) {
            const [pair, ...attrs] = sc.split(';');
            const i = pair.indexOf('=');
            const name = pair.slice(0, i).trim();
            const value = pair.slice(i + 1).trim();
            if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === '') jar.delete(name);
            else jar.set(name, value);
          }
          const buf = Buffer.concat(chunks);
          resolve({ url, status: res.statusCode, headers: res.headers, body: buf, text: buf.toString('utf8') });
        });
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  // 리다이렉트를 따라간다. 반환: 마지막 응답 + 거쳐 간 주소들.
  async follow(url, opts = {}, max = 15) {
    const chain = [];
    let current = url;
    for (let i = 0; i < max; i++) {
      const res = await this.request(current, opts);
      chain.push({ url: current, status: res.status, location: res.headers.location });
      if (res.status < 300 || res.status >= 400 || !res.headers.location) return { ...res, chain };
      current = new URL(res.headers.location, current).href.replace(/^(https?:\/\/[^/]+)/, '$1');
      // 상대 Location 이 정규화되지 않도록 원문 경로를 이어 붙인다.
      if (res.headers.location.startsWith('/')) current = new URL(current).origin + res.headers.location;
    }
    throw new Error(`too many redirects: ${chain.map((c) => c.url).join(' -> ')}`);
  }
}

// /_c/<토큰>/... 주소에서 상대 경로를 브라우저처럼 푼다.
export function resolveRelative(base, rel) {
  return new URL(rel, base).href;
}
