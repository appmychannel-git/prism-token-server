// 가짜 Firestore / LiveKit — require.cache 에 미리 꽂아 index.js 가 이것을 쓰게 한다.
const path = require('path');

// ---- Firestore ----
const store = new Map(); // "col/doc" -> object

const INC = Symbol('increment');
const TS = Symbol('serverTimestamp');

function applyValue(prev, v) {
  if (v && v.__inc === INC) return Number(prev || 0) + v.n;
  if (v && v.__ts === TS) return Date.now();
  return v;
}

function docRef(col, id) {
  const path_ = `${col}/${id}`;
  return {
    id,
    path: path_,
    async get() {
      const d = store.get(path_);
      return {
        exists: d !== undefined,
        data: () => (d === undefined ? undefined : { ...d }),
        get: (f) => (d === undefined ? undefined : d[f]),
      };
    },
    async set(data, opts) {
      const prev = (opts && opts.merge && store.get(path_)) || {};
      const next = { ...prev };
      for (const [k, v] of Object.entries(data)) next[k] = applyValue(prev[k], v);
      store.set(path_, next);
    },
  };
}

const firestore = () => ({
  collection: (col) => ({ doc: (id) => docRef(col, id) }),
  async runTransaction(fn) {
    // 경합 없는 단일 스레드 테스트 — 읽기는 바로, 쓰기는 커밋 때 반영.
    const writes = [];
    const tx = {
      get: (ref) => ref.get(),
      set: (ref, data, opts) => { writes.push([ref, data, opts]); },
    };
    const out = await fn(tx);
    for (const [ref, data, opts] of writes) await ref.set(data, opts);
    return out;
  },
});
firestore.FieldValue = {
  increment: (n) => ({ __inc: INC, n }),
  serverTimestamp: () => ({ __ts: TS }),
};

const fakeAdmin = {
  initializeApp() {},
  credential: { cert: () => ({}) },
  messaging: () => ({}),
  auth: () => ({}),
  firestore,
};

// ---- LiveKit ----
const rooms = [];
class RoomServiceClient {
  // 실제 SDK 처럼 이름 목록으로 거를 수 있어야 한다(안 거르면 "이름 중복" 오판).
  async listRooms(names) {
    if (Array.isArray(names) && names.length) {
      return rooms.filter((r) => names.includes(r.name));
    }
    return rooms;
  }
  async listParticipants() { return []; }
  async updateRoomMetadata(name, md) {
    const r = rooms.find((x) => x.name === name);
    if (r) r.metadata = md;
  }
  async createRoom(opts) {
    rooms.push({ name: opts.name, metadata: opts.metadata, numParticipants: 0 });
    return rooms[rooms.length - 1];
  }
  async deleteRoom(name) {
    const i = rooms.findIndex((x) => x.name === name);
    if (i >= 0) rooms.splice(i, 1);
  }
}
class AccessToken { addGrant() {} async toJwt() { return 'jwt'; } }
class WebhookReceiver { receive() { return {}; } }
const TrackSource = {};

// firebase-admin 은 로컬 node_modules 에 없다(Render 에서만 설치). 해석 전에 가로챈다.
function install() {
  const Module = require('module');
  const fakes = {
    'firebase-admin': fakeAdmin,
    'livekit-server-sdk': { AccessToken, RoomServiceClient, WebhookReceiver, TrackSource },
  };
  const orig = Module._load;
  Module._load = function (request, ...rest) {
    if (Object.prototype.hasOwnProperty.call(fakes, request)) return fakes[request];
    return orig.call(this, request, ...rest);
  };
}

module.exports = { install, store, rooms, fakeAdmin };
