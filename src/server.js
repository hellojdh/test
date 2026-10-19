// 진입점. 오래된 Node 에서도 이 파일은 읽히도록 최신 문법과 정적 import 를 쓰지 않고,
// 버전을 확인한 뒤에 본체(main.js)를 불러온다. (정적 import 는 이 검사보다 먼저 실패한다)
var parts = process.versions.node.split('.');
var major = Number(parts[0]);
var minor = Number(parts[1]);
if (major < 22) {
  console.error('Node.js 22 이상이 필요합니다 (현재 ' + process.versions.node + '). 배포판 기본 패키지는 보통 더 오래되었으니 nodejs.org 또는 NodeSource 의 22/24 를 설치하세요.');
  process.exit(1);
}
if (major === 22 && minor < 23) {
  console.warn('[경고] Node.js ' + process.versions.node + ' 입니다. 보안 패치가 들어간 최신 22.x 또는 24 LTS 를 쓰세요.');
}
import('./main.js').catch(function (err) {
  console.error(err);
  process.exit(1);
});
