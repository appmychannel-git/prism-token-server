// POINT_VERIFY=1 경로: 뷰플러스 /history 로 실제 차감을 확인하는지.
const BASE = require('path').join(__dirname, '..');
const http = require('http');
const { install, store } = require('./fakes');
install();

// 가짜 뷰플러스 포인트 서버
const SPENDS = [
  { id: 'pt_real1', type: 'spend', amount: -300, sourceRefId: 'meeting-20261126-9001' },
];
const vp = http.createServer((req, res) => {
  const auth = req.headers['authorization'] || '';
  res.setHeader('Content-Type', 'application/json');
  if (!auth.startsWith('Bearer ds_')) {
    res.writeHead(401);
    return res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED' }));
  }
  res.writeHead(200);
  res.end(JSON.stringify({ ok: true, code: 'OK', data: { items: SPENDS, page: {} } }));
});

process.env.FIREBASE_SERVICE_ACCOUNT = '{"dummy":true}';
process.env.PORT = '3988';
process.env.POINT_VERIFY = '1';
process.env.POINT_API_BASE = 'http://127.0.0.1:3989/api/point';
delete process.env.ADMIN_KEY;

let pass = 0, fail = 0;
const ok = (n, c, x) => c ? (pass++, console.log(`  OK   ${n}`))
  : (fail++, console.log(`  FAIL ${n} → ${JSON.stringify(x)}`));

async function grant(requestId, token) {
  const r = await fetch('http://127.0.0.1:3988/meeting-quota/grant', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: token } : {}),
    },
    body: JSON.stringify({
      account: 'u_tester', identity: 'dev1',
      requestId, itemId: 'meeting-rooms-1',
    }),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

vp.listen(3989, '127.0.0.1', async () => {
  const srv = require(require('path').join(BASE, 'index.js'));
  await new Promise((r) => setTimeout(r, 300));

  console.log('\n[A] 토큰 없이 적립 요청 → 거부');
  let r = await grant('meeting-20261126-9001', null);
  ok('401', r.status === 401, r);
  ok('code=no_token', r.body.code === 'no_token', r.body);

  console.log('\n[B] 엉뚱한 토큰 → 거부');
  r = await grant('meeting-20261126-9001', 'Bearer garbage');
  ok('401', r.status === 401, r);
  ok('code=unauthorized', r.body.code === 'unauthorized', r.body);

  console.log('\n[C] 토큰은 맞지만 그런 차감이 없음 → 409');
  r = await grant('meeting-20261126-9999', 'Bearer ds_good');
  ok('409', r.status === 409, r);
  ok('code=spend_not_found', r.body.code === 'spend_not_found', r.body);

  console.log('\n[D] 실제 차감이 있는 requestId → 지급');
  r = await grant('meeting-20261126-9001', 'Bearer ds_good');
  ok('200', r.status === 200, r);
  ok('granted 1회', JSON.stringify(r.body.granted) === '{"rooms":1,"minutes":0}', r.body);
  ok('bought 1회', r.body.bought && r.body.bought.rooms === 1, r.body);
  const rec = store.get([...store.keys()].find((k) => k.startsWith('meetingQuotaGrant/')));
  ok('차감 금액 300P 기록됨', rec && rec.points === 300, rec);
  ok('transactionId 기록됨', rec && rec.txId === 'pt_real1', rec);

  console.log('\n[E] 거부된 요청은 기록을 남기지 않았어야 한다(나중에 재시도 가능)');
  const grants = [...store.keys()].filter((k) => k.startsWith('meetingQuotaGrant/'));
  ok('grant 문서 1개뿐', grants.length === 1, grants);

  console.log(`\n==== ${pass} passed, ${fail} failed ====`);
  process.exit(fail ? 1 : 0);
});
