// 토큰서버 구매분(grant/bought) 동작 검증.
//   node -I 아님(서버 모듈을 require 해야 함) — 프로젝트 코드만 읽는다.
const BASE = require('path').join(__dirname, '..');
const { install, store, rooms } = require('./fakes');
install(BASE);

process.env.FIREBASE_SERVICE_ACCOUNT = '{"dummy":true}';
process.env.PORT = '3987';
process.env.POINT_VERIFY = '0';      // 뷰플러스 호출은 별도 케이스에서 확인
process.env.ADMIN_KEY = 'testadmin';

const srv = require(require('path').join(BASE, 'index.js'));
const HOST = 'http://127.0.0.1:3987';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' → ' + JSON.stringify(extra) : ''}`); }
}
function eq(name, got, want) {
  ok(`${name} = ${JSON.stringify(want)}`, JSON.stringify(got) === JSON.stringify(want), { got });
}

async function post(path, body, headers) {
  const r = await fetch(HOST + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function get(path) {
  const r = await fetch(HOST + path);
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const ACCT = 'u_tester';
const Q = `account=${ACCT}&identity=dev1&appId=kr.co.mychannel.meeting.viewplus`;

(async () => {
  await new Promise((r) => setTimeout(r, 300)); // listen 대기

  console.log('\n[1] 기본 적립 — meeting-rooms-1');
  let r = await post('/meeting-quota/grant',
    { account: ACCT, identity: 'dev1', requestId: 'meeting-20261126-0001', itemId: 'meeting-rooms-1' });
  eq('status', r.status, 200);
  eq('replayed', r.body.replayed, false);
  eq('granted', r.body.granted, { rooms: 1, minutes: 0 });
  eq('bought', r.body.bought, { rooms: 1, minutes: 0 });

  console.log('\n[2] 같은 requestId 재호출 — 재지급되면 안 된다');
  r = await post('/meeting-quota/grant',
    { account: ACCT, identity: 'dev1', requestId: 'meeting-20261126-0001', itemId: 'meeting-rooms-1' });
  eq('status', r.status, 200);
  eq('replayed', r.body.replayed, true);
  eq('bought 그대로', r.body.bought, { rooms: 1, minutes: 0 });

  console.log('\n[3] 같은 requestId 로 다른 품목 — 409');
  r = await post('/meeting-quota/grant',
    { account: ACCT, identity: 'dev1', requestId: 'meeting-20261126-0001', itemId: 'meeting-rooms-5' });
  eq('status', r.status, 409);
  eq('code', r.body.code, 'request_mismatch');

  console.log('\n[4] 앱이 rooms 를 직접 보내도 무시 (검증 없이 지급 금지)');
  r = await post('/meeting-quota/grant',
    { account: ACCT, identity: 'dev1', requestId: 'hack-0001', rooms: 999 });
  eq('status', r.status, 400);
  eq('code', r.body.code, 'item_unknown');

  console.log('\n[5] 잘못된 requestId');
  for (const bad of ['', '..', 'has space', 'x'.repeat(65), 'bad/slash']) {
    r = await post('/meeting-quota/grant',
      { account: ACCT, identity: 'dev1', requestId: bad, itemId: 'meeting-rooms-1' });
    ok(`거부: ${JSON.stringify(bad).slice(0, 20)}`, r.status === 400, r.body);
  }

  console.log('\n[6] 5회 묶음 + 분 상품');
  r = await post('/meeting-quota/grant',
    { account: ACCT, identity: 'dev1', requestId: 'meeting-20261126-0002', itemId: 'meeting-rooms-5' });
  eq('bought', r.body.bought, { rooms: 6, minutes: 0 });
  r = await post('/meeting-quota/grant',
    { account: ACCT, identity: 'dev1', requestId: 'meeting-20261126-0003', itemId: 'meeting-minutes-60' });
  eq('bought', r.body.bought, { rooms: 6, minutes: 60 });

  console.log('\n[7] 운영자 수동 지급 (x-admin-key)');
  r = await post('/meeting-quota/grant',
    { account: ACCT, identity: 'dev1', requestId: 'refund-0001', rooms: 2 },
    { 'x-admin-key': 'testadmin' });
  eq('status', r.status, 200);
  eq('bought', r.body.bought, { rooms: 8, minutes: 60 });

  console.log('\n[8] GET /meeting-quota — 무료 + 구매 합산');
  r = await get(`/meeting-quota?${Q}`);
  eq('monthlyRooms', r.body.monthlyRooms, 2);   // 기본값(브랜드 override 없음)
  eq('used', r.body.used, 0);
  eq('boughtRooms', r.body.boughtRooms, 8);
  eq('boughtMinutes', r.body.boughtMinutes, 60);
  eq('allowance', r.body.allowance, 10);
  eq('remaining', r.body.remaining, 10);

  console.log('\n[9] 구매분 문서에 "월"이 없어야 한다 (월초 증발 방지의 핵심)');
  const keys = [...store.keys()];
  const boughtKeys = keys.filter((k) => k.startsWith('meetingQuotaBought/'));
  const quotaKeys = keys.filter((k) => k.startsWith('meetingQuota/'));
  ok('meetingQuotaBought 문서 1개', boughtKeys.length === 1, boughtKeys);
  ok('구매분 문서 ID 에 YYYY-MM 없음',
    !/\d{4}-\d{2}/.test(boughtKeys[0] || ''), boughtKeys[0]);
  ok('무료 한도 문서는 아직 안 건드림(적립은 used 와 무관)',
    quotaKeys.length === 0, quotaKeys);

  console.log('\n[10] 회의 차감 — 무료분 먼저, 그 다음 구매분');
  const { checkQuotaCharge, quotaKeyFor, quotaBought, quotaUsed } = srv;
  const key = quotaKeyFor(ACCT, 'dev1');
  const lim = { enabled: true, maxMinutes: 90, monthlyRooms: 3, chargeAfterMinutes: 5 };
  const now = Math.floor(Date.now() / 1000);
  for (let i = 1; i <= 5; i++) {
    const room = { name: `room${i}`, numParticipants: 2, metadata: '{}' };
    rooms.push(room);
    const meta = { host: 'dev1', quotaKey: key, quotaCharged: false, otherAt: now - 600 };
    await checkQuotaCharge(room, meta, now, lim);
    const used = await quotaUsed(key);
    const b = await quotaBought(key);
    const expectBought = i <= 3 ? 8 : 8 - (i - 3);
    console.log(`     회의 ${i}회차 → used=${used}, 구매잔량=${b.rooms}`);
    ok(`  ${i}회차 used=${i}`, used === i, { used });
    ok(`  ${i}회차 구매잔량=${expectBought}`, b.rooms === expectBought, { got: b.rooms });
  }

  console.log('\n[11] 달이 바뀌어도 구매분은 남아 있어야 한다');
  // 새 달 = meetingQuota/{새월}__{key} 문서가 없는 상태와 같다.
  for (const k of [...store.keys()]) if (k.startsWith('meetingQuota/')) store.delete(k);
  r = await get(`/meeting-quota?${Q}`);
  eq('used 초기화', r.body.used, 0);
  eq('구매잔량 유지', r.body.boughtRooms, 6);
  eq('allowance = 2 + 6', r.body.allowance, 8);
  eq('분도 유지', r.body.boughtMinutes, 60);

  console.log('\n[12] 포인트 검증 켠 상태 — 토큰 없으면 거부되어야 한다');
  // 같은 프로세스에선 POINT_VERIFY 를 못 바꾸므로 별도 프로세스에서 확인한다.
  console.log('     (verify.js 에서 별도 확인)');

  console.log(`\n==== ${pass} passed, ${fail} failed ====`);

  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
