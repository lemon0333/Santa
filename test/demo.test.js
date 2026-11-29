// 시연 모드 흐름: 가짜 신청자 자동 준비 → 신청 → 관리자 매칭·발표 → 가짜 상대 자동 수락 → 연락처 공개 → 초기화
const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../lib/app');
const { memoryStore, redisStore } = require('../lib/store');
const { fakeRedis } = require('./fake-redis');
const mkStore = process.env.STORE === 'redis' ? () => redisStore(fakeRedis()) : memoryStore;

function setup(demo = true) {
  const store = mkStore(), sent = [];
  const app = createApp({ store, mail: async (to) => sent.push(to), enqueue: async () => {},
    cfg: { emailDomain: 'khu.ac.kr', secret: 's', adminPassword: 'demo', siteUrl: 'http://x', dev: demo, demo } });
  const client = () => {
    const jar = {};
    const call = async (method, path, body) => {
      const r = await app({ method, path, cookies: jar, body, ip: '1.1.1.1' });
      for (const c of r.cookies || []) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
      return r;
    };
    return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b) };
  };
  return { store, sent, client };
}
const profile = { gender: 'M', want_gender: 'F', dept: '', student_no: '21', birth: '2002-03-15', mbti: 'ENTP', instagram: 'guest_me', likes: ['☕ 카페 투어', '🎮 게임'], xmas: ['🎪 크리스마스 마켓'], agree_collect: true, agree_share: true };

test('시연 모드: 전체 흐름을 메일 없이 끝까지', async () => {
  const { store, sent, client } = setup();
  const u = client(), a = client();
  const cfg = await u.get('/api/config');
  assert.equal(cfg.json.demo.adminPassword, 'demo');
  assert.equal(cfg.json.phase, 'open');
  assert.equal((await store.listApplicants()).length, 30);

  const r = await u.post('/api/auth/request', { email: 'guest@khu.ac.kr' });
  assert.ok(r.json.devCode);
  assert.equal((await u.post('/api/auth/verify', { email: 'guest@khu.ac.kr', code: r.json.devCode })).status, 200);
  assert.equal((await u.post('/api/apply', profile)).status, 200);

  assert.equal((await a.post('/api/admin/login', { password: 'demo' })).status, 200);
  assert.equal((await a.post('/api/admin/phase', { phase: 'closed' })).status, 200);
  assert.equal((await a.post('/api/admin/match', { commit: true })).status, 200);
  assert.equal((await a.post('/api/admin/phase', { phase: 'announced' })).status, 200);

  const res = await u.get('/api/result');
  assert.equal(res.json.announced, true);
  assert.equal((await u.post('/api/result/answer', { answer: 'yes' })).status, 200);
  const after = await u.get('/api/result');
  assert.match(JSON.stringify(after.json), /santa_demo_/); // 서로 수락 → 상대 연락처 공개
  assert.equal(sent.length, 0, '시연 모드에서는 메일을 보내지 않음');

  assert.equal((await u.post('/api/demo/reset', {})).status, 200);
  assert.equal((await u.get('/api/config')).json.phase, 'open');
  assert.equal((await store.listApplicants()).length, 30);
});

test('운영 모드에서는 시연 기능이 꺼져 있음', async () => {
  const { client } = setup(false);
  const c = client();
  assert.equal((await c.get('/api/config')).json.demo, null);
  assert.equal((await c.post('/api/demo/reset', {})).status, 404);
});
