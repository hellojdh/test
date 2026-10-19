// 환경 변수에서 설정을 읽는다. 잘못된 값은 시작 시점에 모두 모아서 한 번에 알려준다.

const MB = 1024 * 1024;

export function loadConfig(env = process.env) {
  const errors = [];
  const warnings = [];

  const gheUrl = parseOrigin(env.GHE_URL, 'GHE_URL', errors);
  const port = parseIntOr(env.PORT, 8080, 'PORT', errors, 0, 65535);
  // 하위 경로(https://tools.example.com/htmlview)에는 올릴 수 없다: 모든 주소가 사이트 루트 기준이다.
  if (env.PUBLIC_URL) {
    try {
      const u = new URL(env.PUBLIC_URL.trim());
      if (u.pathname.replace(/\/+$/, '') !== '' || u.search || u.hash) {
        errors.push(`PUBLIC_URL 에는 경로를 넣을 수 없습니다 (도메인 루트에서만 동작): ${env.PUBLIC_URL}`);
      }
    } catch {}
  }
  // 안내 화면·북마클릿·OAuth 콜백 주소를 만드는 데 쓰므로 항상 필요 (로컬에서는 http://localhost:8080 처럼)
  const publicUrl = parseOrigin(env.PUBLIC_URL, 'PUBLIC_URL (브라우저에서 보이는 이 서비스 주소, 예: https://htmlview.example.com, 로컬은 http://localhost:8080)', errors);
  const isLocal = !!publicUrl && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(publicUrl);

  let apiUrl = null;
  if (env.GHE_API_URL) {
    apiUrl = parseBase(env.GHE_API_URL, 'GHE_API_URL', errors);
  } else if (gheUrl) {
    apiUrl = deriveApiUrl(gheUrl);
  }

  const oauthClientId = (env.OAUTH_CLIENT_ID || '').trim();
  const oauthClientSecret = (env.OAUTH_CLIENT_SECRET || '').trim();
  const serviceToken = (env.GHE_TOKEN || '').trim();

  let authMode = null;
  if (oauthClientId || oauthClientSecret) {
    if (!oauthClientId || !oauthClientSecret) {
      errors.push('OAUTH_CLIENT_ID 와 OAUTH_CLIENT_SECRET 은 함께 설정해야 합니다.');
    }
    authMode = 'oauth';
    if (serviceToken) warnings.push('OAUTH_* 가 설정되어 있어 GHE_TOKEN 은 무시됩니다.');
  } else if (serviceToken) {
    authMode = 'token';
  } else {
    errors.push('인증 방식이 없습니다. OAUTH_CLIENT_ID/OAUTH_CLIENT_SECRET (사용자별 로그인) 또는 GHE_TOKEN (공용 토큰) 중 하나를 설정하세요.');
  }

  let sessionSecret = env.SESSION_SECRET || '';
  let sessionSecretGenerated = false;
  if (!sessionSecret) {
    sessionSecretGenerated = true;
    const why = '세션과 /_c/ 링크를 암호화하는 키입니다. 없으면 재시작할 때마다 로그인과 열려 있던 페이지가 모두 깨지고, 여러 대로 띄우면 요청이 무작위로 실패합니다.';
    if (isLocal) warnings.push(`SESSION_SECRET 이 없어 임시 키를 생성했습니다. ${why}`);
    else errors.push(`SESSION_SECRET 이 필요합니다 (32자 이상, 예: openssl rand -base64 48). ${why}`);
  } else if (sessionSecret.length < 32) {
    errors.push('SESSION_SECRET 은 32자 이상이어야 합니다. (예: openssl rand -base64 48)');
  }

  const cfg = {
    gheUrl,
    gheHost: gheUrl ? new URL(gheUrl).host : null,
    apiUrl,
    publicUrl,
    publicHost: publicUrl ? new URL(publicUrl).host : null,
    host: env.HOST || '0.0.0.0',
    port,
    authMode,
    oauth: {
      clientId: oauthClientId,
      clientSecret: oauthClientSecret,
      // OAuth App 은 private repo 를 읽으려면 repo 스코프가 필요하다. GitHub App 이면 무시된다.
      scope: env.OAUTH_SCOPE ?? 'repo',
    },
    serviceToken,
    sessionSecret,
    sessionSecretGenerated,
    cookieSecure: publicUrl ? publicUrl.startsWith('https:') : false,
    sessionTtlSec: parseIntOr(env.SESSION_TTL_SECONDS, 8 * 3600, 'SESSION_TTL_SECONDS', errors, 300),
    capTtlSec: parseIntOr(env.LINK_TTL_SECONDS, 4 * 3600, 'LINK_TTL_SECONDS', errors, 300),
    // 0 이면 캐시하지 않음
    refCacheTtlMs: parseIntOr(env.REF_CACHE_SECONDS, 20, 'REF_CACHE_SECONDS', errors) * 1000,
    maxFileBytes: parseIntOr(env.MAX_FILE_MB, 50, 'MAX_FILE_MB', errors, 1) * MB,
    cacheBytes: parseIntOr(env.CACHE_MB, 256, 'CACHE_MB', errors) * MB,
    // 동영상 탐색(Range) 때마다 다시 받지 않도록 기본은 MAX_FILE_MB 까지 캐시
    cacheEntryMaxBytes: parseIntOr(env.CACHE_ENTRY_MAX_MB, Number(env.MAX_FILE_MB) || 50, 'CACHE_ENTRY_MAX_MB', errors) * MB,
    // 동시에 메모리에 들고 있을 수 있는 파일 내용의 총량. 넘으면 503 (큰 파일을 동시에 많이 요청하는 공격 방지)
    // 필요한 메모리 ≈ CACHE_MB + MAX_INFLIGHT_MB + 100MB
    maxInflightBytes: parseIntOr(env.MAX_INFLIGHT_MB, 256, 'MAX_INFLIGHT_MB', errors, 1) * MB,
    maxConnections: parseIntOr(env.MAX_CONNECTIONS, 2000, 'MAX_CONNECTIONS', errors, 1),
    gheTimeoutMs: parseIntOr(env.GHE_TIMEOUT_SECONDS, 30, 'GHE_TIMEOUT_SECONDS', errors, 1) * 1000,
    // GHE 에 동시에 보내는 요청 수 (GHE secondary rate limit 은 동시 100)
    gheConcurrency: parseIntOr(env.GHE_CONCURRENCY, 32, 'GHE_CONCURRENCY', errors, 1),
    // 안내 문구에 보여줄 사내 go 링크 이름 (예: go/http)
    goLink: env.GO_LINK || 'go/http',
    // 인코딩 표시가 없고 UTF-8 도 아닌 옛 파일에 붙일 charset (예: euc-kr)
    legacyCharset: parseCharset(env.LEGACY_CHARSET, errors),
    // PDF 를 내려받기 대신 브라우저에서 바로 연다 (샌드박스 없이 이 서비스 출처에서 열림)
    pdfInline: env.PDF_INLINE === '1',
    accessLog: env.ACCESS_LOG !== '0',
    // 누가 어떤 repo·커밋·파일을 열었는지 남기는 감사 로그 (문서를 열 때 한 줄)
    auditLog: env.AUDIT_LOG !== '0',
  };

  // 브라우저는 https(또는 localhost)에만 Sec-Fetch-* 헤더를 보낸다. 이 헤더가 없으면 XSSI 차단과
  // 공유된 /_c/ 링크의 재인증이 약해진다.
  if (publicUrl && !cfg.cookieSecure && !isLocal) {
    warnings.push('PUBLIC_URL 이 https 가 아닙니다. 운영에서는 반드시 https 로 서비스하세요 (쿠키 Secure, Sec-Fetch-* 기반 보호가 꺼짐).');
  }
  if (cfg.pdfInline) {
    warnings.push('PDF_INLINE=1: PDF 가 샌드박스 없이 이 서비스 출처에서 열립니다 (브라우저 PDF 뷰어의 안전성에 기댐).');
  }

  return { cfg, errors, warnings };
}

// GHES: https://HOST/api/v3, github.com: https://api.github.com, GHE.com: https://api.SUB.ghe.com
export function deriveApiUrl(gheOrigin) {
  const u = new URL(gheOrigin);
  if (u.hostname === 'github.com') return 'https://api.github.com';
  if (u.hostname.endsWith('.ghe.com') && !u.hostname.startsWith('api.')) {
    return `${u.protocol}//api.${u.host}`;
  }
  return `${u.origin}/api/v3`;
}

function parseOrigin(value, name, errors) {
  if (!value) {
    errors.push(`${name} 이 필요합니다.`);
    return null;
  }
  try {
    const u = new URL(value.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
    return u.origin;
  } catch {
    errors.push(`${name} 이 올바른 URL 이 아닙니다: ${value}`);
    return null;
  }
}

function parseBase(value, name, errors) {
  try {
    const u = new URL(value.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
    return u.href.replace(/\/+$/, '');
  } catch {
    errors.push(`${name} 이 올바른 URL 이 아닙니다: ${value}`);
    return null;
  }
}

function parseCharset(value, errors) {
  if (!value) return '';
  try {
    return new TextDecoder(value.trim()).encoding;
  } catch {
    errors.push(`LEGACY_CHARSET 을 알 수 없습니다: ${value} (예: euc-kr)`);
    return '';
  }
}

function parseIntOr(value, fallback, name, errors, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${name} 은 ${min}~${max} 사이의 정수여야 합니다: ${value}`);
    return fallback;
  }
  return n;
}
