// extend=1 — 산 "60분 연장" 을 시킬 때만 한 장씩 쓰는지.
const BASE = require('path').join(__dirname, '..');
const { install, rooms } = require('./fakes');
install();

process.env.FIREBASE_SERVICE_ACCOUNT = '{"dummy":true}';
process.env.PORT = '3990';
process.env.POINT_VERIFY = '0';
process.env.LIVEKIT_API_KEY = 'k';
process.env.LIVEKIT_API_SECRET = 's';

const srv = require(require('path').join(BASE, 'index.js'));
const HOST = 'http://127.0.0.1:3990';
const ACCT = 'u_ext';

let pass = 0, fail = 0;
const ok = (n, c, x) => c ? (pass++, console.log(`  OK   ${n}`))
  : (fail++, console.log(`  FAIL ${n} → ${JSON.stringify(x)}`));

async function grant(requestId, itemId) {
  const r = await fetch(`${HOST}/meeting-quota/grant`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: ACCT, identity: 'devx', requestId, itemId }),
  });
  return r.json();
}
async function createRoom(name, extend) {
  const q = new URLSearchParams({
    room: name, identity: 'devx', name: 'devx', create: 'true',
    account: ACCT, appId: 'kr.co.mychannel.meeting.prism',
  });
  if (extend) q.set('extend', '1');
  const r = await fetch(`${HOST}/token?${q}`);
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
function metaOf(name) {
  const r = rooms.find((x) => x.name === name);
  return r ? JSON.parse(r.metadata || '{}') : null;
}
async function minutesLeft() {
  const r = await fetch(`${HOST}/meeting-quota?account=${ACCT}&identity=devx`);
  return (await r.json()).boughtMinutes;
}

(async () => {
  await new Promise((r) => setTimeout(r, 300));
  const FREE = 90 * 60;      // maxMinutes 기본 90분
  const PLUS = FREE + 3600;  // +60분

  console.log('\n[1] 60분권 2장 구매');
  await grant('ext-0001', 'meeting-minutes-60');
  await grant('ext-0002', 'meeting-minutes-60');
  ok('잔량 120분', (await minutesLeft()) === 120, await minutesLeft());

  console.log('\n[2] extend 없이 방 생성 — 쓰지 않는다');
  let r = await createRoom('aaa', false);
  ok('생성됨', r.status === 200, r);
  ok('유지시간 90분', metaOf('aaa').maxDurationSec === FREE, metaOf('aaa'));
  ok('잔량 그대로 120분', (await minutesLeft()) === 120, await minutesLeft());

  console.log('\n[3] extend=1 — 한 장 쓰고 60분 늘어난다');
  r = await createRoom('bbb', true);
  ok('생성됨', r.status === 200, r);
  ok('유지시간 150분', metaOf('bbb').maxDurationSec === PLUS, metaOf('bbb'));
  ok('extendMin 기록', metaOf('bbb').extendMin === 60, metaOf('bbb'));
  ok('잔량 60분', (await minutesLeft()) === 60, await minutesLeft());

  console.log('\n[4] 한 장 더');
  r = await createRoom('ccc', true);
  ok('유지시간 150분', metaOf('ccc').maxDurationSec === PLUS, metaOf('ccc'));
  ok('잔량 0분', (await minutesLeft()) === 0, await minutesLeft());

  console.log('\n[5] 잔량 0 인데 extend=1 — 공짜 연장이 되면 안 된다');
  r = await createRoom('ddd', true);
  ok('유지시간 90분', metaOf('ddd').maxDurationSec === FREE, metaOf('ddd'));
  ok('extendMin 없음', metaOf('ddd').extendMin === undefined, metaOf('ddd'));
  ok('잔량 0분 유지', (await minutesLeft()) === 0, await minutesLeft());

  console.log(`\n==== ${pass} passed, ${fail} failed ====`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
