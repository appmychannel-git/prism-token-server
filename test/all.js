// 구매분(포인트로 산 회의 횟수·시간) 전체 검증.
//   node test/all.js
// 스위트마다 포트를 쓰므로 프로세스를 나눠 순서대로 돌린다.
// 종료 코드 대신 출력으로 판정한다 — 윈도우 node 는 서버 핸들이 열린 채 process.exit 하면
// libuv 가 abort 해서 종료 코드가 더럽혀진다(테스트 결과와 무관).
const { spawnSync } = require('child_process');
const path = require('path');

let bad = 0;
for (const f of ['run.js', 'verify.js', 'extend.js']) {
  console.log(`\n================ ${f} ================`);
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  process.stdout.write(out);
  const m = out.match(/==== (\d+) passed, (\d+) failed ====/);
  if (!m) { console.log(`!! ${f}: 결과 줄을 찾지 못했습니다(중간에 죽었을 수 있음)`); bad++; }
  else if (Number(m[2]) > 0) bad++;
}
console.log(bad ? `\n${bad}개 스위트 실패` : '\n전체 통과');
process.exit(bad ? 1 : 0);
