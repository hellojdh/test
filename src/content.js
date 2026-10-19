import { isUtf8 } from 'node:buffer';

// 확장자 → Content-Type. 여기 없는 확장자는 내용을 보고 text/plain 또는 다운로드로 처리한다.
const TYPES = {
  html: 'text/html',
  htm: 'text/html',
  xhtml: 'application/xhtml+xml',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  json: 'application/json',
  map: 'application/json',
  geojson: 'application/geo+json',
  webmanifest: 'application/manifest+json',
  xml: 'application/xml',
  xsl: 'application/xslt+xml',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  md: 'text/plain',
  markdown: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  yaml: 'text/plain',
  yml: 'text/plain',
  ini: 'text/plain',
  toml: 'text/plain',
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  wasm: 'application/wasm',
  zip: 'application/zip',
  gz: 'application/gzip',
};

const TEXTUAL = /^(text\/|application\/(json|xml|xhtml\+xml|xslt\+xml|geo\+json|manifest\+json|javascript)|image\/svg\+xml)/;

// 사용자 HTML 을 실행하는 문서에 붙는 샌드박스. allow-same-origin 이 없으므로 문서는
// opaque origin 이 되어 이 서비스의 다른 경로(=다른 repo 내용)를 읽을 수 없다.
// allow-popups-to-escape-sandbox: target=_blank 로 연 사내 위키·Jira 등이 샌드박스에 갇혀 깨지지 않게 한다.
// 이 서비스가 사용자 바이트를 내보내는 응답은 모두 이 헤더를 스스로 달고 있으므로, 팝업이 이 서비스를
// 열어도 다시 샌드박스가 걸린다. (서비스 자체 화면은 스크립트를 전부 금지한다)
export const SANDBOX_CSP =
  'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals ' +
  'allow-downloads allow-pointer-lock allow-presentation allow-top-navigation-by-user-activation';

export function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

// legacyCharset: UTF-8 도 아니고 인코딩 표시도 없는 텍스트 파일에 붙일 charset (예: 'euc-kr').
export function contentTypeFor(fileName, bytes, { legacyCharset = '' } = {}) {
  const base = TYPES[extOf(fileName)] || sniffUnknown(bytes, legacyCharset);
  if (!TEXTUAL.test(base)) return base;
  const charset = chooseCharset(base, bytes, legacyCharset);
  return charset ? `${base}; charset=${charset}` : base;
}

function sniffUnknown(bytes, legacyCharset) {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return 'application/octet-stream';
  return isUtf8(bytes) || decodesAs(bytes, legacyCharset) ? 'text/plain' : 'application/octet-stream';
}

// HTTP 헤더의 charset 은 문서 안의 <meta charset> 보다 우선한다. 그래서 문서가 스스로
// 인코딩을 밝히고 있으면(BOM, meta, @charset, XML 선언) 헤더에는 쓰지 않는다.
// 표시가 없으면 UTF-8 로 올바를 때 utf-8 을 붙인다. Chrome·Firefox 는 http(s) 문서를
// UTF-8 로 추측하지 않으므로, 이게 없으면 한국어 브라우저에서는 EUC-KR 로 읽혀 깨진다.
function chooseCharset(type, bytes, legacyCharset) {
  if (hasBom(bytes)) return '';
  if (type === 'text/html' && htmlDeclaresCharset(bytes)) return '';
  const head = bytes.subarray(0, 1024).toString('latin1');
  if (type === 'text/css' && /^@charset\s/i.test(head)) return '';
  if (/xml|svg/.test(type) && /^\s*<\?xml[^>]*encoding\s*=/i.test(head)) return '';
  if (isUtf8(bytes)) return 'utf-8';
  return decodesAs(bytes, legacyCharset) ? legacyCharset : '';
}

// 브라우저는 <head> 전체에서 <meta charset> / http-equiv Content-Type 을 찾는다 (1024 바이트 이후도).
function htmlDeclaresCharset(bytes) {
  let s = bytes.subarray(0, 65536).toString('latin1').replace(/<!--[\s\S]*?-->/g, '');
  const body = s.search(/<body[\s>]/i);
  if (body >= 0) s = s.slice(0, body);
  return /<meta\b[^>]*\bcharset\s*=/i.test(s);
}

function decodesAs(bytes, charset) {
  if (!charset) return false;
  try {
    new TextDecoder(charset, { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function hasBom(b) {
  return (
    (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) ||
    (b.length >= 2 && ((b[0] === 0xfe && b[1] === 0xff) || (b[0] === 0xff && b[1] === 0xfe)))
  );
}

// 사용자 콘텐츠 응답에 공통으로 붙는 헤더.
// fileName 은 내려받기 파일 이름, pdfInline 은 PDF 를 샌드박스 없이 바로 열지 여부.
export function contentHeaders(type, { fileName = '', pdfInline = false } = {}) {
  const h = {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    // 페이지 URL 의 링크 토큰이 외부 사이트로 Referer 를 통해 새지 않게 한다.
    'Referrer-Policy': 'no-referrer',
    // 샌드박스 문서(Origin: null)에서 fetch/모듈 스크립트/폰트로 같은 repo 의 파일을 읽을 수 있게 한다.
    // 쿠키 없이 URL 의 토큰만으로 인가되고, 토큰은 repo+커밋 하나로 범위가 제한된다.
    'Access-Control-Allow-Origin': '*',
    // HTML 은 매번 서버에서 세션을 다시 확인하도록(ETag 로 304) 하고, 나머지는 커밋에 고정된 내용이라 1시간 캐시한다.
    'Cache-Control': type.startsWith('text/html') ? 'private, no-cache' : 'private, max-age=3600',
    'X-Robots-Tag': 'noindex, nofollow',
  };
  // Chrome 은 sandbox CSP 가 붙은 PDF 를 빈 화면으로 보여준다. 샌드박스를 빼면 PDF 가 이 서비스의
  // 출처에서 열리므로, 기본은 내려받기로 하고 PDF_INLINE=1 일 때만 샌드박스 없이 바로 연다.
  if (type.startsWith('application/pdf')) {
    if (pdfInline) return h;
    h['Content-Disposition'] = attachment(fileName || 'file.pdf');
  } else if (type === 'application/octet-stream') {
    h['Content-Disposition'] = attachment(fileName || 'download');
  }
  h['Content-Security-Policy'] = SANDBOX_CSP;
  // IE 모드(Trident)는 표준 CSP 를 모르고 이 이름의 sandbox 만 이해한다.
  h['X-Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-popups';
  return h;
}

// RFC 6266/8187: 옛 클라이언트용 ASCII 이름 + UTF-8 이름
function attachment(fileName) {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const utf8 = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
