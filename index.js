// Prism Meeting - LiveKit 접속 토큰 발급 서버 (경량, 의존성 1개)
//
// 실행:
//   LIVEKIT_URL=wss://<프로젝트>.livekit.cloud \
//   LIVEKIT_API_KEY=<API Key> \
//   LIVEKIT_API_SECRET=<API Secret> \
//   node index.js
//
// (Windows PowerShell 예시는 token-server/README.md 참고)
//
// 앱은 GET /token?room=<방>&name=<이름> 을 호출하고,
// 서버는 { serverUrl, participantToken } 을 반환합니다.

const http = require('http');
const { AccessToken, RoomServiceClient, WebhookReceiver, TrackSource } = require('livekit-server-sdk');

const LIVEKIT_URL = process.env.LIVEKIT_URL || 'wss://YOUR-PROJECT.livekit.cloud';
const API_KEY = process.env.LIVEKIT_API_KEY || '';
const API_SECRET = process.env.LIVEKIT_API_SECRET || '';
const PORT = Number(process.env.PORT || 3000);
// ---- 방 정책값 (env로 조절 가능) ----
// 비회원(게스트) 방 최대 유지 시간(초). 데모: 생성 1시간 뒤 자동 종료. 0이면 무제한.
const ROOM_MAX_SEC = Number(process.env.ROOM_MAX_SEC || 3600);
// 회원(로그인) 방 최대 유지 시간(초). 기본 6시간. 0이면 무제한.
// ⚠️ 무제한(0)은 유휴 참가자가 남은 방이 안 닫혀 비용이 샐 수 있어 비권장.
const ROOM_MAX_SEC_MEMBER = Number(process.env.ROOM_MAX_SEC_MEMBER || 21600);
// 방 생성 후 아무도 안 들어오면 종료(초). 기본 10분.
const EMPTY_SEC = Number(process.env.EMPTY_SEC || 600);
// 방 종료 후 이 시간 동안은 "원래 방장"만 같은 이름으로 재생성 가능(초). 기본 3분.
const RESERVE_SEC = Number(process.env.RESERVE_SEC || 180);
// sweeper 주기(초). 기본 3분.
const SWEEP_SEC = Number(process.env.SWEEP_SEC || 30);

// ---- 채팅 번역(Google Cloud Translation v2 Basic, API 키 방식) ----
// Google Cloud 프로젝트에서 "Cloud Translation API" 사용 설정 후 만든 API 키를
// Render 환경변수 GOOGLE_TRANSLATE_API_KEY 로 넣는다. (서비스계정 JSON 불필요)
const GOOGLE_TRANSLATE_API_KEY = process.env.GOOGLE_TRANSLATE_API_KEY || '';
// Azure Translator(품질 비교/대안용). provider=azure 로 호출 시 사용.
const AZURE_TRANSLATE_KEY = process.env.AZURE_TRANSLATE_KEY || '';
const AZURE_TRANSLATE_REGION = process.env.AZURE_TRANSLATE_REGION || '';
const AZURE_TRANSLATE_ENDPOINT = (process.env.AZURE_TRANSLATE_ENDPOINT ||
  'https://api.cognitive.microsofttranslator.com').replace(/\/+$/, '');
// DeepL(품질 비교용). provider=deepl 로 호출 시 사용.
// 무료 키(끝이 ':fx')는 api-free, 유료 키는 api.deepl.com 을 자동 선택.
const DEEPL_API_KEY = process.env.DEEPL_API_KEY || '';
const DEEPL_ENDPOINT = (process.env.DEEPL_ENDPOINT ||
  (DEEPL_API_KEY.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com')
  ).replace(/\/+$/, '');
// 앱의 2글자 코드 → DeepL 언어코드(대문자, 일부 특수).
function _deeplLang(code, isTarget) {
  const c = (code || '').toUpperCase();
  if (!c) return '';
  if (c === 'EN') return isTarget ? 'EN-US' : 'EN';
  if (c === 'PT') return isTarget ? 'PT-BR' : 'PT';
  if (c === 'ZH') return 'ZH';
  return c; // KO, RU, KK, JA, FR, ES, DE, AR ... 는 그대로 대문자
}
// 이 배포의 기본 번역 엔진: 'google'(기본) | 'azure'.
// 거래처별 토큰서버를 따로 띄울 때 이 값만 바꾸면 앱 수정 없이 엔진이 갈린다.
// (예: 카자흐스탄 서버 TRANSLATE_PROVIDER=azure, 르완다 서버=google)
const TRANSLATE_PROVIDER = (process.env.TRANSLATE_PROVIDER || 'google').toLowerCase();
// 한 번에 번역할 최대 글자 수(남용/비용 방지). 채팅 한 줄엔 충분.
const TRANSLATE_MAX_CHARS = Number(process.env.TRANSLATE_MAX_CHARS || 2000);
// 번역 결과 메모리 캐시(같은 문장 재요청 시 Google 재호출/과금 방지).
const _trCache = new Map(); // key: `${source}|${target}|${text}` -> {translatedText, detectedSourceLanguage}
const TRANSLATE_CACHE_MAX = 5000;
function _trCacheSet(key, val) {
  _trCache.set(key, val);
  if (_trCache.size > TRANSLATE_CACHE_MAX) {
    // 가장 오래된 항목부터 제거(Map은 삽입순 보존)
    _trCache.delete(_trCache.keys().next().value);
  }
}
// POST 본문(JSON) 읽기 헬퍼.
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 100000) req.destroy(); // 과대 본문 차단
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// 최근 종료된 방 예약: roomName -> { host, endedAt }.
// 종료 후 RESERVE_SEC 동안 원래 방장(host identity)만 같은 이름 재생성 가능.
// (메모리 보관 → 서버 재시작 시 초기화됨. 짧은 창이라 영향 미미.)
const recentlyEnded = new Map();

// 비밀번호(pin) 무차별 대입 방지: 방+IP 기준으로 실패 누적 시 일시 잠금.
const PIN_MAX_FAILS = Number(process.env.PIN_MAX_FAILS || 10);
const PIN_LOCK_SEC = Number(process.env.PIN_LOCK_SEC || 120); // 2분
const pinAttempts = new Map(); // `${room}|${ip}` -> { fails, lockUntil(초) }

// 휴대폰을 TV 카메라로: QR 코드 -> { room, owner(TV identity), ownerName, exp(초) }.
// 메모리 보관(서버 재시작 시 QR 만 다시 띄우면 됨).
const CAM_LINK_SEC = Number(process.env.CAM_LINK_SEC || 600); // 10분
const camLinks = new Map();
function clientIp(req) {
  const xff = (req.headers['x-forwarded-for'] || '').toString();
  return xff.split(',')[0].trim() ||
    (req.socket && req.socket.remoteAddress) || '';
}

function markEnded(room, host, meta) {
  if (room) {
    const m = meta || {};
    recentlyEnded.set(room, {
      host: host || '',
      endedAt: Math.floor(Date.now() / 1000),
      // 회의 제한: 방장이 곧바로 다시 만들면 이어서 쓰도록 기록(횟수 재차감·시간 초기화 방지).
      createdAt: m.createdAt || 0,
      maxDurationSec: m.maxDurationSec || 0,
      quotaKey: m.quotaKey || '',
      quotaCharged: !!m.quotaCharged,
      otherAt: m.otherAt || 0,
    });
  }
}

// 비공개 방 입장코드 검증용. 코드는 LiveKit "방 메타데이터"에 저장 → 별도 DB 불필요.
const HTTP_URL = LIVEKIT_URL.replace('wss://', 'https://').replace('ws://', 'http://');
const roomSvc = new RoomServiceClient(HTTP_URL, API_KEY, API_SECRET);

// ---- Firebase Admin (통화 수신벨 FCM 전송용) ----
// Render 환경변수 FIREBASE_SERVICE_ACCOUNT 에 서비스계정 JSON 전체를 넣는다.
// 값이 없으면 /call 만 비활성 — 기존 /token, /translate 는 영향 없음.
let fbMessaging = null;
let fbFirestore = null;
let fbAuth = null;
try {
  const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (rawSa) {
    const admin = require('firebase-admin');
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(rawSa)) });
    fbMessaging = admin.messaging();
    fbFirestore = admin.firestore();
    fbAuth = admin.auth();
  }
} catch (e) {
  console.log('firebase-admin init failed:', e && e.message ? e.message : e);
}

// ---- APNs VoIP (iOS 통화 수신용 PushKit/CallKit) ----
// iOS 는 데이터 전용 FCM 으로 꺼진 앱을 못 깨우므로, VoIP 푸시로 앱을 깨워 CallKit 을 띄운다.
//
// ⚠️ APNs 인증 키(.p8)는 "환경 전용"일 수 있다(Apple 이 개발/프로덕션 키를 따로 발급).
//   - 프로덕션 키 → production 엔드포인트(TestFlight/AppStore 빌드)
//   - 개발 키     → sandbox 엔드포인트(flutter run 개발서명 빌드)
//   프로덕션 키를 sandbox 로 쓰면 BadEnvironmentKeyInToken, 반대는 BadDeviceToken 이 난다.
//   그래서 두 키를 모두 받아 각 엔드포인트에 맞는 키로 보낸다.
//
// Render 환경변수:
//   APNS_TEAM_ID, APNS_BUNDLE_ID
//   APNS_KEY_P8      / APNS_KEY_ID      → 프로덕션 키(production 엔드포인트)
//   APNS_KEY_P8_DEV  / APNS_KEY_ID_DEV  → 개발 키(sandbox 엔드포인트)
//   (개발 키가 없으면 프로덕션 키로 sandbox 도 시도 — 환경전용 키면 실패할 수 있음)
const APNS_BUNDLE_ID = process.env.APNS_BUNDLE_ID || 'kr.co.mychannel.meeting.prism';
let apnProviders = null; // { prod, sandbox } (각각 null 가능)
try {
  const teamId = process.env.APNS_TEAM_ID || '';
  const prodP8 = (process.env.APNS_KEY_P8 || '').replace(/\\n/g, '\n');
  const prodKeyId = process.env.APNS_KEY_ID || '';
  // 개발 키 미지정 시 프로덕션 키로 폴백(환경전용 키면 sandbox 에서 실패할 수 있음).
  const devP8 = (process.env.APNS_KEY_P8_DEV || '').replace(/\\n/g, '\n') || prodP8;
  const devKeyId = process.env.APNS_KEY_ID_DEV || prodKeyId;
  if (teamId) {
    const apn = require('@parse/node-apn');
    const mk = (key, keyId, production) =>
      key && keyId ? new apn.Provider({ token: { key, keyId, teamId }, production }) : null;
    const prod = mk(prodP8, prodKeyId, true);
    const sandbox = mk(devP8, devKeyId, false);
    if (prod || sandbox) apnProviders = { prod, sandbox };
  }
} catch (e) {
  console.log('APNs(VoIP) init failed:', e && e.message ? e.message : e);
}

// iOS VoIP 푸시 전송. data = {id, nameCaller, handle, isVideo, room, fromUuid, callId}
// bundleId: 받는 기기의 번들 ID(브랜드별로 다름). VoIP 토픽은 <그 기기 bundleId>.voip 여야 함.
async function sendVoipPush(voipToken, data, bundleId) {
  if (!apnProviders) throw new Error('APNs 미설정(APNS_KEY_P8/APNS_KEY_ID/APNS_TEAM_ID).');
  const apn = require('@parse/node-apn');
  const note = new apn.Notification();
  note.topic = (bundleId || APNS_BUNDLE_ID) + '.voip'; // VoIP 는 반드시 <bundleId>.voip 토픽
  note.pushType = 'voip';
  note.priority = 10;
  note.expiry = Math.floor(Date.now() / 1000) + 30; // 30초 내 미수신 시 폐기
  note.payload = data;
  // production(프로덕션 키) 먼저 시도, 실패하면 sandbox(개발 키)로 재시도. 둘 중 하나만
  // 성공하면 OK. 각 엔드포인트는 그 환경의 키로 보내야 한다(환경전용 키 대응).
  const reason = (res) =>
    res.failed && res.failed.length
      ? (res.failed[0].response ? JSON.stringify(res.failed[0].response) : String(res.failed[0].error))
      : null;
  const attempts = [];
  let prodReason = 'skip(no prod key)';
  let sbReason = 'skip(no dev key)';

  if (apnProviders.prod) {
    const rp = await apnProviders.prod.send(note, voipToken);
    prodReason = reason(rp);
    if (!prodReason) { console.log('[voip] sent via prod'); return; }
    attempts.push(`prod=${prodReason}`);
  }
  if (apnProviders.sandbox) {
    const rs = await apnProviders.sandbox.send(note, voipToken);
    sbReason = reason(rs);
    if (!sbReason) { console.log('[voip] sent via sandbox'); return; }
    attempts.push(`sandbox=${sbReason}`);
  }
  throw new Error('VoIP 전송 실패 (' + (attempts.join(', ') || 'no provider') + ')');
}

// ---- LiveKit 사용량 집계(브랜드별 참가자-분) + 임계치 알림 ----
// LiveKit Cloud 프로젝트 설정 → Webhooks 에 이 서버의 /livekit-webhook 를 등록해야
// participant_left 이벤트가 들어온다. 참가자 접속 시간을 appId(브랜드)별로 Firestore 에 누적.
//   - 저장 위치: 컬렉션 lkUsage / 문서 YYYY-MM(UTC) / { total, brands:{...}, alerted80/100 }
//   - 조회: GET /usage[?month=YYYY-MM]   (ADMIN_KEY 설정 시 key 필요)
const lkWebhook = (API_KEY && API_SECRET) ? new WebhookReceiver(API_KEY, API_SECRET) : null;
// 이번 달 총 참가자-분이 이 값의 80%/100% 도달 시 1회씩 알림(0이면 알림 끔). 예: Ship=150000.
const USAGE_ALERT_MINUTES = Number(process.env.USAGE_ALERT_MINUTES || 0);
// 알림 전송 대상(POST JSON {text}). Slack Incoming Webhook 또는 Zapier/Make(→메일) 훅 URL.
const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL || '';
// /usage 조회 보호(설정 시 x-admin-key 헤더 또는 ?key= 가 일치해야 조회 가능).
const ADMIN_KEY = process.env.ADMIN_KEY || '';

// ---- 회의 제한(TV 구매 인증 무료 사용자) ----
// 회의 1회 최대 시간과 계정당 월 개설 횟수. 값은 Firestore 문서 config/meetingLimits 에서
// 바꾼다(재배포 불필요, 1분 안에 반영). 문서가 없으면 아래 기본값을 쓴다.
//   { enabled, maxMinutes, monthlyRooms, chargeAfterMinutes,
//     brands: { freedom: { enabled: false }, viewplus: { monthlyRooms: 3 } } }
//  - brands 키는 패키지명 끝자리이고, 적은 항목만 전체 값을 덮어쓴다.
//  - maxMinutes 0 = 기존 ROOM_MAX_SEC 사용, monthlyRooms 0 = 횟수 제한 없음.
//  - 횟수는 방장 외 참가자가 들어오고 chargeAfterMinutes 뒤에 1회 차감한다.
const MEETING_LIMIT_DEFAULTS = {
  enabled: true,
  maxMinutes: 90,
  monthlyRooms: 2,
  chargeAfterMinutes: 5,
  brands: { freedom: { enabled: false } },
};
const LIMIT_CACHE_MS = 60 * 1000;
let limitCfg = null;
let limitCfgAt = 0;
async function meetingLimitConfig() {
  if (limitCfg && Date.now() - limitCfgAt < LIMIT_CACHE_MS) return limitCfg;
  let doc = {};
  try {
    if (fbFirestore) {
      const snap = await fbFirestore.collection('config').doc('meetingLimits').get();
      if (snap.exists) doc = snap.data() || {};
    }
  } catch (e) {
    console.log('meeting limit read failed:', e && e.message ? e.message : e);
    if (limitCfg) return limitCfg; // 조회 실패 시 마지막 값 유지
  }
  limitCfg = {
    ...MEETING_LIMIT_DEFAULTS,
    ...doc,
    brands: { ...MEETING_LIMIT_DEFAULTS.brands, ...(doc.brands || {}) },
  };
  limitCfgAt = Date.now();
  return limitCfg;
}
function limitForApp(cfg, appId) {
  const key = (appId || '').toString().split('.').pop();
  const l = { ...cfg, ...((cfg.brands || {})[key] || {}) };
  return {
    enabled: l.enabled !== false,
    maxMinutes: Math.max(0, Number(l.maxMinutes) || 0),
    monthlyRooms: Math.max(0, Number(l.monthlyRooms) || 0),
    chargeAfterMinutes: Math.max(0, Number(l.chargeAfterMinutes) || 0),
  };
}
// ---- 포인트로 산 회의 횟수·시간 ----
// 뷰플러스 포인트(POST /api/point/spend)로 결제한 분량을 여기 쌓는다.
// 무료 한도(meetingQuota/{YYYY-MM}__{key})와 **문서를 분리**하는 것이 핵심이다 —
// 무료 한도 문서는 달이 바뀌면 통째로 새로 생기므로 거기에 넣으면 돈 주고 산 것이
// 월초에 증발한다. 구매분은 월 키가 없는 meetingQuotaBought/{key} 에 쌓고, 쓸 때 깎는다.
const POINT_API_BASE = process.env.POINT_API_BASE || 'https://viewplus.co.kr/api/point';
// 구매 검증 스위치. 로컬 테스트 외에는 끄지 않는다 — 끄면 누구나 POST 로 횟수를 만들 수 있다.
const POINT_VERIFY = String(process.env.POINT_VERIFY || '1') !== '0';
// "회의 시간 60분 연장" 한 장이 늘려 주는 분. 상품명과 함께 바꿔야 한다.
const EXTEND_UNIT_MIN = Number(process.env.EXTEND_UNIT_MIN || 60);
// 품목 → 지급량. **앱이 보낸 rooms/minutes 는 믿지 않는다**(믿으면 rooms:999 를 보내면 된다).
// 앱은 itemId·quantity 만 보내고 실제 지급량은 이 표가 정한다.
// 뷰플러스 카탈로그에 품목을 추가하면 여기에도 추가해야 한다.
const ITEM_GRANTS = {
  'meeting-rooms-1': { rooms: 1, minutes: 0 },
  'meeting-rooms-5': { rooms: 5, minutes: 0 },
  'meeting-minutes-60': { rooms: 0, minutes: EXTEND_UNIT_MIN },
};

// 월 횟수는 한국시간 1일 0시에 초기화한다.
function quotaMonthKey() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7);
}
// 방 메타데이터는 참가자에게 보이므로 계정 ID 대신 해시를 쓴다.
// 구버전 앱 등 계정을 보내지 않으면 기기 identity 로 센다.
function quotaKeyFor(account, identity) {
  const raw = account ? `acct:${account}` : `dev:${identity}`;
  return require('crypto').createHash('sha256').update(raw).digest('hex').slice(0, 24);
}
function quotaDoc(key) {
  return fbFirestore.collection('meetingQuota').doc(`${quotaMonthKey()}__${key}`);
}
async function quotaUsed(key) {
  if (!fbFirestore) return 0;
  try {
    const snap = await quotaDoc(key).get();
    return snap.exists ? Number(snap.get('used') || 0) : 0;
  } catch (e) {
    console.log('quota read failed:', e && e.message ? e.message : e);
    return 0; // 조회 실패 시 회의를 막지 않는다
  }
}
// ---- 구매분 저장소 (월 키 없음 = 만료 없음) ----
// meetingQuotaBought/{key}  : { rooms, minutes, user, updatedAt } — 남은 구매 잔량
// meetingQuotaGrant/{key}__{requestId} : 멱등 기록. 같은 requestId 가 다시 오면 재지급하지 않는다.
function boughtDoc(key) {
  return fbFirestore.collection('meetingQuotaBought').doc(key);
}
function grantDoc(key, requestId) {
  return fbFirestore.collection('meetingQuotaGrant').doc(`${key}__${requestId}`);
}
async function quotaBought(key) {
  if (!fbFirestore) return { rooms: 0, minutes: 0 };
  try {
    const snap = await boughtDoc(key).get();
    if (!snap.exists) return { rooms: 0, minutes: 0 };
    return {
      rooms: Math.max(0, Number(snap.get('rooms') || 0)),
      minutes: Math.max(0, Number(snap.get('minutes') || 0)),
    };
  } catch (e) {
    console.log('bought read failed:', e && e.message ? e.message : e);
    return { rooms: 0, minutes: 0 }; // 조회 실패 시 구매분만 못 쓸 뿐, 무료 한도는 그대로
  }
}
// requestId 는 Firestore 문서 ID 로도 쓰므로 형식을 좁게 제한한다.
// 뷰플러스 /spend 규칙과 같은 문자 집합([A-Za-z0-9_.:-], 1~64자) + '.' '..' 금지.
function validRequestId(s) {
  return typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(s) &&
    s !== '.' && s !== '..';
}
// 뷰플러스에서 "그 차감이 정말 일어났는지" 확인한다.
// 앱이 보낸 사용자 토큰(ds_…)을 그대로 실어 /history?type=spend 를 읽고,
// sourceRefId === requestId 인 행을 찾는다. 토큰은 저장하지 않는다(중계만).
// 반환: { ok, amount, note, txId } | { ok:false, reason }
async function verifySpend(bearer, requestId) {
  if (!bearer) return { ok: false, reason: 'no_token' };
  let res;
  try {
    res = await fetch(`${POINT_API_BASE}/history?type=spend&limit=50`, {
      headers: { Authorization: bearer },
    });
  } catch (e) {
    return { ok: false, reason: 'network', detail: String(e) };
  }
  if (res.status === 401) return { ok: false, reason: 'unauthorized' };
  if (!res.ok) return { ok: false, reason: `http_${res.status}` };
  let body = {};
  try { body = await res.json(); } catch (_) { return { ok: false, reason: 'bad_json' }; }
  if (body.ok !== true) return { ok: false, reason: body.code || 'not_ok' };
  const items = (body.data && body.data.items) || [];
  const hit = items.find((it) => it && it.sourceRefId === requestId);
  if (!hit) return { ok: false, reason: 'spend_not_found' };
  return {
    ok: true,
    amount: Math.abs(Number(hit.amount || 0)), // 차감은 음수로 온다
    note: hit.note || '',
    txId: hit.id || '',
  };
}
// 진행 중이지만 아직 차감 전인 방 수(동시에 여러 방을 열어 횟수를 넘기는 것 방지).
async function pendingQuotaRooms(key) {
  const rooms = await roomSvc.listRooms();
  return rooms.filter((r) => {
    let m = {};
    try { m = JSON.parse(r.metadata || '{}'); } catch (_) {}
    return m.quotaKey === key && !m.quotaCharged && Number(r.numParticipants) > 0;
  }).length;
}
// sweeper 에서 호출: 방장 외 참가자 입장 시각을 기록하고, 정해진 시간이 지나면 1회 차감.
async function checkQuotaCharge(r, meta, now, lim) {
  if (!meta.otherAt) {
    if (Number(r.numParticipants) < 2) return;
    const parts = await roomSvc.listParticipants(r.name);
    // TV 카메라로 붙은 휴대폰(tvcam-)은 다른 참가자로 세지 않는다.
    if (!parts.some((p) => p.identity !== meta.host && !p.kind &&
        !(p.identity || '').startsWith('tvcam-'))) return;
    meta.otherAt = now;
    await roomSvc.updateRoomMetadata(r.name, JSON.stringify(meta));
    return;
  }
  if (now - meta.otherAt < lim.chargeAfterMinutes * 60) return;
  // 메타데이터를 먼저 바꾼다: 도중에 실패해도 같은 방이 두 번 차감되지 않는다.
  meta.quotaCharged = true;
  await roomSvc.updateRoomMetadata(r.name, JSON.stringify(meta));
  if (!fbFirestore) return;
  const admin = require('firebase-admin');
  // 무료 한도를 넘긴 회의면 구매분에서 1회를 깎는다.
  //   used 는 "이번 달 쓴 횟수"라 월초에 0 이 되지만, 구매분은 깎인 채로 남는다.
  //   예) 무료 2 + 구매 1 → 3번째 회의에서 구매분 1→0. 다음 달 한도는 다시 2.
  // 두 문서를 한 트랜잭션에서 고친다 — used 만 올라가고 구매분이 안 깎이면 공짜가 된다.
  const qRef = quotaDoc(meta.quotaKey);
  const bRef = boughtDoc(meta.quotaKey);
  let consumedBought = false;
  try {
    await fbFirestore.runTransaction(async (tx) => {
      const [qSnap, bSnap] = await Promise.all([tx.get(qRef), tx.get(bRef)]);
      const used = Math.max(0, Number(qSnap.exists ? qSnap.get('used') || 0 : 0));
      const boughtRooms = Math.max(0, Number(bSnap.exists ? bSnap.get('rooms') || 0 : 0));
      const usedAfter = used + 1;
      tx.set(qRef, {
        used: usedAfter,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      // 무료분을 다 쓴 뒤의 회의만 구매분을 깎는다.
      if (usedAfter > Math.max(0, Number(lim.monthlyRooms) || 0) && boughtRooms > 0) {
        consumedBought = true;
        tx.set(bRef, {
          rooms: boughtRooms - 1,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      }
    });
  } catch (e) {
    // 트랜잭션이 깨지면 최소한 사용 횟수는 올린다(구매분은 남는다 = 사용자에게 유리한 쪽).
    console.log('quota charge tx failed:', e && e.message ? e.message : e);
    await quotaDoc(meta.quotaKey).set({
      used: admin.firestore.FieldValue.increment(1),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true }).catch(() => {});
  }
  console.log(`meeting quota charged: ${r.name}${consumedBought ? ' (구매분 1회 사용)' : ''}`);
}

function usageMonthKey(d) {
  d = d || new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
// Firestore 필드명엔 '.' 등을 못 쓰므로 브랜드(패키지명)의 특수문자를 '_'로.
function fsKey(s) { return (s || 'unknown').replace(/[.#$/[\]]/g, '_'); }
// Firestore Timestamp/유닉스초 → 초.
function tsSec(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'bigint') return Number(ts);
  return ts.seconds != null ? Number(ts.seconds)
    : (ts._seconds != null ? Number(ts._seconds) : null);
}
// appId(패키지명)·방이름 → { appId, brand(한글명), type(미팅/CCTV/통화) }.
const BRAND_NAMES = {
  gbled: '글로벌', viewplus: '뷰플러스', freedom: 'Freedom', prism: '프리즘',
  mychannel: '마이채널', ecoglow: 'ECO GLOW',
};
function brandInfo(appId, roomName) {
  const app = appId || '';
  let type = '미팅';
  if (app.includes('.cctv.')) type = 'CCTV';
  else if (app.includes('.meeting.')) type = '미팅';
  else if ((roomName || '').startsWith('cctv-')) type = 'CCTV';
  else if ((roomName || '').startsWith('dm-')) type = '통화';
  const key = app ? app.split('.').pop() : '';
  return { appId: app || null, brand: BRAND_NAMES[key] || key || null, type };
}
// 유닉스초 → 'YYYY-MM-DD HH:MM:SS' (KST, UTC+9).
function fmtKst(sec) {
  sec = tsSec(sec);
  if (!sec) return null;
  const k = new Date(sec * 1000 + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} `
    + `${p(k.getUTCHours())}:${p(k.getUTCMinutes())}:${p(k.getUTCSeconds())}`;
}

async function sendUsageAlert(subject, text) {
  console.log('[USAGE ALERT]', subject, '-', text);
  if (!ALERT_WEBHOOK_URL) return;
  try {
    await fetch(ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `⚠️ ${subject}\n${text}` }),
    });
  } catch (e) { console.log('alert send failed:', e && e.message ? e.message : e); }
}

async function addUsage(brand, minutes, roomName) {
  if (!fbFirestore || !(minutes > 0)) return;
  const admin = require('firebase-admin');
  const mk = usageMonthKey();
  const ref = fbFirestore.collection('lkUsage').doc(mk);
  const inc = admin.firestore.FieldValue.increment(minutes);
  await ref.set({
    month: mk,
    total: inc,
    brands: { [fsKey(brand)]: inc },
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });

  // 최근 사용 방 기록(방 이름별 누적 + 마지막 사용시각). /usage 에서 최근 5개 조회.
  if (roomName) {
    try {
      const rref = fbFirestore.collection('lkRooms').doc(roomName.replace(/[/#?[\]]/g, '_'));
      await rref.set({
        name: roomName,
        brand: brand || 'unknown',
        minutes: inc,
        lastSeenAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    } catch (e) { console.log('room log failed:', e && e.message ? e.message : e); }
  }

  if (USAGE_ALERT_MINUTES > 0) {
    try {
      const d = (await ref.get()).data() || {};
      const total = Number(d.total || 0);
      const pct = total / USAGE_ALERT_MINUTES;
      if (pct >= 1 && !d.alerted100) {
        await ref.set({ alerted100: true }, { merge: true });
        await sendUsageAlert('LiveKit 사용량 100% 초과',
          `${mk} 누적 ${Math.round(total)}분 / 한도 ${USAGE_ALERT_MINUTES}분`);
      } else if (pct >= 0.8 && !d.alerted80) {
        await ref.set({ alerted80: true }, { merge: true });
        await sendUsageAlert('LiveKit 사용량 80% 도달',
          `${mk} 누적 ${Math.round(total)}분 / 한도 ${USAGE_ALERT_MINUTES}분 (${Math.round(pct * 100)}%)`);
      }
    } catch (e) { console.log('usage alert check failed:', e && e.message ? e.message : e); }
  }
}

// 방장이 방을 나가면(정상 종료 버튼 없이 브라우저 탭만 닫아도) 방을 삭제한다.
// → LiveKit이 남은 참가자를 RoomDeleted 로 끊어, 정상 종료와 동일한 "방 종료" 팝업이 뜬다.
// 단, 순간 네트워크 끊김으로 participant_left 가 떠도 방장이 곧 재접속할 수 있으므로
// 유예시간(HOST_LEAVE_GRACE_SEC) 뒤 재확인해 방장이 여전히 없을 때만 삭제한다.
// (CCTV 방은 방장 개념이 없어 제외)
const HOST_LEAVE_GRACE_SEC = Number(process.env.HOST_LEAVE_GRACE_SEC || 20);
async function maybeCloseOnHostLeave(event, p) {
  const room = event.room;
  const name = room && room.name;
  if (!name || name.startsWith('cctv-')) return;
  if (p.identity === 'captions-bot' || (p.identity || '').startsWith('EG_')) return;
  let host = '';
  try { host = JSON.parse((room && room.metadata) || '{}').host || ''; } catch (_) {}
  if (!host) {
    try {
      const f = await roomSvc.listRooms([name]);
      if (f && f[0]) host = JSON.parse(f[0].metadata || '{}').host || '';
    } catch (_) {}
  }
  if (!host || p.identity !== host) return;

  // 유예 후 재확인: 방장이 돌아왔으면 유지, 여전히 없으면 종료.
  setTimeout(async () => {
    try {
      const parts = await roomSvc.listParticipants(name);  // 방 없으면 throw → 이미 종료됨
      const hostBack = parts.some((pp) => pp.identity === host);
      if (hostBack) {
        console.log('host 재접속 → 방 유지:', name);
        return;
      }
      let endedMeta = {};
      try {
        const f = await roomSvc.listRooms([name]);
        if (f && f[0]) endedMeta = JSON.parse(f[0].metadata || '{}');
      } catch (_) {}
      await roomSvc.deleteRoom(name);
      markEnded(name, host, endedMeta);   // 방장이 잠시 뒤 같은 이름으로 재생성 가능하게 예약
      console.log('host left (탭 닫힘 등) → room closed:', name);
    } catch (e) {
      console.log('host-left 재확인/삭제 생략:', e && e.message ? e.message : e);
    }
  }, HOST_LEAVE_GRACE_SEC * 1000);
}

// ---- 회의별 사용 기록 + 월 요약(유료화·광고 판단 자료) ----
// 참가자가 나갈 때마다 방 세션(sid)별 문서에 누적한다. 기기·계정은 해시로만 남긴다.
//   - 저장 위치: 컬렉션 meetingStats / 문서 room.sid
//   - 조회: GET /usage-stats[?month=YYYY-MM]  (/usage 와 같은 관리자 키)
function statHash(s) {
  return require('crypto').createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
}
function statType(roomName) {
  if (roomName.startsWith('cctv-')) return 'CCTV';
  if (roomName.startsWith('dm-')) return '통화';
  return '미팅';
}
async function addMeetingStat(event, p, appId, minutes, leftAt) {
  const room = event.room || {};
  if (!fbFirestore || !room.sid || !room.name) return;
  const admin = require('firebase-admin');
  let meta = {};
  try { meta = JSON.parse(room.metadata || '{}'); } catch (_) {}
  const doc = {
    month: quotaMonthKey(),
    type: statType(room.name),
    brand: (appId || '').split('.').pop() || 'unknown',
    room: room.name,
    lastAt: leftAt,
    participantMinutes: admin.firestore.FieldValue.increment(minutes),
    participants: admin.firestore.FieldValue.arrayUnion(statHash(p.identity)),
  };
  const startedAt = Number(room.creationTime || 0);
  if (startedAt > 0) doc.startedAt = startedAt;
  if (meta.ownerKey) doc.owner = meta.ownerKey;
  await fbFirestore.collection('meetingStats').doc(room.sid).set(doc, { merge: true });
}
function sizeBucket(n) {
  if (n <= 2) return String(Math.max(1, n));
  if (n <= 5) return '3-5';
  if (n <= 10) return '6-10';
  return '11+';
}
function summarizeStats(docs) {
  const round = (v) => Math.round(v * 100) / 100;
  const acc = {};
  for (const d of docs) {
    const type = d.type || '미팅';
    const t = acc[type] || (acc[type] = {
      sessions: 0, oneToOne: 0, people: 0, durationMin: 0, timed: 0, minutes: 0,
      sizes: {}, users: new Set(), brands: {},
    });
    const n = Array.isArray(d.participants) ? d.participants.length : 0;
    const minutes = Number(d.participantMinutes || 0);
    t.sessions += 1;
    t.people += n;
    t.minutes += minutes;
    if (n === 2) t.oneToOne += 1;
    const b = sizeBucket(n);
    t.sizes[b] = (t.sizes[b] || 0) + 1;
    if (d.startedAt && d.lastAt > d.startedAt) {
      t.durationMin += (d.lastAt - d.startedAt) / 60;
      t.timed += 1;
    }
    // 활성 사용자: 회의=개설 계정, CCTV=카메라(방), 통화=참가 기기.
    if (type === 'CCTV') t.users.add(d.room);
    else if (type === '통화') (d.participants || []).forEach((x) => t.users.add(x));
    else t.users.add(d.owner || d.room);
    const br = t.brands[d.brand || 'unknown'] ||
      (t.brands[d.brand || 'unknown'] = { sessions: 0, participantMinutes: 0 });
    br.sessions += 1;
    br.participantMinutes = round(br.participantMinutes + minutes);
  }
  const byType = {};
  let totalMinutes = 0;
  for (const [type, t] of Object.entries(acc)) {
    totalMinutes += t.minutes;
    byType[type] = {
      sessions: t.sessions,
      oneToOneRate: round(t.oneToOne / t.sessions),
      avgParticipants: round(t.people / t.sessions),
      avgDurationMin: t.timed ? round(t.durationMin / t.timed) : null,
      participantMinutes: round(t.minutes),
      sizeDistribution: t.sizes,
      activeUsers: t.users.size,
      minutesPerActiveUser: t.users.size ? round(t.minutes / t.users.size) : 0,
      brands: t.brands,
    };
  }
  return {
    sessions: docs.length,
    participantMinutes: round(totalMinutes),
    participantHours: round(totalMinutes / 60),
    byType,
  };
}

async function handleLkWebhookEvent(event) {
  if (!event || event.event !== 'participant_left') return;
  const p = event.participant;
  if (!p || !p.identity) return;
  // 방장이 나가면 방 종료(탭 닫기 포함). 사용량 집계와 별개로 항상 확인.
  await maybeCloseOnHostLeave(event, p);
  // 자막봇/녹화(egress)는 사용자 사용량이 아니므로 제외.
  if (p.identity === 'captions-bot' || p.identity.startsWith('EG_')) return;
  const joinedAt = Number(p.joinedAt || 0);                       // unix 초
  const leftAt = Number(event.createdAt || Math.floor(Date.now() / 1000));
  if (!(joinedAt > 0) || !(leftAt > joinedAt)) return;
  let minutes = (leftAt - joinedAt) / 60;
  if (minutes > 24 * 60) minutes = 24 * 60;                       // 이상치 상한
  minutes = Math.round(minutes * 100) / 100;
  let brand = '';
  try { brand = JSON.parse(p.metadata || '{}').appId || ''; } catch (_) {}
  const roomName = (event.room && event.room.name) || '';
  await addUsage(brand, minutes, roomName);
  try {
    await addMeetingStat(event, p, brand, minutes, leftAt);
  } catch (e) {
    console.log('meeting stat failed:', e && e.message ? e.message : e);
  }
}

const server = http.createServer(async (req, res) => {
  // 웹(Flutter web)에서 fetch 가능하도록 CORS 허용
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, serverUrl: LIVEKIT_URL }));
  }

  // LiveKit 웹훅 수신: participant_left 시 브랜드별 사용량(참가자-분) 누적.
  // LiveKit Cloud 프로젝트 설정에 이 URL 을 등록해야 이벤트가 들어온다.
  if (url.pathname === '/livekit-webhook' && req.method === 'POST') {
    if (lkWebhook) {
      try {
        const raw = await readBody(req);
        const event = await lkWebhook.receive(raw, req.headers['authorization']);
        await handleLkWebhookEvent(event);
      } catch (e) {
        console.log('livekit-webhook error:', e && e.message ? e.message : e);
      }
    }
    res.writeHead(200); // 항상 200 — 실패해도 LiveKit 재전송 폭주 방지
    return res.end('ok');
  }

  // 사용량 조회: GET /usage[?month=YYYY-MM]
  //   { month, total, brands:{패키지명:분}, updatedAt(원본), updatedAtText(KST 문자열),
  //     recentRooms:[{name,brand,minutes,lastSeen}] (최근 5개) }
  if (url.pathname === '/usage') {
    if (ADMIN_KEY) {
      const k = (req.headers['x-admin-key'] ||
        url.searchParams.get('key') || '').toString();
      if (k !== ADMIN_KEY) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'forbidden' }));
      }
    }
    const mk = (url.searchParams.get('month') || usageMonthKey()).toString();
    let data = {};
    let recentRooms = [];
    try {
      if (fbFirestore) {
        const snap = await fbFirestore.collection('lkUsage').doc(mk).get();
        data = snap.exists ? snap.data() : {};
        const rs = await fbFirestore.collection('lkRooms')
          .orderBy('lastSeenAt', 'desc').limit(5).get();
        recentRooms = rs.docs.map((doc) => {
          const r = doc.data();
          return {
            name: r.name,
            brand: r.brand,
            minutes: Math.round((Number(r.minutes) || 0) * 100) / 100,
            lastSeen: fmtKst(r.lastSeenAt),
          };
        });
      }
    } catch (e) { console.log('usage read error:', e && e.message ? e.message : e); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      month: mk,
      alertLimitMinutes: USAGE_ALERT_MINUTES || null,
      ...data,
      updatedAtText: fmtKst(data.updatedAt),
      recentRooms,
    }));
  }

  // 월 사용 요약(회의 수·1:1 비율·인원 분포·활성 사용자): GET /usage-stats[?month=YYYY-MM]
  if (url.pathname === '/usage-stats') {
    if (ADMIN_KEY) {
      const k = (req.headers['x-admin-key'] ||
        url.searchParams.get('key') || '').toString();
      if (k !== ADMIN_KEY) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'forbidden' }));
      }
    }
    const month = (url.searchParams.get('month') || quotaMonthKey()).toString();
    try {
      const snap = fbFirestore
        ? await fbFirestore.collection('meetingStats').where('month', '==', month).get()
        : { docs: [] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        month,
        ...summarizeStats(snap.docs.map((d) => d.data())),
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e) }));
    }
  }

  // 현재 활성 방(시작됐고 아직 종료 안 된 방) — LiveKit 실시간 조회.
  // GET /rooms            → { active, rooms:[{name, participants, publishers, createdAt}] }
  // GET /rooms?detail=1   → 각 방에 members:[{identity, name, publishing}] 포함
  //   publishing=true 면 영상/음성 송출 중(카메라·발표자), false 면 시청만(구독자).
  if (url.pathname === '/rooms') {
    if (ADMIN_KEY) {
      const k = (req.headers['x-admin-key'] ||
        url.searchParams.get('key') || '').toString();
      if (k !== ADMIN_KEY) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'forbidden' }));
      }
    }
    const detail = url.searchParams.get('detail') === '1';
    try {
      const rooms = await roomSvc.listRooms();
      const list = [];
      for (const r of rooms) {
        // 참가자를 조회해 브랜드(appId)와 봇 외 실인원을 파악.
        let members = [], appId = '', realCount = 0;
        try {
          const parts = await roomSvc.listParticipants(r.name);
          for (const p of parts) {
            const publishing = (p.tracks && p.tracks.length > 0);
            members.push({ identity: p.identity, name: p.name || '', publishing });
            if (p.identity === 'captions-bot' || (p.identity || '').startsWith('EG_')) continue;
            realCount += 1;
            if (!appId) {
              try { const m = JSON.parse(p.metadata || '{}'); if (m.appId) appId = m.appId; } catch (_) {}
            }
          }
        } catch (_) {}
        const bi = brandInfo(appId, r.name);
        const item = {
          name: r.name,
          brand: bi.brand,
          type: bi.type,
          appId: bi.appId,
          participants: Number(r.numParticipants || 0),
          realParticipants: realCount,   // 봇/녹화 제외 실제 인원
          publishers: Number(r.numPublishers || 0),
          createdAt: fmtKst(r.creationTime),
        };
        if (detail) item.members = members;
        list.push(item);
      }
      list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ active: list.length, rooms: list }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e && e.message ? e.message : e) }));
    }
  }

  // 채팅 번역: POST /translate  body={text, target, source?} → {translatedText, detectedSourceLanguage}
  // 각 클라이언트가 수신 메시지를 자기 선호 언어로 "탭 번역"할 때 호출.
  if (url.pathname === '/translate') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'POST 로 호출하세요.' }));
    }
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '잘못된 요청 본문(JSON) 입니다.' }));
    }
    const text = (body.text || '').toString();
    const target = (body.target || '').toString();
    const source = (body.source || '').toString();
    // provider: 요청 지정값 우선, 없으면 이 배포의 기본 엔진(TRANSLATE_PROVIDER).
    const provider = (body.provider || TRANSLATE_PROVIDER || 'google')
      .toString().toLowerCase();
    if (!text || !target) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'text, target 는 필수입니다.' }));
    }
    if (text.length > TRANSLATE_MAX_CHARS) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '번역 가능한 길이를 초과했습니다.' }));
    }
    const cacheKey = `${provider}|${source}|${target}|${text}`;
    if (_trCache.has(cacheKey)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(_trCache.get(cacheKey)));
    }
    try {
      let out;
      if (provider === 'azure') {
        if (!AZURE_TRANSLATE_KEY) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'AZURE_TRANSLATE_KEY 가 설정되지 않았습니다.' }));
        }
        const qs = new URLSearchParams({ 'api-version': '3.0', to: target });
        if (source) qs.set('from', source);
        const aRes = await fetch(`${AZURE_TRANSLATE_ENDPOINT}/translate?${qs}`, {
          method: 'POST',
          headers: {
            'Ocp-Apim-Subscription-Key': AZURE_TRANSLATE_KEY,
            'Ocp-Apim-Subscription-Region': AZURE_TRANSLATE_REGION,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify([{ Text: text }]),
        });
        const aJson = await aRes.json();
        if (!aRes.ok) {
          const msg = aJson && aJson.error && aJson.error.message
            ? aJson.error.message : `Azure 오류 (${aRes.status})`;
          res.writeHead(502, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: msg }));
        }
        const r0 = aJson[0];
        out = {
          translatedText: r0.translations[0].text,
          detectedSourceLanguage:
            (r0.detectedLanguage && r0.detectedLanguage.language) || source || '',
        };
      } else if (provider === 'deepl') {
        if (!DEEPL_API_KEY) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'DEEPL_API_KEY 가 설정되지 않았습니다.' }));
        }
        const dBody = { text: [text], target_lang: _deeplLang(target, true) };
        const ds = _deeplLang(source, false);
        if (ds) dBody.source_lang = ds;
        const dRes = await fetch(`${DEEPL_ENDPOINT}/v2/translate`, {
          method: 'POST',
          headers: {
            'Authorization': `DeepL-Auth-Key ${DEEPL_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(dBody),
        });
        const dJson = await dRes.json();
        if (!dRes.ok) {
          const msg = dJson && dJson.message ? dJson.message : `DeepL 오류 (${dRes.status})`;
          res.writeHead(502, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: msg }));
        }
        const d0 = dJson.translations[0];
        out = {
          translatedText: d0.text,
          detectedSourceLanguage:
            (d0.detected_source_language || source || '').toLowerCase(),
        };
      } else {
        if (!GOOGLE_TRANSLATE_API_KEY) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'GOOGLE_TRANSLATE_API_KEY 가 설정되지 않았습니다.' }));
        }
        const gRes = await fetch(
          `https://translation.googleapis.com/language/translate/v2?key=${GOOGLE_TRANSLATE_API_KEY}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              q: text,
              target,
              source: source || undefined, // 없으면 Google 이 자동 감지
              format: 'text',
            }),
          },
        );
        const gJson = await gRes.json();
        if (!gRes.ok) {
          const msg = gJson && gJson.error && gJson.error.message
            ? gJson.error.message : `Google 오류 (${gRes.status})`;
          res.writeHead(502, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: msg }));
        }
        const tr = gJson.data.translations[0];
        out = {
          translatedText: tr.translatedText,
          detectedSourceLanguage: tr.detectedSourceLanguage || source || '',
        };
      }
      _trCacheSet(cacheKey, out);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '번역 서버 호출 실패: ' + String(e) }));
    }
  }

  // 방장이 회의 종료 → 방 삭제(전원 퇴장). 방장 identity 검증.
  if (url.pathname === '/end') {
    const room = url.searchParams.get('room') || '';
    const identity = url.searchParams.get('identity') || '';
    try {
      const found = await roomSvc.listRooms([room]);
      const existing = found && found[0];
      if (!existing) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, note: 'already ended' }));
      }
      let meta = {};
      try { meta = JSON.parse(existing.metadata || '{}'); } catch (_) {}
      if (meta.host && meta.host !== identity) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '방장만 종료할 수 있습니다.' }));
      }
      await roomSvc.deleteRoom(room);
      markEnded(room, meta.host || identity, meta); // 종료 후 RESERVE_SEC 동안 방장만 재생성 허용
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e) }));
    }
  }

  // Firebase 커스텀 토큰 발급: POST /authtoken body={uuid} → { token }
  // 앱이 이 토큰으로 signInWithCustomToken → request.auth.uid == uuid (보안 규칙용).
  if (url.pathname === '/authtoken') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'POST 로 호출하세요.' }));
    }
    if (!fbAuth) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'FIREBASE_SERVICE_ACCOUNT 미설정.' }));
    }
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '잘못된 요청 본문(JSON) 입니다.' }));
    }
    const uuid = (body.uuid || '').toString();
    // uid 는 1~128자. 우리 uuid(a<ANDROID_ID>_<pkg> 또는 UUIDv4)는 이 범위.
    if (!uuid || uuid.length > 128) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'uuid 가 올바르지 않습니다.' }));
    }
    try {
      const token = await fbAuth.createCustomToken(uuid);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ token }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '토큰 생성 실패: ' + String(e) }));
    }
  }

  // CCTV 대기모드 원격 켜기: POST /cctv-wake body={code}
  // cctvCameras/{code}.uuid → deviceTokens/{uuid}.fcmToken → FCM(cctv_wake) 전송.
  if (url.pathname === '/cctv-wake') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'POST 로 호출하세요.' }));
    }
    if (!fbMessaging || !fbFirestore) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'FCM 미설정.' }));
    }
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '잘못된 요청 본문(JSON) 입니다.' }));
    }
    const code = (body.code || '').toString();
    // 요청자(시청자) 식별·비번 — 깨우기 전에 차단/비번을 검사(불필요한 송출 켜짐 방지).
    const reqUuid = (body.uuid || '').toString().trim();
    const reqPin = (body.pin || '').toString().trim();
    if (!code) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'code 는 필수입니다.' }));
    }
    // ① 차단된 기기면 깨우지 않음(명시적 blocked==true 일 때만 — 데이터 없으면 통과).
    if (reqUuid) {
      try {
        const vs = await fbFirestore.collection('cctvViewers')
          .doc(`${code}__${reqUuid}`).get();
        if (vs.exists && vs.get('blocked') === true) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: '차단된 기기입니다.' }));
        }
      } catch (_) {}
    }
    try {
      const cam = await fbFirestore.collection('cctvCameras').doc(code).get();
      const uuid = cam.exists ? cam.get('uuid') : null;
      // ② 비번 대조: 저장된 유효 비번이 있고 요청 비번이 거기 없으면 깨우지 않음.
      //    (저장된 비번이 아예 없으면 fail-open — 기존처럼 깨우고 접속 단계에서 걸러짐)
      if (reqPin) {
        const storedPins = cam.exists && Array.isArray(cam.get('pins'))
          ? cam.get('pins') : null;
        if (storedPins && storedPins.length && !storedPins.includes(reqPin)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            error: '비밀번호가 올바르지 않습니다.',
          }));
        }
      }
      if (!uuid) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: '등록된 CCTV 기기를 찾을 수 없습니다.',
        }));
      }
      const dt = await fbFirestore.collection('deviceTokens').doc(uuid).get();
      const token = dt.exists ? dt.get('fcmToken') : null;
      if (!token) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: 'CCTV 기기가 오프라인입니다(토큰 없음).',
        }));
      }
      await fbMessaging.send({
        token,
        data: { type: 'cctv_wake', code },
        android: { priority: 'high' },
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'CCTV 깨우기 실패: ' + String(e) }));
    }
  }

  // CCTV 공유 비번(그룹) 즉시 반영: POST /cctv-pins  body={code, pins:[...]}
  // 송출 중이거나 방이 잔존(emptyTimeout)하는 동안 그룹 토글/삭제/비번변경을
  // 방 삭제 없이 메타데이터만 갱신해 바로 적용한다(새 시청자부터 유효). 방이 없으면 noop.
  // ⚠️ 인증 없음(기기 코드 자체가 비밀 — /cctv-wake 와 동일한 신뢰 모델).
  if (url.pathname === '/cctv-pins') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'POST 로 호출하세요.' }));
    }
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '잘못된 요청 본문(JSON) 입니다.' }));
    }
    const code = (body.code || '').toString().trim();
    if (!code) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'code 는 필수입니다.' }));
    }
    const pins = Array.isArray(body.pins)
      ? body.pins.map((p) => String(p).trim()).filter(Boolean)
      : [];
    const pubName = (body.name || '').toString().trim();
    const room = `cctv-${code}`;
    // 카메라가 꺼져 있어도(방 없음) 원격 깨우기 때 비번 대조를 할 수 있도록,
    // 유효 비번(+이름)을 Firestore cctvCameras 에 저장(서버 Admin — 규칙 우회).
    if (fbFirestore) {
      try {
        const admin = require('firebase-admin');
        const data = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
        if (pins.length) data.pins = pins;
        if (pubName) data.name = pubName;
        await fbFirestore.collection('cctvCameras').doc(code)
          .set(data, { merge: true });
      } catch (_) {}
    }
    try {
      const found = await roomSvc.listRooms([room]);
      const existing = found && found[0];
      if (!existing) {
        // 방이 없어도 위에서 Firestore(cctvCameras.pins)는 갱신됨 → 깨우기 검사용.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, note: 'no room' }));
      }
      let meta = {};
      try { meta = JSON.parse(existing.metadata || '{}'); } catch (_) {}
      if (pins.length) {
        meta.private = true;
        meta.pins = pins;
        meta.pin = pins[0]; // 하위호환(단일 pin 참조)
      }
      // pins 가 비면(이론상 없음 — 기본 그룹 항상 포함) 기존 비번 유지.
      await roomSvc.updateRoomMetadata(room, JSON.stringify(meta));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, pins: meta.pins || [] }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'pins 갱신 실패: ' + String(e) }));
    }
  }

  // CCTV 기기 이름 조회: GET /cctv-name?code=<code> → { name }
  // 클라이언트는 Firestore cctvCameras 를 직접 못 읽으므로(규칙상 서버만) 서버가 대신 조회.
  if (url.pathname === '/cctv-name') {
    const code = (url.searchParams.get('code') || '').toString().trim();
    let name = '';
    if (code && fbFirestore) {
      try {
        const d = await fbFirestore.collection('cctvCameras').doc(code).get();
        if (d.exists) name = (d.get('name') || '').toString();
      } catch (_) {}
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ name }));
  }

  // CCTV 시청자 등록: POST /cctv-viewer  body={code, uuid, name}
  // 시청자가 CCTV를 추가/시청하면 호스트의 "친구목록"에 보이도록 등록(차단값은 보존).
  if (url.pathname === '/cctv-viewer') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'POST 로 호출하세요.' }));
    }
    if (!fbFirestore) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Firestore 미설정.' }));
    }
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '잘못된 요청 본문(JSON) 입니다.' }));
    }
    const code = (body.code || '').toString().trim();
    const uuid = (body.uuid || '').toString().trim();
    const name = (body.name || '').toString().trim();
    if (!code || !uuid) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'code, uuid 는 필수입니다.' }));
    }
    try {
      const admin = require('firebase-admin');
      const ref = fbFirestore.collection('cctvViewers').doc(`${code}__${uuid}`);
      await ref.set({
        code, uuid, name,
        lastSeen: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true }); // blocked 는 건드리지 않음(보존)
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e) }));
    }
  }

  // CCTV 시청자 목록: GET /cctv-viewers?code=<code> → { viewers:[{uuid,name,blocked}] }
  // (호스트가 자기 코드로 조회 — 코드가 비밀값인 신뢰 모델)
  if (url.pathname === '/cctv-viewers') {
    const code = (url.searchParams.get('code') || '').toString().trim();
    if (!code || !fbFirestore) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ viewers: [] }));
    }
    try {
      const q = await fbFirestore.collection('cctvViewers')
        .where('code', '==', code).get();
      const viewers = q.docs.map((d) => {
        const m = d.data() || {};
        return {
          uuid: (m.uuid || '').toString(),
          name: (m.name || '').toString(),
          blocked: m.blocked === true,
          lastSeen: fmtKst(m.lastSeen),
        };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ viewers }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e) }));
    }
  }

  // CCTV 시청자 차단/해제: POST /cctv-block  body={code, uuid, blocked}
  // 차단되면 그 기기(viewer-<uuid>)는 이후 /token 에서 거부돼 입장 불가.
  if (url.pathname === '/cctv-block') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'POST 로 호출하세요.' }));
    }
    if (!fbFirestore) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Firestore 미설정.' }));
    }
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '잘못된 요청 본문(JSON) 입니다.' }));
    }
    const code = (body.code || '').toString().trim();
    const uuid = (body.uuid || '').toString().trim();
    const blocked = body.blocked === true || body.blocked === 'true';
    if (!code || !uuid) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'code, uuid 는 필수입니다.' }));
    }
    try {
      const ref = fbFirestore.collection('cctvViewers').doc(`${code}__${uuid}`);
      await ref.set({ code, uuid, blocked }, { merge: true });
      // 차단 시 현재 접속 중인 그 시청자도 즉시 퇴장(가능하면).
      if (blocked) {
        try {
          await roomSvc.removeParticipant(`cctv-${code}`, `viewer-${uuid}`);
        } catch (_) {}
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e) }));
    }
  }

  // 통화 벨: POST /call  body={callId, fromUuid, fromName, toUuid, room, video}
  // 상대(toUuid) 기기 FCM 토큰을 Firestore(devices/{uuid})에서 읽어 수신 푸시를 보낸다.
  if (url.pathname === '/call') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'POST 로 호출하세요.' }));
    }
    if (!fbMessaging || !fbFirestore) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        error: 'FCM 미설정(FIREBASE_SERVICE_ACCOUNT).',
      }));
    }
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '잘못된 요청 본문(JSON) 입니다.' }));
    }
    const callId = (body.callId || '').toString();
    const toUuid = (body.toUuid || '').toString();
    const room = (body.room || '').toString();
    const fromName = (body.fromName || '').toString();
    const fromUuid = (body.fromUuid || '').toString();
    const video = body.video === true || body.video === 'true';
    if (!callId || !toUuid || !room) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'callId, toUuid, room 은 필수입니다.' }));
    }
    try {
      // 토큰은 클라이언트가 못 읽는 deviceTokens 에서 읽는다(구버전은 devices 폴백).
      let fcmToken = null;
      let voipToken = null;
      let bundleId = null;
      const dt = await fbFirestore.collection('deviceTokens').doc(toUuid).get();
      if (dt.exists) {
        fcmToken = dt.get('fcmToken');
        voipToken = dt.get('voipToken'); // iOS 만 존재
        bundleId = dt.get('bundleId'); // 브랜드별 번들 ID(iOS VoIP 토픽용)
      }
      if (!fcmToken) {
        const snap = await fbFirestore.collection('devices').doc(toUuid).get();
        fcmToken = snap.exists ? snap.get('fcmToken') : null;
      }

      console.log(`[/call] callId=${callId} toUuid=${toUuid} voipToken=${voipToken ? 'Y' : 'N'} fcmToken=${fcmToken ? 'Y' : 'N'} apns=${apnProviders ? 'Y' : 'N'} bundleId=${bundleId || '(default)'}`);

      // iOS(voipToken 있음) → VoIP 푸시로 CallKit 표시(꺼진 앱/잠금/절전에서도 수신).
      if (voipToken && apnProviders) {
        try {
          await sendVoipPush(voipToken, {
            id: callId,
            nameCaller: fromName || '전화',
            handle: fromName || '',
            isVideo: video,
            room,
            fromUuid,
            callId,
          }, bundleId);
          console.log(`[/call] → VoIP 전송 완료 callId=${callId}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, via: 'voip' }));
        } catch (ve) {
          console.log(`[/call] !! VoIP 전송 실패 callId=${callId}: ${String(ve)}`);
          res.writeHead(502, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'VoIP 전송 실패: ' + String(ve) }));
        }
      }
      if (voipToken && !apnProviders) {
        console.log('[/call] voipToken 있으나 APNs 미설정 → FCM 폴백(iOS 꺼진앱 수신 불가)');
      }

      if (!fcmToken) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: '상대 기기를 찾을 수 없습니다(오프라인/미등록).',
        }));
      }
      // Android: data-only(알림 페이로드 없음) 고우선순위 → 앱의 백그라운드 핸들러가
      // 항상 실행되어 풀스크린(CATEGORY_CALL) 통화 알림을 직접 띄운다.
      await fbMessaging.send({
        token: fcmToken,
        data: {
          type: 'incoming_call',
          callId,
          fromUuid,
          fromName,
          room,
          video: String(video),
        },
        android: { priority: 'high' },
      });
      console.log(`[/call] → FCM 전송 완료 callId=${callId}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, via: 'fcm' }));
    } catch (e) {
      console.log(`[/call] !! 에러 callId=${callId}: ${String(e)}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '전송 실패: ' + String(e) }));
    }
  }

  // 포인트로 산 분량 적립: POST /meeting-quota/grant
  //
  //   헤더  Authorization: Bearer ds_…        ← 마켓앱에서 읽은 사용자 토큰(저장 안 함)
  //   본문  { account, identity, appId, requestId, itemId, quantity }
  //
  // 앱은 POST /api/point/spend 로 200 을 받은 **뒤** 같은 requestId 로 이걸 부른다.
  // 둘 사이에서 앱이 죽으면 다음 기동에 같은 requestId 로 여기만 다시 부르면 된다
  // (차감은 이미 끝났으므로 /spend 를 다시 부를 필요 없다).
  //
  // 안전장치 두 겹:
  //  1) 지급량은 서버 표(ITEM_GRANTS)가 정한다. 앱이 보낸 rooms/minutes 는 쓰지 않는다.
  //  2) 그 requestId 로 실제 차감이 있었는지 뷰플러스 /history 에서 확인한다(POINT_VERIFY).
  // 운영자 수동 지급(환불 보전 등)은 x-admin-key 로 검증을 건너뛰고 rooms/minutes 직접 지정.
  if (url.pathname === '/meeting-quota/grant') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'POST 로 호출하세요.' }));
    }
    if (!fbFirestore) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Firestore 가 연결되지 않았습니다.', code: 'no_store' }));
    }
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '잘못된 요청 본문(JSON) 입니다.' }));
    }
    const account = (body.account || '').toString();
    const ident = (body.identity || '').toString();
    if (!account && !ident) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'account 또는 identity 가 필요합니다.' }));
    }
    const requestId = (body.requestId || '').toString();
    if (!validRequestId(requestId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        error: 'requestId 형식이 잘못되었습니다([A-Za-z0-9_.:-] 1~64자).',
        code: 'bad_request_id',
      }));
    }
    const adminOk = !!ADMIN_KEY &&
      (req.headers['x-admin-key'] === ADMIN_KEY || url.searchParams.get('key') === ADMIN_KEY);

    // 지급량 결정
    const itemId = (body.itemId || '').toString();
    const quantity = Math.max(1, Math.min(99, Number(body.quantity) || 1));
    let grant;
    if (adminOk && (body.rooms != null || body.minutes != null)) {
      grant = {
        rooms: Math.max(0, Math.floor(Number(body.rooms) || 0)),
        minutes: Math.max(0, Math.floor(Number(body.minutes) || 0)),
      };
    } else {
      const spec = ITEM_GRANTS[itemId];
      if (!spec) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: `모르는 품목입니다: ${itemId || '(없음)'}`,
          code: 'item_unknown',
        }));
      }
      grant = { rooms: spec.rooms * quantity, minutes: spec.minutes * quantity };
    }
    if (grant.rooms <= 0 && grant.minutes <= 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '지급할 분량이 없습니다.', code: 'empty_grant' }));
    }

    const key = quotaKeyFor(account, ident);
    const gRef = grantDoc(key, requestId);
    const bRef = boughtDoc(key);
    const admin = require('firebase-admin');

    // 이미 처리한 requestId 면 검증(= 외부 호출)까지 가지 않고 바로 돌려준다.
    let prior = null;
    try {
      const snap = await gRef.get();
      if (snap.exists) prior = snap.data() || {};
    } catch (e) {
      console.log('grant read failed:', e && e.message ? e.message : e);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '적립 기록을 읽지 못했습니다.', code: 'store_error' }));
    }
    if (prior) {
      // 같은 requestId 로 다른 분량을 달라는 것은 앱 버그다(뷰플러스 REQUEST_MISMATCH 와 같은 취급).
      if (Number(prior.rooms || 0) !== grant.rooms ||
          Number(prior.minutes || 0) !== grant.minutes) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: '같은 requestId 로 다른 분량을 요청했습니다.',
          code: 'request_mismatch',
          granted: { rooms: Number(prior.rooms || 0), minutes: Number(prior.minutes || 0) },
        }));
      }
      const bought = await quotaBought(key);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, replayed: true, granted: grant, bought }));
    }

    // 실제 차감이 있었는지 뷰플러스에 확인한다.
    if (POINT_VERIFY && !adminOk) {
      const v = await verifySpend(req.headers['authorization'] || '', requestId);
      if (!v.ok) {
        const status = (v.reason === 'unauthorized' || v.reason === 'no_token') ? 401
          : v.reason === 'spend_not_found' ? 409
          : v.reason === 'network' ? 503 : 502;
        console.log(`[grant] 검증 실패 requestId=${requestId} reason=${v.reason}`);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: v.reason === 'spend_not_found'
            ? '해당 requestId 의 포인트 차감 기록을 찾지 못했습니다.'
            : v.reason === 'no_token'
              ? 'Authorization: Bearer <마켓앱 토큰> 헤더가 필요합니다.'
              : '포인트 차감을 확인하지 못했습니다.',
          code: v.reason,
        }));
      }
      body._verifiedAmount = v.amount;
      body._txId = v.txId;
    }

    // 기록 + 잔량 증가를 한 트랜잭션으로. 동시에 두 번 와도 한 번만 들어간다.
    let bought;
    try {
      bought = await fbFirestore.runTransaction(async (tx) => {
        const gSnap = await tx.get(gRef);
        const bSnap = await tx.get(bRef);
        const cur = {
          rooms: Math.max(0, Number(bSnap.exists ? bSnap.get('rooms') || 0 : 0)),
          minutes: Math.max(0, Number(bSnap.exists ? bSnap.get('minutes') || 0 : 0)),
        };
        if (gSnap.exists) return cur; // 경합: 다른 요청이 먼저 넣었다
        tx.set(gRef, {
          key,
          requestId,
          itemId: itemId || null,
          quantity,
          rooms: grant.rooms,
          minutes: grant.minutes,
          points: body._verifiedAmount != null ? Number(body._verifiedAmount) : null,
          txId: body._txId || null,
          byAdmin: !!adminOk,
          user: account || ident,
          appId: (body.appId || '').toString() || null,
          at: admin.firestore.FieldValue.serverTimestamp(),
        });
        tx.set(bRef, {
          rooms: cur.rooms + grant.rooms,
          minutes: cur.minutes + grant.minutes,
          user: account || ident,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
        return { rooms: cur.rooms + grant.rooms, minutes: cur.minutes + grant.minutes };
      });
    } catch (e) {
      console.log('grant tx failed:', e && e.message ? e.message : e);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        error: '적립에 실패했습니다. 같은 requestId 로 다시 시도하세요.',
        code: 'store_error',
      }));
    }
    console.log(`[grant] ${account || ident} +${grant.rooms}회/${grant.minutes}분 ` +
      `(${itemId}×${quantity}, requestId=${requestId})`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, replayed: false, granted: grant, bought }));
  }

  // 내 회의 제한·남은 개설 횟수: GET /meeting-quota?account=&identity=&appId=
  if (url.pathname === '/meeting-quota') {
    const lim = limitForApp(await meetingLimitConfig(), url.searchParams.get('appId'));
    const account = (url.searchParams.get('account') || '').toString();
    const ident = (url.searchParams.get('identity') || '').toString();
    const counted = lim.enabled && lim.monthlyRooms > 0 && (account || ident);
    const key = (account || ident) ? quotaKeyFor(account, ident) : '';
    const used = counted ? await quotaUsed(key) : 0;
    // 구매분은 횟수 제한이 꺼져 있어도 보여 준다(산 것이 사라진 듯 보이면 안 된다).
    const bought = key ? await quotaBought(key) : { rooms: 0, minutes: 0 };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      limited: lim.enabled,
      maxMinutes: lim.enabled ? lim.maxMinutes : 0,
      monthlyRooms: lim.enabled ? lim.monthlyRooms : 0,
      used,
      // 구매 잔량. boughtMinutes 는 방을 만들 때 extend=1 로 한 장(EXTEND_UNIT_MIN 분)씩 쓴다.
      boughtRooms: bought.rooms,
      boughtMinutes: bought.minutes,
      extendUnitMinutes: EXTEND_UNIT_MIN,
      // 이번 달 실제 개설 가능 횟수 = 무료 한도 + 구매 잔량
      allowance: lim.enabled && lim.monthlyRooms > 0
        ? lim.monthlyRooms + bought.rooms
        : null,
      remaining: lim.enabled && lim.monthlyRooms > 0
        ? Math.max(0, lim.monthlyRooms + bought.rooms - used)
        : null,
    }));
  }

  // ---- 휴대폰을 TV 카메라로 ----
  // 1) TV(회의 참가 중)가 GET /cam-link?room=&identity= (+X-Room-Pin) → 짧은 코드 발급.
  //    TV 는 그 코드를 QR 로 띄운다(방 비번은 QR 에 넣지 않는다).
  // 2) 휴대폰이 GET /cam-token?code= → 그 TV 의 카메라 전용 토큰(identity 'tvcam-<TV>').
  //    카메라·마이크만 송출(데이터 불가). 앱은 이 참가자의 영상·소리를 TV 타일에 합쳐 보여준다.
  if (url.pathname === '/cam-link') {
    const room = (url.searchParams.get('room') || '').toString();
    const owner = (url.searchParams.get('identity') || '').toString();
    const pin = (req.headers['x-room-pin'] || '').toString().trim();
    const fail = (code, error) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error }));
    };
    if (!room || !owner || owner.startsWith('tvcam-') || room.startsWith('cctv-') ||
        room.startsWith('dm-')) {
      return fail(400, 'bad request');
    }
    try {
      const found = await roomSvc.listRooms([room]);
      const r = found && found[0];
      if (!r) return fail(404, '회의가 없습니다.');
      let meta = {};
      try { meta = JSON.parse(r.metadata || '{}'); } catch (_) {}
      if (meta.private) {
        const validPins = Array.isArray(meta.pins) && meta.pins.length
          ? meta.pins : (meta.pin ? [meta.pin] : []);
        if (!pin || !validPins.includes(pin)) return fail(403, 'pin');
      }
      const parts = await roomSvc.listParticipants(room);
      const me = parts.find((p) => p.identity === owner);
      if (!me) return fail(403, '회의에 참가 중이 아닙니다.');
      const now = Math.floor(Date.now() / 1000);
      // 같은 TV 가 다시 띄우면 이전 코드는 버린다.
      for (const [c, rec] of camLinks) {
        if (rec.exp < now || (rec.room === room && rec.owner === owner)) camLinks.delete(c);
      }
      let code;
      do {
        code = require('crypto').randomBytes(6).toString('base64')
          .replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
      } while (code.length < 8 || camLinks.has(code));
      camLinks.set(code, { room, owner, ownerName: me.name || '', exp: now + CAM_LINK_SEC });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ code, expiresIn: CAM_LINK_SEC }));
    } catch (e) {
      return fail(500, String(e && e.message ? e.message : e));
    }
  }

  if (url.pathname === '/cam-token') {
    const code = (url.searchParams.get('code') || '').toString();
    const now = Math.floor(Date.now() / 1000);
    const rec = camLinks.get(code);
    const fail = (status, error) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error }));
    };
    if (!rec || rec.exp < now) {
      return fail(403, 'QR 이 만료됐습니다. TV 에서 QR 을 다시 띄워 주세요.');
    }
    if (!API_KEY || !API_SECRET) return fail(500, 'LiveKit key missing');
    try {
      const found = await roomSvc.listRooms([rec.room]);
      if (!found || !found[0]) return fail(404, '회의가 끝났습니다.');
      const parts = await roomSvc.listParticipants(rec.room);
      const tv = parts.find((p) => p.identity === rec.owner);
      if (!tv) return fail(404, 'TV 가 회의에 없습니다.');
      const appId = (url.searchParams.get('appId') || '').toString();
      const tvName = tv.name || rec.ownerName || '';
      const at = new AccessToken(API_KEY, API_SECRET, {
        identity: `tvcam-${rec.owner}`,
        name: tvName ? `${tvName} 카메라` : '카메라',
        ttl: '2h',
        metadata: JSON.stringify({ appId, camFor: rec.owner }),
      });
      // 소리 모드(휴대폰에서 고름): 휴대폰 마이크+스피커(기본) / 휴대폰 마이크+TV 스피커 /
      // TV 마이크·스피커. 그래서 마이크 송출·듣기를 허용하고, 고른 모드는 참가자
      // 속성(tvAudio)으로 알린다 → TV 가 자기 마이크·스피커를 맞춰 끈다.
      at.addGrant({
        roomJoin: true,
        room: rec.room,
        canPublish: true,
        canPublishSources: [TrackSource.CAMERA, TrackSource.MICROPHONE],
        canSubscribe: true,
        canPublishData: false,
        canUpdateOwnMetadata: true,
      });
      const token = await at.toJwt();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        serverUrl: LIVEKIT_URL,
        participantToken: token,
        room: rec.room,
        tvName,
      }));
    } catch (e) {
      return fail(500, String(e && e.message ? e.message : e));
    }
  }

  if (url.pathname !== '/token') {
    res.writeHead(404);
    return res.end('not found');
  }

  if (!API_KEY || !API_SECRET) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      error: 'LIVEKIT_API_KEY / LIVEKIT_API_SECRET 가 설정되지 않았습니다.',
    }));
  }

  const room = url.searchParams.get('room') || 'prism-demo';
  const name = url.searchParams.get('name') || `guest-${Date.now() % 1000}`;
  // identity(고정 식별값)와 name(표시 이름)을 분리.
  // 같은 identity로 재접속하면 서버가 이전 세션을 즉시 교체 → 유령 참가자 방지.
  const identity = url.searchParams.get('identity') || name;
  // 비밀번호는 헤더로 받는다(URL 쿼리 로그 노출 방지). 구버전 앱 호환용 쿼리 폴백.
  const pin = (req.headers['x-room-pin'] ||
    url.searchParams.get('pin') || '').toString().trim();
  const isCreate = url.searchParams.get('create') === 'true'; // 방 만들기 여부
  // dm(1:1 통화)·cctv 방은 여러 당사자가 공유하는 방 → 중복 생성/예약 검사 제외.
  const isShareRoom = room.startsWith('dm-') || room.startsWith('cctv-');
  const isCctv = room.startsWith('cctv-');
  // CCTV 호스트가 보내는 "활성 그룹 비번 집합"(쉼표 구분). 있으면 이 집합 전체가
  // 그 방의 유효 비번(그룹별 비번 여러 개). 없으면 단일 X-Room-Pin(통화/기존 호환).
  const pinsHeader = (req.headers['x-room-pins'] || '').toString().trim();
  const pinsSet = pinsHeader
    ? pinsHeader.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  // CCTV 시청자 차단 검사: 호스트가 차단한 기기(viewer-<uuid>)는 입장 거부.
  // (차단 정보는 Firestore cctvViewers/{code}__{uuid}.blocked — 서버 Admin 조회)
  if (isCctv && fbFirestore && identity.startsWith('viewer-')) {
    const vuuid = identity.slice('viewer-'.length);
    const ccode = room.slice('cctv-'.length);
    if (vuuid && ccode) {
      try {
        const vs = await fbFirestore.collection('cctvViewers')
          .doc(`${ccode}__${vuuid}`).get();
        if (vs.exists && vs.get('blocked') === true) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: '차단된 기기입니다.' }));
        }
      } catch (_) {}
    }
  }

  // ---- 방 존재 확인 + 비공개(입장코드) 검증 ----
  // 코드는 LiveKit 방 메타데이터에 저장(별도 DB 불필요).
  //  - 방 있음 + 비공개 → pin 일치해야 입장
  //  - 방 없음 + 만들기(create) → (비공개면 메타데이터와 함께) 생성
  //  - 방 없음 + 참여하기 → 거부(없는 방 입장/자동생성 방지)
  try {
    const found = await roomSvc.listRooms([room]);
    let existing = found && found[0];

    // CCTV 카메라 호스트(identity 'cam-')가 create 로 접속하며 비번을 "바꾼" 경우:
    // 기존 방은 옛 비번을 메타데이터에 갖고 있어 새 비번과 불일치로 거절된다.
    // 호스트는 자기 방 비번의 주인이므로, 기존 방의 메타데이터를 새 비번으로 "교체"한다.
    // (⚠️ 예전엔 deleteRoom + 재생성했는데, LiveKit 삭제 전파 지연으로 createRoom 이
    //  기존 방을 그대로 반환해 옛 비번이 남는 레이스가 있었다 — 시청자가 방을 살려둔
    //  채 비번을 연속 변경하면 재현. 그래서 방을 지우지 않고 updateRoomMetadata 로
    //  확실히 교체하고, 이전 비번으로 접속해 있던 시청자(viewer-)만 내보낸다.)
    // 비번이 같으면(원격 켜기·일반 재접속) 이 분기를 타지 않아 시청자가 끊기지 않는다.
    if (existing && isCctv && isCreate && identity.startsWith('cam-') &&
        (pinsSet.length || pin)) {
      let m = {};
      try { m = JSON.parse(existing.metadata || '{}'); } catch (_) {}
      const curSet = Array.isArray(m.pins) && m.pins.length
        ? m.pins.slice()
        : (m.pin ? [m.pin] : []);
      const newSet = pinsSet.length ? pinsSet.slice() : (pin ? [pin] : []);
      // 유효 비번 집합이 바뀌었으면(비번 변경) 기존 방 메타데이터를 새 집합으로 교체.
      const changed =
        newSet.slice().sort().join(',') !== curSet.sort().join(',');
      if (changed) {
        m.private = true;
        m.pins = newSet;
        m.pin = newSet[0]; // 하위호환(단일 pin 참조)
        const metaStr = JSON.stringify(m);
        try { await roomSvc.updateRoomMetadata(room, metaStr); } catch (_) {}
        existing.metadata = metaStr; // 아래 기존-방 검증이 새 비번을 쓰도록 갱신
        // 이전 비번으로 접속해 있던 시청자는 내보낸다(새 비번으로만 재접속 가능).
        try {
          const parts = await roomSvc.listParticipants(room);
          for (const p of parts) {
            if ((p.identity || '').startsWith('viewer-')) {
              try { await roomSvc.removeParticipant(room, p.identity); } catch (_) {}
            }
          }
        } catch (_) {}
      }
    }

    if (existing) {
      // 만들기(create)인데 같은 이름의 방이 이미 있으면 → 이름 중복 거부.
      // (두 번째 생성자가 기존 방에 흡수 입장되지 않고, 다른 이름을 쓰도록 안내)
      // 단, DM 통화방(dm-)은 두 당사자가 공유하는 방이라 중복 거부하지 않고 참여시킨다
      // (발신/수신이 동시에 create 로 들어오는 경쟁 조건 → "이미 사용 중" 오류 방지).
      if (isCreate && !isShareRoom) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: '이미 사용 중인 방 이름입니다. 다른 이름을 사용하세요.',
        }));
      }
      let meta = {};
      try { meta = JSON.parse(existing.metadata || '{}'); } catch (_) {}
      if (meta.private) {
        // 유효 비번 집합(그룹별 비번 여러 개) — 없으면 단일 meta.pin.
        const validPins = Array.isArray(meta.pins) && meta.pins.length
          ? meta.pins
          : (meta.pin ? [meta.pin] : []);
        const now = Math.floor(Date.now() / 1000);
        const akey = `${room}|${clientIp(req)}`;
        const rec = pinAttempts.get(akey) || { fails: 0, lockUntil: 0 };
        // 잠금 중이면 거부(남은 시간 안내 + Retry-After).
        if (rec.lockUntil > now) {
          const remain = rec.lockUntil - now;
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'Retry-After': String(remain),
          });
          return res.end(JSON.stringify({
            error: `비밀번호를 여러 번 틀려 입장이 제한됐습니다. 약 ${Math.ceil(remain / 60)}분 후 다시 시도해 주세요.`,
          }));
        }
        if (!pin || !validPins.includes(pin)) {
          rec.fails += 1;
          let locked = false;
          if (rec.fails >= PIN_MAX_FAILS) {
            rec.lockUntil = now + PIN_LOCK_SEC;
            rec.fails = 0;
            locked = true;
          }
          pinAttempts.set(akey, rec);
          // 이번 실패로 잠금에 도달한 경우: 잠금 안내(429).
          if (locked) {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'Retry-After': String(PIN_LOCK_SEC),
            });
            return res.end(JSON.stringify({
              error: `비밀번호를 ${PIN_MAX_FAILS}번 틀려 ${Math.ceil(PIN_LOCK_SEC / 60)}분간 입장이 제한됩니다. 잠시 후 다시 시도해 주세요.`,
            }));
          }
          // 아직 여유가 있으면: 남은 시도 횟수 안내(403).
          const left = PIN_MAX_FAILS - rec.fails;
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            error: `입장 코드가 올바르지 않습니다. (남은 시도 ${left}회)`,
          }));
        }
        pinAttempts.delete(akey); // 성공 시 실패 카운트 리셋
      }
    } else {
      if (isCreate) {
        const now = Math.floor(Date.now() / 1000);
        // 방 종료 후 예약창: RESERVE_SEC 동안은 원래 방장만 같은 이름 재생성 가능.
        // 다른 사람이 그 이름으로 만들려 하면 잠시 막는다.
        // 공유 방(dm/cctv)은 여러 당사자가 만들 수 있어야 하므로 예약창 검사 제외.
        const rec = recentlyEnded.get(room);
        if (!isShareRoom &&
            rec && (now - rec.endedAt) < RESERVE_SEC && rec.host !== identity) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            error: '최근까지 사용된 방 이름입니다. 잠시 후 다시 시도하세요.',
          }));
        }

        // 회의 제한: 공유 방(dm/cctv)은 제외. 방장이 예약창 안에 같은 방을 다시 만들면
        // 이전 회의를 이어가는 것으로 본다(앱 오류 재시작 시 횟수를 다시 쓰지 않고,
        // 시간 제한도 처음부터 다시 시작되지 않는다).
        const limitAppId = (url.searchParams.get('appId') || '').toString();
        const lim = isShareRoom
          ? null
          : limitForApp(await meetingLimitConfig(), limitAppId);
        const limited = !!(lim && lim.enabled);
        const counted = limited && lim.monthlyRooms > 0;
        const account = (url.searchParams.get('account') || '').toString();
        const qKey = counted ? quotaKeyFor(account, identity) : '';
        const carried = limited && rec && rec.host === identity &&
          rec.quotaKey === qKey && rec.maxDurationSec &&
          (now - rec.createdAt) < rec.maxDurationSec ? rec : null;
        if (counted && !(carried && carried.quotaCharged)) {
          const used = await quotaUsed(qKey);
          const pending = await pendingQuotaRooms(qKey);
          // 포인트로 산 횟수는 무료 한도 위에 얹는다(월초에 사라지지 않는 별도 잔량).
          const boughtRooms = (await quotaBought(qKey)).rooms;
          const allowance = lim.monthlyRooms + boughtRooms;
          if (used + pending >= allowance) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              error: boughtRooms > 0
                ? `이번 달 개설 가능 횟수 ${allowance}회(무료 ${lim.monthlyRooms} + 구매 ${boughtRooms})를 모두 사용했습니다.`
                : `이번 달 회의 개설 ${lim.monthlyRooms}회를 모두 사용했습니다. 다음 달 1일부터 다시 만들 수 있습니다.`,
              code: 'meeting_quota_exceeded',
            }));
          }
        }
        recentlyEnded.delete(room); // 재생성되면 예약 해제

        // 회원/비회원 차등 유지시간.
        // TODO(로그인): 로그인·회원 검증 붙으면 여기서 isMember 를 판정한다
        //   (예: 검증된 세션/토큰 확인). 지금은 인증 체계가 없어 전원 게스트 취급.
        const isMember = false;
        // CCTV 방은 최대 유지시간 제한 없음(카메라가 앱을 끄면 빈 방이 되어 emptyTimeout으로 종료).
        const baseSec = isCctv ? 0 : (isMember ? ROOM_MAX_SEC_MEMBER : ROOM_MAX_SEC);
        let maxSec = carried
          ? carried.maxDurationSec
          : (limited && lim.maxMinutes > 0 ? lim.maxMinutes * 60 : baseSec);

        // 포인트로 산 "회의 시간 60분 연장" 사용 — extend=1 일 때만 쓴다.
        // 자동으로 쓰지 않는 이유: 일찍 끝낼 회의에 멋대로 한 장을 태우면 안 된다.
        // 쓸지 말지는 앱 화면에서 사용자가 고르고, 서버는 시킬 때만 깎는다.
        // 이어가기(carried)는 이미 늘어난 시간을 그대로 쓰므로 다시 깎지 않는다.
        let extendUsedMin = 0;
        if (limited && !carried && !isShareRoom && maxSec > 0 &&
            ['1', 'true', 'y'].includes((url.searchParams.get('extend') || '').toLowerCase())) {
          const eKey = quotaKeyFor(account, identity);
          if (fbFirestore) {
            try {
              const admin = require('firebase-admin');
              const eRef = boughtDoc(eKey);
              extendUsedMin = await fbFirestore.runTransaction(async (tx) => {
                const snap = await tx.get(eRef);
                const have = Math.max(0, Number(snap.exists ? snap.get('minutes') || 0 : 0));
                if (have < EXTEND_UNIT_MIN) return 0;
                tx.set(eRef, {
                  minutes: have - EXTEND_UNIT_MIN,
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                }, { merge: true });
                return EXTEND_UNIT_MIN;
              });
            } catch (e) {
              // 못 깎았으면 늘리지도 않는다 — 공짜 연장이 생기지 않게.
              console.log('extend tx failed:', e && e.message ? e.message : e);
              extendUsedMin = 0;
            }
          }
          if (extendUsedMin > 0) {
            maxSec += extendUsedMin * 60;
            console.log(`[extend] ${account || identity} +${extendUsedMin}분 (room=${room})`);
          }
        }

        // 만들기: 공개/비공개 모두 즉시 생성. 방장(host)=생성자 identity 저장.
        // createdAt + maxDurationSec: 최대 유지시간 초과 시 sweeper가 자동 종료.
        const meta = { host: identity, createdAt: carried ? carried.createdAt : now };
        if (maxSec > 0) meta.maxDurationSec = maxSec;
        // 이어가기 때 연장분이 따라가도록 기록(문의 대응·정산 확인용).
        if (extendUsedMin > 0) meta.extendMin = extendUsedMin;
        else if (carried && carried.extendMin) meta.extendMin = carried.extendMin;
        if (!isShareRoom) meta.ownerKey = quotaKeyFor(account, identity); // 사용 통계용
        if (counted) {
          meta.quotaKey = qKey;
          meta.quotaApp = limitAppId;
          meta.quotaCharged = carried ? carried.quotaCharged : false;
          meta.otherAt = carried ? carried.otherAt : 0;
          // 운영자가 Firestore 에서 알아볼 수 있게 계정을 문서에 남긴다.
          if (fbFirestore) {
            quotaDoc(qKey).set({ user: account || identity, month: quotaMonthKey() },
              { merge: true }).catch(() => {});
          }
        }
        // 비번 집합(그룹별 여러 개)이 오면 그 전체를 유효 비번으로 저장. 없으면 단일 pin.
        if (pinsSet.length) {
          meta.private = true;
          meta.pins = pinsSet;
          meta.pin = pinsSet[0]; // 하위호환(단일 pin 참조 코드용)
        } else if (pin) {
          meta.private = true;
          meta.pin = pin;
        }
        await roomSvc.createRoom({
          name: room,
          emptyTimeout: EMPTY_SEC, // 아무도 안 들어오면 이 시간 뒤 삭제
          metadata: JSON.stringify(meta),
        });
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: '존재하지 않는 방이거나 아직 시작되지 않았습니다.',
        }));
      }
    }
  } catch (e) {
    // 방 조회 실패 시 토큰 발급은 진행(안정성 우선)
    console.log('room check error:', e && e.message ? e.message : e);
  }

  try {
    // 브랜드 구분용 appId(패키지명)를 참가자 메타데이터에 심어, LiveKit 웹훅에서
    // 브랜드별 사용량을 집계할 수 있게 한다(앱은 이미 ?appId= 로 보냄).
    const appId = (url.searchParams.get('appId') || '').toString();
    const at = new AccessToken(API_KEY, API_SECRET, {
      identity: identity,
      name: name,
      ttl: '2h',
      metadata: JSON.stringify({ appId }),
    });
    at.addGrant({
      roomJoin: true,
      room: room,
      canPublish: true,
      canSubscribe: true,
      // 앱이 회의 중 "말하는 언어"를 참가자 속성(setAttributes)으로 갱신할 수 있게 허용.
      canUpdateOwnMetadata: true,
    });
    const token = await at.toJwt();

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ serverUrl: LIVEKIT_URL, participantToken: token }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e) }));
  }
});

// 방 최대 유지시간 sweeper: SWEEP_SEC(기본 3분)마다 방을 훑어
// 생성 후 maxDurationSec 초과분을 삭제. 생성시각(메타 createdAt) 기준이라 재시작에도 안전.
setInterval(async () => {
  try {
    const rooms = await roomSvc.listRooms();
    const now = Math.floor(Date.now() / 1000);
    for (const r of rooms) {
      let meta = {};
      try { meta = JSON.parse(r.metadata || '{}'); } catch (_) {}
      if (meta.maxDurationSec && meta.createdAt &&
          (now - meta.createdAt) >= meta.maxDurationSec) {
        try {
          await roomSvc.deleteRoom(r.name);
          markEnded(r.name, meta.host, meta); // 자동 종료도 예약 대상(방장만 재생성)
          console.log('auto-closed (time limit):', r.name);
        } catch (_) {}
      } else if (meta.quotaKey && !meta.quotaCharged) {
        try {
          const lim = limitForApp(await meetingLimitConfig(), meta.quotaApp);
          await checkQuotaCharge(r, meta, now, lim);
        } catch (e) {
          console.log('quota charge failed:', e && e.message ? e.message : e);
        }
      }
    }
    // 만료된 예약 정리
    for (const [nm, rec] of recentlyEnded) {
      if (now - rec.endedAt >= RESERVE_SEC) recentlyEnded.delete(nm);
    }
    // 만료된 비밀번호 시도 기록 정리
    for (const [k, rec] of pinAttempts) {
      if ((rec.lockUntil || 0) < now && (rec.fails || 0) === 0) {
        pinAttempts.delete(k);
      } else if ((rec.lockUntil || 0) !== 0 && rec.lockUntil < now) {
        pinAttempts.delete(k);
      }
    }
  } catch (e) {
    console.log('sweep error:', e && e.message ? e.message : e);
  }
}, SWEEP_SEC * 1000);

// 테스트에서 내부 함수를 직접 부를 수 있게 열어 둔다(서버 동작에는 영향 없음).
module.exports = {
  server, checkQuotaCharge, quotaBought, quotaUsed, quotaKeyFor,
  boughtDoc, quotaDoc, validRequestId, ITEM_GRANTS,
};

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[prism-token-server] listening on :${PORT}`);
  console.log(`  LIVEKIT_URL = ${LIVEKIT_URL}`);
  console.log(`  API key set = ${API_KEY ? 'yes' : 'NO (토큰 발급 불가)'}`);
  console.log(`  번역 key set = ${GOOGLE_TRANSLATE_API_KEY ? 'yes' : 'NO (/translate 비활성)'}`);
  console.log(`  Azure 번역 = ${AZURE_TRANSLATE_KEY ? `yes (${AZURE_TRANSLATE_REGION})` : 'NO (provider=azure 비활성)'}`);
  console.log(`  기본 엔진   = ${TRANSLATE_PROVIDER}`);
  console.log(`  FCM(통화)   = ${fbMessaging ? 'yes' : 'NO (/call 비활성 — FIREBASE_SERVICE_ACCOUNT 필요)'}`);
  console.log(`  VoIP(iOS)   = ${apnProviders ? `yes (topic ${APNS_BUNDLE_ID}.voip; prod키=${apnProviders.prod ? 'Y' : 'N'} dev키=${apnProviders.sandbox ? 'Y' : 'N'})` : 'NO (APNS_KEY_P8/KEY_ID/TEAM_ID 필요 — iOS 꺼진앱 수신 불가)'}`);
  console.log(`  사용량 집계 = ${fbFirestore ? 'yes (POST /livekit-webhook, GET /usage)' : 'NO (Firestore 없음)'}`);
  console.log(`  사용량 알림 = ${USAGE_ALERT_MINUTES ? `${USAGE_ALERT_MINUTES}분 기준 80/100%${ALERT_WEBHOOK_URL ? '' : ' (ALERT_WEBHOOK_URL 없음 → 로그만)'}` : 'off'}`);
  console.log(`  엔드포인트  = GET /token | POST /translate | POST /call | POST /cctv-wake | POST /cctv-pins | GET /cctv-name | POST /cctv-viewer | GET /cctv-viewers | POST /cctv-block | POST /livekit-webhook | GET /usage | GET /rooms | GET /meeting-quota | POST /meeting-quota/grant | GET /usage-stats`);
});
