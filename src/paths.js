// URL 경로 파싱/검증. GHE API 경로는 여기서 검증된 세그먼트로만 만든다.

const NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_KINDS = new Set(['blob', 'raw', 'tree']);

export function isValidName(s) {
  return NAME_RE.test(s) && s !== '.' && s !== '..';
}

export function isSha(s) {
  return SHA_RE.test(s);
}

// 파일/디렉터리 이름 한 칸. '.', '..', 슬래시, 역슬래시, 제어문자는 거부한다.
// (%2F 로 슬래시를 숨기거나 ../ 로 다른 API 엔드포인트에 닿는 것을 막기 위함)
export function isValidSegment(s) {
  return (
    typeof s === 'string' &&
    s.length > 0 &&
    s.length <= 255 &&
    s !== '.' &&
    s !== '..' &&
    !/[/\\\u0000-\u001f\u007f]/.test(s)
  );
}

// '/a/b%20c/' → { segments: ['a', 'b c'], trailingSlash: true }. 잘못된 경로면 null.
export function splitPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) return null;
  const parts = rawPath.split('/').slice(1);
  let trailingSlash = false;
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    trailingSlash = true;
    parts.pop();
  }
  const segments = [];
  for (const part of parts) {
    let s;
    try {
      s = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (!isValidSegment(s)) return null;
    segments.push(s);
  }
  return { segments, trailingSlash };
}

export function encodeSegment(s) {
  return encodeURIComponent(s);
}

export function encodePath(segments) {
  return segments.map(encodeSegment).join('/');
}

// /{owner}/{repo}[/{blob|raw|tree}/{ref...}/{path...}]
export function parseRepoRoute(segments, trailingSlash) {
  if (segments.length < 2) return null;
  const [owner, repo, kind, ...rest] = segments;
  if (!isValidName(owner) || !isValidName(repo)) return null;
  if (segments.length === 2) return { owner, repo, kind: 'tree', rest: [], dir: true };
  if (!REPO_KINDS.has(kind)) return null;
  return { owner, repo, kind, rest, dir: kind === 'tree' || trailingSlash };
}

export function canonicalPath(owner, repo, ref, pathSegments, dir) {
  const kind = dir ? 'tree' : 'blob';
  const segs = [owner, repo, kind, ...ref.split('/'), ...pathSegments];
  return '/' + encodePath(segs) + (dir && pathSegments.length > 0 ? '/' : '');
}

// 사용자가 붙여넣은 GHE 주소를 이 서비스의 경로로 바꾼다.
//   https://GHE/org/repo/blob/main/a.html      → /org/repo/blob/main/a.html
//   https://GHE/org/repo/tree/main/docs         → /org/repo/tree/main/docs/
//   https://GHE/raw/org/repo/main/a.html        → /org/repo/blob/main/a.html
//   https://raw.GHE/org/repo/main/a.html        → /org/repo/blob/main/a.html
//   https://GHE/org/repo                        → /org/repo
export function toViewerPath(input, cfg) {
  let s = String(input ?? '').trim();
  if (!s) return { error: 'GHE 파일 주소를 입력하세요.' };
  if (s.startsWith('/') && !s.startsWith('//')) s = cfg.publicUrl + s;
  else if (!/^https?:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');

  let u;
  try {
    u = new URL(s);
  } catch {
    return { error: '올바른 URL 이 아닙니다.' };
  }
  const host = u.host.toLowerCase();
  const gheHost = (cfg.gheHost || '').toLowerCase();
  const rawHosts = new Set([`raw.${gheHost}`]);
  if (gheHost === 'github.com') rawHosts.add('raw.githubusercontent.com');

  const split = splitPath(u.pathname);
  if (!split) return { error: '경로에 사용할 수 없는 문자가 있습니다.' };
  let segs = split.segments;
  let dir = split.trailingSlash;

  let owner, repo, kind, rest;
  if (rawHosts.has(host)) {
    [owner, repo, ...rest] = segs;
    kind = 'blob';
  } else if (host === gheHost || host === (cfg.publicHost || '').toLowerCase()) {
    if (host === gheHost && segs[0] === 'raw' && segs.length >= 4) {
      [, owner, repo, ...rest] = segs;
      kind = 'blob';
    } else {
      [owner, repo, kind, ...rest] = segs;
      if (segs.length === 2) {
        kind = 'tree';
        rest = [];
      }
    }
  } else {
    return { error: `${cfg.gheHost} 의 주소만 열 수 있습니다.` };
  }

  if (!owner || !repo) return { error: `저장소 주소가 아닙니다. (예: ${cfg.gheUrl || `https://${cfg.gheHost}`}/org/repo/blob/main/index.html)` };
  if (repo.endsWith('.git')) repo = repo.slice(0, -4);
  if (!isValidName(owner) || !isValidName(repo)) return { error: '조직/저장소 이름이 올바르지 않습니다.' };
  if (owner.startsWith('_')) return { error: '이 서비스 내부 주소는 변환할 수 없습니다.' };

  if (kind === 'blame') kind = 'blob';
  if (!REPO_KINDS.has(kind)) {
    return { error: `파일이나 폴더 주소가 아닙니다. (/${kind}/ 경로는 지원하지 않음)` };
  }
  if (kind === 'tree') dir = true;

  let path;
  if (rest.length === 0) {
    path = `/${encodePath([owner, repo])}`;
  } else {
    path = `/${encodePath([owner, repo, kind, ...rest])}${dir ? '/' : ''}`;
  }
  // GHE 의 줄 번호(#L10) 는 의미가 없으니 버리고, 그 외 #앵커는 유지한다.
  const hash = u.hash && !/^#L\d/.test(u.hash) ? u.hash : '';
  return { path: path + hash };
}

// 로그인 후 돌아갈 주소는 반드시 이 서비스 안의 상대 경로여야 한다 (open redirect 방지).
export function isSafeReturnPath(p) {
  return (
    typeof p === 'string' &&
    p.length > 0 &&
    p.length < 8192 &&
    p.startsWith('/') &&
    !p.startsWith('//') &&
    !p.startsWith('/\\') &&
    !/[\u0000-\u001f\u007f\\]/.test(p)
  );
}
