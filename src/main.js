import http from 'node:http';
import tls from 'node:tls';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

const { cfg, errors, warnings } = loadConfig();
for (const w of warnings) console.warn(`[경고] ${w}`);
if (errors.length > 0) {
  for (const e of errors) console.error(`[설정 오류] ${e}`);
  console.error('설정 방법은 README.md 와 .env.example 을 참고하세요.');
  process.exit(1);
}

// NODE_EXTRA_CA_CERTS 는 프로세스가 시작될 때만 읽힌다. `node --env-file=.env` 로 넣으면 적용되지 않는다.
if (process.env.NODE_EXTRA_CA_CERTS) {
  const notLoaded =
    typeof tls.getCACertificates === 'function'
      ? safeExtraCount() === 0
      : process.execArgv.some((a) => a.startsWith('--env-file'));
  if (notLoaded) {
    console.warn(
      '[경고] NODE_EXTRA_CA_CERTS 가 적용되지 않았습니다. .env 파일이 아니라 셸 환경 변수로 지정하세요: ' +
        'NODE_EXTRA_CA_CERTS=/path/ca.pem node --env-file=.env src/server.js',
    );
  }
}

function safeExtraCount() {
  try {
    return tls.getCACertificates('extra').length;
  } catch {
    return -1;
  }
}

let draining = false;
const app = createApp(cfg);
const server = http.createServer((req, res) => {
  // 종료 중에는 응답 후 연결을 닫아서 keep-alive 연결 때문에 종료가 늦어지지 않게 한다.
  if (draining) res.setHeader('Connection', 'close');
  return app(req, res);
});
// 로드밸런서의 idle timeout(보통 60초)보다 길게 두어야 간헐적인 502 가 나지 않는다.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
// 응답을 읽지 않고 멈춘 연결이 파일 버퍼를 계속 붙잡지 않도록, 2분 동안 진행이 없으면 끊는다.
server.timeout = 120_000;
server.maxConnections = cfg.maxConnections;

server.listen(cfg.port, cfg.host, () => {
  const mode = cfg.authMode === 'oauth' ? '사용자별 GHE 로그인(OAuth)' : '공용 토큰(GHE_TOKEN)';
  console.log(`GHE HTML Viewer 시작: ${cfg.publicUrl}  (listen ${cfg.host}:${cfg.port})`);
  console.log(`  GHE: ${cfg.gheUrl}  API: ${cfg.apiUrl}  인증: ${mode}`);
  if (cfg.authMode === 'oauth') console.log(`  OAuth 콜백 URL: ${cfg.publicUrl}/_/oauth/callback`);
});

// SIGTERM: 새 연결을 받지 않고, 진행 중인 요청(큰 파일은 오래 걸릴 수 있음)이 끝나면 종료한다.
// Kubernetes 에서는 preStop 으로 몇 초 기다린 뒤 이 신호가 오도록 한다 (deploy/kubernetes.yaml).
function shutdown(signal) {
  if (draining) return;
  draining = true;
  console.log(`${signal} 수신, 진행 중인 요청을 마치고 종료합니다.`);
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  const idle = setInterval(() => server.closeIdleConnections(), 1000);
  idle.unref();
  setTimeout(() => {
    console.log('종료 대기 시간이 지나 남은 연결을 끊습니다.');
    server.closeAllConnections();
    process.exit(0);
  }, 30_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
