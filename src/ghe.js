import { encodePath, encodeSegment, isSha } from './paths.js';

export class GheError extends Error {
  // kind: 'auth' (토큰 만료/무효), 'sso', 'rate', 'forbidden', 'toolarge', 'busy' (서버 메모리 한도), 'upstream'
  constructor(kind, message, { status = 0, ssoUrl = null } = {}) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.ssoUrl = ssoUrl;
  }
}

const USER_AGENT = 'ghe-html-viewer';

export class GheClient {
  constructor(cfg, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.now = now;
    // GHE 에 동시에 보내는 요청 수 제한 (GHE 의 secondary rate limit·부하 보호)
    this.slots = new Semaphore(cfg.gheConcurrency || 32, 2000);
    // 호출 한도에 걸린 토큰은 풀릴 때까지 GHE 에 다시 묻지 않는다 (계속 두드리면 차단될 수 있음)
    this.blockedUntil = new Map();
  }

  #checkBlocked(token) {
    const until = this.blockedUntil.get(token || '');
    if (!until) return;
    const left = Math.ceil((until - this.now()) / 1000);
    if (left > 0) throw Object.assign(new GheError('rate', 'GHE API 호출 한도를 초과했습니다. 잠시 후 다시 시도하세요.', { status: 429 }), { retryAfter: left });
    this.blockedUntil.delete(token || '');
  }

  async #api(path, token, { accept = 'application/vnd.github+json', timeoutMs } = {}) {
    this.#checkBlocked(token);
    const headers = { Accept: accept, 'User-Agent': USER_AGENT };
    if (token) headers.Authorization = `Bearer ${token}`;
    return this.#limitedFetch(this.cfg.apiUrl + path, { headers, redirect: 'follow' }, timeoutMs ?? this.cfg.gheTimeoutMs, () =>
      // 슬롯을 기다리는 사이에 한도에 걸렸을 수 있다 (줄 서 있던 요청이 한꺼번에 GHE 를 두드리지 않게)
      this.#checkBlocked(token),
    );
  }

  // 동시 요청 수 제한 + 타임아웃. 본문을 다 읽거나 취소하거나 타임아웃이 나면 슬롯을 돌려준다.
  async #limitedFetch(url, init, timeoutMs, afterAcquire) {
    const release = await this.slots.acquire();
    const signal = AbortSignal.timeout(timeoutMs);
    // 어떤 경로로든 본문을 놓쳐도 타임아웃 뒤에는 슬롯이 돌아온다 (release 는 한 번만 동작)
    signal.addEventListener('abort', release, { once: true });
    let res;
    try {
      afterAcquire?.();
      res = await this.fetch(url, { ...init, signal });
    } catch (err) {
      release();
      if (err instanceof GheError) throw err;
      throw new GheError('upstream', `GHE 에 연결하지 못했습니다: ${err.cause?.code || err.name || err.message}`);
    }
    return withRelease(res, release);
  }

  // 응답 상태를 공통 에러로 바꾼다. 404 는 호출한 쪽에서 의미가 달라서 여기서 처리하지 않는다.
  async #fail(res, token) {
    const body = await res.text().catch(() => '');
    let msg = '';
    let errors = [];
    try {
      const j = JSON.parse(body);
      msg = j.message || '';
      errors = Array.isArray(j.errors) ? j.errors : [];
    } catch {}
    if (res.status === 401) throw new GheError('auth', 'GHE 인증이 만료되었습니다.', { status: 401 });
    if (res.status === 403 || res.status === 429) {
      const sso = res.headers.get('x-github-sso');
      if (sso) {
        const m = /url=(\S+)/.exec(sso);
        throw new GheError('sso', '이 조직은 SAML SSO 승인이 필요합니다.', { status: 403, ssoUrl: m ? m[1] : null });
      }
      if (res.status === 429 || res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(msg)) {
        const retryAfter = this.#retryAfterSec(res);
        this.blockedUntil.set(token || '', this.now() + retryAfter * 1000);
        if (this.blockedUntil.size > 10000) this.blockedUntil.clear();
        throw Object.assign(new GheError('rate', 'GHE API 호출 한도를 초과했습니다. 잠시 후 다시 시도하세요.', { status: 429 }), { retryAfter });
      }
      if (/too large/i.test(msg) || errors.some((e) => e?.code === 'too_large')) {
        throw new GheError('toolarge', '파일이 너무 큽니다.', { status: 403 });
      }
      if (/not accessible by integration/i.test(msg)) {
        throw new GheError('forbidden', 'GitHub App 이 이 조직/저장소에 설치되어 있지 않거나 Contents 읽기 권한이 없습니다. GHE 관리자에게 앱 설치를 요청하세요.', { status: 403 });
      }
      throw new GheError('forbidden', msg || '접근 권한이 없습니다.', { status: 403 });
    }
    throw new GheError('upstream', `GHE 오류 (${res.status}) ${msg}`.trim(), { status: res.status });
  }

  // Retry-After(초) 또는 x-ratelimit-reset(epoch 초). 없으면 60초. 최대 1시간.
  #retryAfterSec(res) {
    const ra = Number(res.headers.get('retry-after'));
    if (Number.isFinite(ra) && ra > 0) return Math.min(3600, Math.ceil(ra));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if (Number.isFinite(reset) && reset > 0) return Math.min(3600, Math.max(1, Math.ceil(reset - this.now() / 1000)));
    return 60;
  }

  #repoPath(owner, repo) {
    return `/repos/${encodeSegment(owner)}/${encodeSegment(repo)}`;
  }

  // 브랜치/태그/커밋 이름 → 커밋 SHA. 없으면 null.
  async resolveCommit(owner, repo, ref, token) {
    const refPath = ref.split('/').map(encodeSegment).join('/');
    const res = await this.#api(`${this.#repoPath(owner, repo)}/commits/${refPath}`, token, {
      accept: 'application/vnd.github.sha',
    });
    if (res.ok) {
      const text = (await res.text()).trim();
      if (isSha(text)) return text;
      // 일부 버전은 sha 미디어 타입 대신 JSON 을 돌려준다.
      try {
        const sha = JSON.parse(text).sha;
        if (isSha(sha)) return sha;
      } catch {}
      throw new GheError('upstream', 'GHE 가 커밋 SHA 를 돌려주지 않았습니다.');
    }
    if (res.status === 404 || res.status === 422 || res.status === 409) {
      await res.body?.cancel();
      return null;
    }
    return this.#fail(res, token);
  }

  // prefix 로 시작하는 브랜치·태그 이름들 (예: 'feature' → ['feature/x', 'feature-y']). 저장소가 없으면 null.
  async matchingRefNames(owner, repo, prefix, token) {
    const names = [];
    for (const kind of ['heads', 'tags']) {
      const res = await this.#api(`${this.#repoPath(owner, repo)}/git/matching-refs/${kind}/${encodeSegment(prefix)}`, token);
      if (res.status === 404 || res.status === 409) {
        await res.body?.cancel();
        if (kind === 'heads') return null;
        continue;
      }
      if (!res.ok) return this.#fail(res, token);
      const list = await res.json();
      if (!Array.isArray(list)) continue;
      for (const r of list) {
        const ref = typeof r?.ref === 'string' ? r.ref : '';
        const name = ref.replace(/^refs\/(heads|tags)\//, '');
        if (name !== ref) names.push(name);
      }
    }
    return names;
  }

  // 저장소 정보 (default_branch 등). 없거나 권한이 없으면 null.
  async getRepo(owner, repo, token) {
    const res = await this.#api(this.#repoPath(owner, repo), token);
    if (res.ok) return res.json();
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    return this.#fail(res, token);
  }

  // 파일 또는 디렉터리 내용.
  //   { kind: 'file', bytes } | { kind: 'dir', entries: [{name, type, size}] } | { kind: 'missing' }
  //   | { kind: 'symlink', target } (파일이 아닌 곳을 가리키는 링크) | { kind: 'unsupported', reason }
  // reserve(bytes): 내용을 받기 전에 호출해서 서버 메모리 한도를 확인한다 (넘으면 GheError('busy') 를 던짐).
  async getContent(owner, repo, sha, pathSegments, token, { reserve } = {}) {
    const sub = pathSegments.length > 0 ? `/${encodePath(pathSegments)}` : '';
    const apiPath = `${this.#repoPath(owner, repo)}/contents${sub}?ref=${sha}`;
    const res = await this.#api(apiPath, token);
    if (res.status === 404) {
      await res.body?.cancel();
      return { kind: 'missing' };
    }
    let meta;
    if (res.ok) {
      meta = await res.json();
    } else {
      try {
        return await this.#fail(res, token);
      } catch (err) {
        // 2022년 이전 GHES 는 1MB 넘는 파일의 JSON 요청에 403 too_large 를 준다. raw 로는 100MB 까지 받을 수 있다.
        if (!(err instanceof GheError) || err.kind !== 'toolarge') throw err;
        return this.#getRawOnly(apiPath, token, reserve);
      }
    }

    if (Array.isArray(meta)) {
      return {
        kind: 'dir',
        entries: meta.map((e) => ({ name: String(e.name), type: String(e.type), size: Number(e.size) || 0 })),
      };
    }
    if (meta.type === 'submodule') return { kind: 'unsupported', reason: '서브모듈은 열 수 없습니다.' };
    if (meta.type === 'symlink') return { kind: 'symlink', target: String(meta.target || '') };
    if (meta.type !== 'file') return { kind: 'unsupported', reason: `지원하지 않는 항목입니다 (${meta.type}).` };

    const size = Number(meta.size) || 0;
    if (size > this.cfg.maxFileBytes) {
      throw new GheError('toolarge', `파일이 너무 큽니다 (${Math.round(size / 1048576)}MB).`);
    }
    reserve?.(size);

    let bytes;
    if (meta.encoding === 'base64' && typeof meta.content === 'string' && (meta.content.length > 0 || size === 0)) {
      bytes = Buffer.from(meta.content, 'base64');
    } else {
      // 1MB 가 넘는 파일은 JSON 에 내용이 없어서 raw 로 한 번 더 받는다.
      const res = await this.#api(apiPath, token, { accept: 'application/vnd.github.v3.raw', timeoutMs: this.#longTimeout() });
      if (!res.ok) return this.#fail(res, token);
      bytes = await this.#readLimited(res);
    }
    if (isLfsPointer(bytes)) {
      // LFS 포인터면 download_url(미디어 호스트)에서 실제 내용을 받는다. 리포트 이미지에 흔하다.
      // 실제 크기는 포인터 안에 있으므로 그만큼 메모리 한도를 따로 예약한다.
      const lfsSize = lfsPointerSize(bytes);
      if (lfsSize > this.cfg.maxFileBytes) throw new GheError('toolarge', `파일이 너무 큽니다 (${Math.round(lfsSize / 1048576)}MB).`);
      reserve?.(lfsSize || this.cfg.maxFileBytes);
      const real = await this.#getLfs(meta.download_url, token);
      if (!real) return { kind: 'unsupported', reason: 'Git LFS 로 저장된 파일인데 실제 내용이 서버에 없습니다.' };
      bytes = real;
    }
    return { kind: 'file', bytes };
  }

  async #getRawOnly(apiPath, token, reserve) {
    const res = await this.#api(apiPath, token, { accept: 'application/vnd.github.v3.raw', timeoutMs: this.#longTimeout() });
    if (!res.ok) return this.#fail(res, token);
    const len = Number(res.headers.get('content-length') || 0);
    try {
      reserve?.(len > 0 ? len : this.cfg.maxFileBytes);
    } catch (err) {
      // 본문을 취소해야 GHE 동시 요청 슬롯이 돌아온다
      await res.body?.cancel();
      throw err;
    }
    const bytes = await this.#readLimited(res);
    if (isLfsPointer(bytes)) return { kind: 'unsupported', reason: 'Git LFS 로 저장된 파일인데 실제 내용을 받지 못했습니다 (오래된 GHES).' };
    return { kind: 'file', bytes };
  }

  #longTimeout() {
    return Math.max(this.cfg.gheTimeoutMs, 120000);
  }

  // download_url 은 GHE 응답에서 온 값이지만, 그래도 GHE(또는 그 하위 도메인)로만 요청한다.
  isGheOwnedUrl(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    const ghe = new URL(this.cfg.gheUrl);
    if (u.protocol !== ghe.protocol || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    const gheHost = ghe.hostname.toLowerCase();
    if (host === gheHost || host.endsWith(`.${gheHost}`)) return u.port === ghe.port;
    return gheHost === 'github.com' && /(^|\.)githubusercontent\.com$/.test(host);
  }

  // 결과가 늘 같은 경우(GHE 가 아닌 주소, 404, 여전히 포인터)만 null 을 돌려줘서 'unsupported' 로 캐시되게 하고,
  // 일시적인 실패(연결 오류, 5xx, 429, 권한)는 오류로 던져서 캐시되지 않고 새로 고치면 다시 시도하게 한다.
  async #getLfs(downloadUrl, token) {
    if (typeof downloadUrl !== 'string' || !this.isGheOwnedUrl(downloadUrl)) return null;
    this.#checkBlocked(token);
    const res = await this.#limitedFetch(
      downloadUrl,
      {
        headers: { 'User-Agent': USER_AGENT, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        redirect: 'follow', // 저장소(S3 등)로 가는 다른 출처 리다이렉트에서는 fetch 가 Authorization 을 떼어 낸다
      },
      this.#longTimeout(),
    );
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 401) throw new GheError('auth', 'GHE 인증이 만료되었습니다.', { status: 401 });
      throw new GheError('upstream', `Git LFS 파일을 받지 못했습니다 (${res.status}). 잠시 후 다시 시도하세요.`, { status: res.status });
    }
    const bytes = await this.#readLimited(res);
    return isLfsPointer(bytes) ? null : bytes;
  }

  async #readLimited(res) {
    const len = Number(res.headers.get('content-length') || 0);
    if (len > this.cfg.maxFileBytes) {
      await res.body?.cancel();
      throw new GheError('toolarge', '파일이 너무 큽니다.');
    }
    // 길이를 알면 한 번에 할당해서 조각을 모았다가 합치는 2배 메모리 사용을 피한다.
    let buf = Buffer.allocUnsafe(len > 0 ? len : 65536);
    let total = 0;
    for await (const chunk of res.body) {
      if (total + chunk.length > this.cfg.maxFileBytes) throw new GheError('toolarge', '파일이 너무 큽니다.');
      if (total + chunk.length > buf.length) {
        const bigger = Buffer.allocUnsafe(Math.min(this.cfg.maxFileBytes, Math.max(buf.length * 2, total + chunk.length)));
        buf.copy(bigger, 0, 0, total);
        buf = bigger;
      }
      buf.set(chunk, total);
      total += chunk.length;
    }
    return total === buf.length ? buf : Buffer.from(buf.subarray(0, total));
  }

  // ---- OAuth ----

  authorizeUrl({ state, redirectUri }) {
    const u = new URL('/login/oauth/authorize', this.cfg.gheUrl);
    u.searchParams.set('client_id', this.cfg.oauth.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    if (this.cfg.oauth.scope) u.searchParams.set('scope', this.cfg.oauth.scope);
    u.searchParams.set('state', state);
    u.searchParams.set('allow_signup', 'false');
    return u.href;
  }

  async exchangeCode(code, redirectUri) {
    let res;
    try {
      res = await this.fetch(new URL('/login/oauth/access_token', this.cfg.gheUrl).href, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': USER_AGENT,
        },
        body: new URLSearchParams({
          client_id: this.cfg.oauth.clientId,
          client_secret: this.cfg.oauth.clientSecret,
          code,
          redirect_uri: redirectUri,
        }),
        signal: AbortSignal.timeout(this.cfg.gheTimeoutMs),
      });
    } catch (err) {
      throw new GheError('upstream', `GHE 에 연결하지 못했습니다: ${err.cause?.code || err.message}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      const err = new GheError('upstream', `로그인에 실패했습니다: ${data.error_description || data.error || res.status}`);
      err.oauthError = typeof data.error === 'string' ? data.error : '';
      throw err;
    }
    return { accessToken: data.access_token, expiresIn: Number(data.expires_in) || 0 };
  }

  async getUser(token) {
    const res = await this.#api('/user', token);
    if (!res.ok) return this.#fail(res, token);
    const u = await res.json();
    return { id: String(u.id), login: String(u.login) };
  }

  // 로그아웃할 때 이 브라우저용으로 발급된 토큰을 GHE 에서도 폐기한다 (실패해도 무시).
  async revokeToken(token) {
    const basic = Buffer.from(`${this.cfg.oauth.clientId}:${this.cfg.oauth.clientSecret}`).toString('base64');
    try {
      const res = await this.fetch(`${this.cfg.apiUrl}/applications/${encodeSegment(this.cfg.oauth.clientId)}/token`, {
        method: 'DELETE',
        headers: { Authorization: `Basic ${basic}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        body: JSON.stringify({ access_token: token }),
        signal: AbortSignal.timeout(5000),
      });
      await res.body?.cancel();
      return res.status === 204;
    } catch {
      return false;
    }
  }
}

class Semaphore {
  constructor(max, maxQueue) {
    this.max = max;
    this.maxQueue = maxQueue;
    this.active = 0;
    this.queue = [];
  }

  acquire() {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(this.#releaser());
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new GheError('busy', '요청이 너무 많습니다. 잠시 후 다시 시도하세요.'));
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  #releaser() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.queue.shift();
      if (next) next(this.#releaser());
      else this.active--;
    };
  }
}

// fetch 응답 본문이 끝나거나(정상/오류/취소) 하면 release 를 부른다.
function withRelease(res, release) {
  if (!res.body || [101, 204, 205, 304].includes(res.status)) {
    release();
    return res;
  }
  const reader = res.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

function lfsPointerSize(bytes) {
  const m = /\nsize (\d+)/.exec(bytes.toString('latin1'));
  return m ? Number(m[1]) : 0;
}

function isLfsPointer(bytes) {
  return bytes.length < 1024 && bytes.subarray(0, 40).toString('latin1').startsWith('version https://git-lfs.github.com/spec/');
}
