// 핵심 API 로직. 저장소/메일/작업큐를 주입받아서 Vercel 함수와 로컬 개발 서버가 같은 코드를 씀.
const crypto = require('crypto');
const DEPARTMENTS = require('./departments');
const { INFO, TREE } = DEPARTMENTS;
const { compatPublic, saju } = require('./compat');
const { runMatching, canPair } = require('./matching');
const TASTES = require('./tastes');
const session = require('./session');
const { resetDemo, isDemoUser } = require('./demo');

class HttpError extends Error { constructor(status, msg, field) { super(msg); this.status = status; this.field = field; } }
const bad = (msg, status = 400, field) => { throw new HttpError(status, msg, field); };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const normEmail = (e) => String(e || '').trim().toLowerCase();
// 사용자 ID (기존 가입자와 호환되도록 형식 고정. 절대 바꾸지 말 것)
const uidOf = (email) => sha('uid:' + email).slice(0, 20);
// 제외 목록용 키: 비밀키 HMAC이라 DB만 봐서는 메일 주소를 역추적할 수 없음
const exKeyOf = (email, key) => 'x' + crypto.createHmac('sha256', 'ex:' + key).update(email).digest('hex').slice(0, 24);
const own = (obj, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(obj, k);
// 인스타 아이디: 앞의 @와 링크 부분을 떼고 규칙에 맞는지 확인
const normInsta = (v) => { const id = String(v || '').trim().replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/^@/, '').replace(/\/.*$/, ''); return /^[A-Za-z0-9._]{1,30}$/.test(id) ? id.toLowerCase() : ''; };
// 카카오톡 ID: 영문 소문자·숫자·마침표·밑줄·하이픈 4~20자
const normKakao = (v) => { const id = String(v || '').trim().toLowerCase(); return /^[a-z0-9._-]{4,20}$/.test(id) ? id : ''; };
// 관리자 화면 등에서 사람을 가리킬 때 쓰는 표시 (인스타 우선, 없으면 카톡)
const handleOf = (u) => (u.instagram ? '@' + u.instagram : u.kakao ? '카톡 ' + u.kakao : '(연락처 없음)');
const ANSWER_HOURS = 48;
// 개인정보 일괄 삭제일: 답변 마감(발표 + 48시간) 다음 날 (발표일을 바꾸면 같이 바뀜)
const kstParts = (iso) => { const d = new Date(Date.parse(iso) + 9 * 36e5); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours() }; };
const retentionOf = (announceAt) => { const k = kstParts(new Date(Date.parse(announceAt) + (ANSWER_HOURS + 24) * 36e5).toISOString()); return `${k.y}년 ${k.m}월 ${k.d}일`; };
const answerCloseOf = (announceAt) => { const k = kstParts(new Date(Date.parse(announceAt) + ANSWER_HOURS * 36e5).toISOString()); return `${k.m}월 ${k.d}일 ${k.h}시`; };

function createApp({ store, mail, enqueue, cfg }) {
  // 시연 모드에서는 어떤 경우에도 실제 메일을 보내지 않음
  if (cfg.demo) mail = async (to, subject) => console.log(`[시연 모드 · 메일 생략] ${subject}`);
  const uid = (email) => uidOf(email);
  const exKey = (email) => exKeyOf(email, cfg.secret);
  const EMAIL_RE = new RegExp(`^[a-z0-9._%+-]+@${cfg.emailDomain.replace(/\./g, '\\.')}$`);
  const SESSION_DAYS = 30;
  // 사용자 알림: 학교 메일 + (적었다면) 평소 쓰는 메일로도
  const notify = async (u, subject, text) => {
    const to = [...new Set([u.email, u.notify_email].filter(Boolean))];
    for (const addr of to) await mail(addr, subject, text).catch((e) => console.error('mail fail', u.id, e.message));
  };

  const answerDeadline = (s) => (s.announcedAt ? new Date(Date.parse(s.announcedAt) + ANSWER_HOURS * 36e5).toISOString() : null);

  const routes = {
    'GET /api/config': async () => {
      let s = await store.getSettings();
      // 시연 모드: 처음 들어왔을 때 가짜 신청자와 신청 기간을 준비
      if (cfg.demo && !s.demoSeededAt) { await resetDemo(store, uidOf, cfg.emailDomain); s = await store.getSettings(); }
      return {
        phase: s.phase, closeAt: s.closeAt, announceAt: s.announceAt, emailDomain: cfg.emailDomain, departments: TREE, tastes: TASTES, retentionDate: retentionOf(s.announceAt), answerCloseText: answerCloseOf(s.announceAt),
        demo: cfg.demo ? { adminPassword: cfg.adminPassword } : null,
        umami: cfg.umamiId ? { id: cfg.umamiId, src: cfg.umamiSrc || 'https://cloud.umami.is/script.js' } : null,
        // 신청자 수·성비는 공개하지 않음 (관리자 페이지에서만)
      };
    },

    // 1) 인증 코드 발송 (메일별 하루 5번, IP별 시간당 20번)
    'POST /api/auth/request': async ({ body, ip }) => {
      const email = normEmail(body.email);
      if (!EMAIL_RE.test(email)) bad(`@${cfg.emailDomain} 학교 메일만 가능해요`);
      if (ip && (await store.hit('ip-code:' + ip, 3600)) > 20) bad('요청이 너무 많아요. 잠시 뒤에 다시 해주세요', 429);
      const prev = await store.getCode(email);
      if (prev && Date.now() - prev.sentAt < 60_000) bad('1분 뒤에 다시 시도해 주세요', 429);
      if ((await store.hit('mail-code:' + email, 86400)) > 5) bad('오늘은 인증 메일을 더 보낼 수 없어요. 내일 다시 해주세요', 429);
      const code = String(crypto.randomInt(100000, 1000000));
      await store.putCode(email, { codeHash: sha(email + code), expires: Date.now() + 10 * 60_000, attempts: 0, sentAt: Date.now() });
      await mail(email, '[산타가 이어줄게] 인증 코드', `인증 코드: ${code}\n10분 안에 입력해 주세요.\n\n본인이 요청하지 않았다면 이 메일은 무시하세요.`);
      return { ok: true, ...(cfg.dev ? { devCode: code } : {}) };
    },

    // 2) 코드 확인 → 로그인 쿠키 (코드당 5번, 메일별 하루 15번까지 시도)
    'POST /api/auth/verify': async ({ body }) => {
      const email = normEmail(body.email);
      const c = await store.getCode(email);
      if (!c || c.expires < Date.now()) bad('코드가 만료됐어요. 다시 받아주세요');
      if ((c.attempts || 0) >= 5) bad('시도 횟수를 넘었어요. 코드를 다시 받아주세요', 429);
      if (sha(email + String(body.code || '').trim()) !== c.codeHash) {
        await store.incCodeAttempts(email);
        if ((await store.hit('verify-fail:' + email, 86400)) >= 15) await store.deleteCode(email);
        bad('코드가 맞지 않아요');
      }
      await store.deleteCode(email);
      const id = uid(email);
      await store.createUserIfMissing({ id, email, applied: false, createdAt: new Date().toISOString() });
      return { ok: true, __cookie: session.sign({ uid: id, exp: Date.now() + SESSION_DAYS * 864e5 }, cfg.secret) };
    },
    'POST /api/auth/logout': async () => ({ ok: true, __cookie: '' }),

    'GET /api/me': async (ctx) => {
      const u = await needUser(ctx);
      return { ...selfView(u), saju: u.birth ? saju(u.birth) : null };
    },

    // 3) 신청서 제출/수정 (신청 기간에만)
    'POST /api/apply': async (ctx) => {
      const u = await needUser(ctx);
      const s = await store.getSettings();
      if (s.phase !== 'open') bad('지금은 신청 기간이 아니에요');
      const b = ctx.body;
      validate(b, u);
      const rawEx = String(b.exclude_emails || '').trim();
      const excludes = rawEx.split(/[\s,]+/).map(normEmail).filter((e) => EMAIL_RE.test(e) && e !== u.email).slice(0, 30);
      await store.putUser({
        ...u,
        gender: b.gender, want_gender: b.want_gender, dept: own(INFO, b.dept) ? b.dept : '', allow_same_dept: b.same_dept === 'ok', same_campus: !!b.same_campus, student_no: b.student_no,
        birth: b.birth, mbti: b.mbti.toUpperCase(), intro: String(b.intro || '').trim().slice(0, 200), instagram: normInsta(b.instagram), kakao: normKakao(b.kakao), notify_email: normEmail(b.notify_email) || null,
        likes: b.likes, xmas: b.xmas,
        // 칸을 비워 두면 기존 제외 목록 유지. 제외할 사람의 메일은 저장하지 않고 해시 ID만 저장.
        ...(rawEx ? { exclude: excludes.map((e) => exKey(e)), excludeCount: excludes.length } : {}),
        ...(b.clear_exclude ? { exclude: [], excludeCount: 0 } : {}),
        applied: true, agreedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      return { ok: true };
    },

    'POST /api/apply/cancel': async (ctx) => {
      const u = await needUser(ctx);
      if ((await store.getSettings()).phase !== 'open') bad('신청 기간이 끝나서 취소할 수 없어요');
      await store.putUser({ ...u, applied: false });
      return { ok: true };
    },

    // 탈퇴: 프로필과 사진 즉시 삭제
    'POST /api/account/delete': async (ctx) => {
      const u = await needUser(ctx);
      await store.deleteUser(u.id);
      return { ok: true, __cookie: '' };
    },

    // 4) 결과
    'GET /api/result': async (ctx) => {
      const u = await needUser(ctx);
      const s = await store.getSettings();
      if (s.phase !== 'announced') return { announced: false, announceAt: s.announceAt };
      if (!u.match || u.match.runId !== s.runId) return { announced: true, matched: false, applied: !!u.applied };
      const found = await matchOf(u, s);
      if (!found || !found.other || found.other.blocked) return { announced: true, matched: true, partnerGone: true };
      const { m, other, mine, theirs } = found;
      const deadline = answerDeadline(s);
      const expired = deadline && Date.now() > Date.parse(deadline);
      const blocked = m.aBlock || m.bBlock;
      const both = mine === 'yes' && theirs === 'yes' && !blocked;
      const info = INFO[other.dept] || {};
      return {
        announced: true, matched: true, deadline, expired: !!expired,
        // 이름은 받지 않음. 수락 전: 단과대(학과를 고른 경우) + MBTI + 궁합 / 서로 수락 후: 학과, 학번, 인스타
        partner: {
          college: info.college || null, mbti: other.mbti, intro: other.intro, likes: other.likes || [], xmas: other.xmas || [], element: compatPublic(u, other).saju.theirElement,
          ...(both ? { dept: other.dept || null, student_no: other.student_no, revealed: true, instagram: other.instagram || null, kakao: other.kakao || null } : {}),
        },
        compat: compatPublic(u, other),
        myAnswer: mine || null,
        theirAnswer: mine ? (theirs || (expired ? 'expired' : 'waiting')) : null,
        iBlocked: !!(m.aId === u.id ? m.aBlock : m.bBlock),
        blocked: !!blocked,
      };
    },

    'POST /api/result/answer': async (ctx) => {
      const u = await needUser(ctx);
      const s = await store.getSettings();
      if (s.phase !== 'announced') bad('아직 발표 전이에요');
      const deadline = answerDeadline(s);
      if (deadline && Date.now() > Date.parse(deadline)) bad('답변 기한이 지났어요');
      const found = await matchOf(u, s);
      if (!found || !found.other || found.other.blocked) bad('매칭이 없어요', 404);
      const field = found.m.aId === u.id ? 'aAnswer' : 'bAnswer';
      const ans = ctx.body.answer === 'yes' ? 'yes' : 'no';
      let updated = await store.setAnswer(found.m.mid, field, ans);
      if (!updated) bad('이미 답했어요');
      // 시연 모드: 상대가 가짜 신청자면 자동으로 수락해서 '서로 수락 → 연락처 공개'까지 볼 수 있게
      if (cfg.demo && isDemoUser(found.other)) updated = (await store.setAnswer(found.m.mid, field === 'aAnswer' ? 'bAnswer' : 'aAnswer', 'yes')) || updated;
      if (updated.aAnswer === 'yes' && updated.bAnswer === 'yes') {
        for (const x of [u, found.other]) await notify(x, '[산타가 이어줄게] 서로 수락했어요! 🎄', `상대방도 수락했어요. ${cfg.siteUrl} 에서 연락처를 확인해 보세요.`).catch(console.error);
      } else if (ans === 'yes' && !updated[field === 'aAnswer' ? 'bAnswer' : 'aAnswer']) {
        await notify(found.other, '[산타가 이어줄게] 상대가 답을 기다리고 있어요 💌', `${cfg.siteUrl} 에서 매칭 결과를 확인하고 답해 주세요. 기한: 발표 후 ${ANSWER_HOURS}시간`).catch(console.error);
      }
      return { ok: true };
    },

    // 차단: 내 연락처를 상대에게서 숨기고 자동으로 신고 접수
    'POST /api/result/block': async (ctx) => {
      const u = await needUser(ctx);
      const s = await store.getSettings();
      if (s.phase !== 'announced') bad('아직 발표 전이에요');
      if ((await store.hit('report:' + u.id, 86400)) > 10) bad('오늘은 더 신고할 수 없어요', 429);
      const found = await matchOf(u, s);
      if (!found) bad('매칭이 없어요', 404);
      await store.setMatchField(found.m.mid, found.m.aId === u.id ? 'aBlock' : 'bBlock', true);
      await store.putReport({ reporterId: u.id, targetId: found.m.aId === u.id ? found.m.bId : found.m.aId, reason: '[차단] ' + String(ctx.body.reason || '').slice(0, 500), createdAt: new Date().toISOString() });
      return { ok: true };
    },

    'POST /api/report': async (ctx) => {
      const u = await needUser(ctx);
      const s = await store.getSettings();
      if (s.phase !== 'announced') bad('아직 발표 전이에요');
      if ((await store.hit('report:' + u.id, 86400)) > 10) bad('오늘은 더 신고할 수 없어요', 429);
      const found = await matchOf(u, s);
      if (!found) bad('매칭이 없어요', 404);
      await store.putReport({ reporterId: u.id, targetId: found.m.aId === u.id ? found.m.bId : found.m.aId, reason: String(ctx.body.reason || '').slice(0, 500), createdAt: new Date().toISOString() });
      return { ok: true };
    },

    // ---------- 관리자 ----------
    // 시연 모드 전용: 누구나 처음 상태로 되돌리기 (IP당 시간당 20번)
    'POST /api/demo/reset': async ({ ip }) => {
      if (!cfg.demo) bad('없는 기능이에요', 404);
      if (ip && (await store.hit('demo-reset:' + ip, 3600)) > 20) bad('잠시 뒤에 다시 해주세요', 429);
      await resetDemo(store, uidOf, cfg.emailDomain);
      return { ok: true, __cookie: '' };
    },

    'POST /api/admin/login': async ({ body, ip }) => {
      if (!cfg.adminPassword) bad('ADMIN_PASSWORD가 설정되지 않았어요', 500);
      // IP별 15분에 5번, 전체 15분에 30번 틀리면 잠금
      if ((await store.hit('admin-fail:' + ip, 900, 0)) >= 5 || (await store.hit('admin-fail', 900, 0)) >= 30) bad('로그인 실패가 많아서 15분 동안 잠겼어요', 429);
      const a = Buffer.from(sha(String(body.password || ''))), b = Buffer.from(sha(cfg.adminPassword));
      if (!crypto.timingSafeEqual(a, b)) { await store.hit('admin-fail', 900); await store.hit('admin-fail:' + ip, 900); console.warn('admin login fail', ip); bad('비밀번호가 틀렸어요', 401); }
      return { ok: true, __adminCookie: session.sign({ admin: true, exp: Date.now() + 12 * 36e5 }, cfg.secret) };
    },
    'GET /api/admin/stats': async (ctx) => {
      needAdmin(ctx);
      const s = await store.getSettings();
      const users = await applicants();
      const matches = s.runId ? await store.listMatches(s.runId) : [];
      const group = (f) => Object.entries(users.reduce((acc, u) => ((acc[f(u)] = (acc[f(u)] || 0) + 1), acc), {})).map(([k, c]) => ({ k, c })).sort((a, b) => b.c - a.c);
      const reports = await store.listReports();
      const byId = Object.fromEntries(users.map((u) => [u.id, u]));
      return {
        phase: s.phase, closeAt: s.closeAt, announceAt: s.announceAt, announcedAt: s.announcedAt, total: users.length,
        byGender: group((u) => `${u.gender}→${u.want_gender}`), byCampus: group((u) => (INFO[u.dept] || {}).campus || '?'), byDept: group((u) => u.dept || '(선택 안 함)'),
        matches: matches.length, accepted: matches.filter((m) => m.aAnswer === 'yes' && m.bAnswer === 'yes').length,
        answered: matches.reduce((n, m) => n + (m.aAnswer ? 1 : 0) + (m.bAnswer ? 1 : 0), 0),
        reports: reports.slice(0, 100).map((r) => ({ ...r, targetName: byId[r.targetId] ? handleOf(byId[r.targetId]) : '(탈퇴/미신청)', targetEmail: byId[r.targetId]?.email || '' })),
      };
    },
    // 사진 검수 + 제재용 신청자 목록
    'GET /api/admin/users': async (ctx) => {
      needAdmin(ctx);
      const users = await applicants();
      const reports = await store.listReports();
      const rc = reports.reduce((acc, r) => ((acc[r.targetId] = (acc[r.targetId] || 0) + 1), acc), {});
      return users.map((u) => ({ id: u.id, email: u.email, dept: u.dept, gender: u.gender, student_no: u.student_no, birth: u.birth, instagram: u.instagram, kakao: u.kakao || '', handle: handleOf(u), blocked: !!u.blocked, reports: rc[u.id] || 0 }))
        .sort((a, b) => b.reports - a.reports);
    },
    // 보안: 의심 IP 목록과 최근 이벤트
    'GET /api/admin/security': async (ctx) => {
      needAdmin(ctx);
      const s = await store.getSettings();
      const events = await store.listEvents();
      const since = Date.now() - 24 * 36e5;
      const byIp = {};
      for (const e of events) {
        if (!e.ip || Date.parse(e.t) < since) continue;
        const x = (byIp[e.ip] ||= { ip: e.ip, count: 0, types: {}, emails: new Set(), last: e.t });
        x.count++; x.types[e.type] = (x.types[e.type] || 0) + 1; if (e.email) x.emails.add(e.email);
      }
      const blocked = s.blockedIps || [];
      return {
        myIp: ctx.ip || '',
        blockedIps: blocked,
        topIps: Object.values(byIp).map((x) => ({ ...x, emails: [...x.emails].slice(0, 5), blocked: blocked.some((b) => b.ip === x.ip) })).sort((a, b) => b.count - a.count).slice(0, 30),
        events: events.slice(0, 200),
      };
    },
    'POST /api/admin/block-ip': async (ctx) => {
      needAdmin(ctx);
      const ip = String(ctx.body.ip || '').trim();
      if (!/^[0-9a-fA-F:.]{3,45}$/.test(ip)) bad('IP 주소 형식이 이상해요');
      const s = await store.getSettings();
      const list = (s.blockedIps || []).filter((b) => b.ip !== ip);
      if (ctx.body.block) {
        if (ip === ctx.ip) bad('지금 관리자님이 쓰는 IP라서 막을 수 없어요');
        if (list.length >= 500) bad('차단 목록이 너무 길어요');
        list.push({ ip, note: String(ctx.body.note || '').slice(0, 100), at: new Date().toISOString() });
      }
      s.blockedIps = list;
      await store.putSettings(s);
      blockCache.at = 0;
      return { ok: true, blockedIps: list };
    },
    'POST /api/admin/ban': async (ctx) => {
      needAdmin(ctx);
      const u = await store.getUser(String(ctx.body.id || ''));
      if (!u) bad('없는 사용자예요', 404);
      await store.putUser({ ...u, blocked: !!ctx.body.banned });
      return { ok: true };
    },
    'POST /api/admin/phase': async (ctx) => {
      needAdmin(ctx);
      const s = await store.getSettings();
      const { phase, announceAt, closeAt } = ctx.body;
      if (phase) {
        if (!['open', 'closed', 'announced'].includes(phase)) bad('phase 값이 이상해요');
        if (s.phase === 'announced') bad('이미 발표했어요. 되돌릴 수 없어요');
        if (phase === 'announced' && !s.runId) bad('먼저 매칭을 확정하세요');
        s.phase = phase;
        if (phase === 'announced') s.announcedAt = new Date().toISOString();
      }
      for (const [k, v] of Object.entries({ announceAt, closeAt })) if (v) { if (isNaN(Date.parse(v))) bad('날짜 형식이 이상해요'); s[k] = v; }
      await store.putSettings(s);
      if (phase === 'announced') await enqueue({ type: 'announce-mail' });
      return { ok: true };
    },
    // 리마인드 메일 지금 보내기 (원래는 마감 하루 전 저녁에 자동)
    'POST /api/admin/remind': async (ctx) => {
      needAdmin(ctx);
      const s = await store.getSettings();
      if (s.phase !== 'announced') bad('발표 후에만 보낼 수 있어요');
      if (s.reminderSent) bad('리마인드 메일은 이미 보냈어요');
      await enqueue({ type: 'reminders', force: true });
      return { ok: true };
    },
    'POST /api/admin/match': async (ctx) => {
      needAdmin(ctx);
      const s = await store.getSettings();
      if (s.phase === 'open') bad('먼저 신청을 마감하세요');
      if (s.phase === 'announced') bad('이미 발표했어요');
      const users = await applicants();
      const pool = users.map((u) => ({ ...u, exKey: exKey(u.email) }));
      const pairs = runMatching(pool);
      // 시연 모드: 직접 신청한 사람이 짝을 못 받으면, 조건이 맞는 가짜 신청자의 짝을 넘겨받게 함
      if (cfg.demo) {
        const matchedIds = new Set(pairs.flatMap((p) => [p.a.id, p.b.id]));
        for (const me of pool.filter((u) => !isDemoUser(u) && !matchedIds.has(u.id))) {
          const i = pairs.findIndex((p) => [p.a, p.b].some((x) => isDemoUser(x) && canPair(me, x)));
          if (i < 0) continue;
          const p = pairs[i], other = isDemoUser(p.a) && canPair(me, p.a) ? p.a : p.b;
          pairs[i] = { a: me, b: other, score: Math.floor(require('./compat').compat(me, other).total) };
          matchedIds.add(me.id);
        }
      }
      if (ctx.body.commit) {
        const runId = Date.now().toString(36);
        const matches = pairs.map((p, i) => ({ mid: `${runId}-${i}`, runId, aId: p.a.id, bId: p.b.id, score: p.score }));
        await store.putMatches(matches);
        // 사용자마다 이번 매칭 결과를 기록 (발표 전 재실행하면 runId가 바뀌어 이전 결과는 무시됨)
        const midOf = {};
        for (const m of matches) { midOf[m.aId] = m.mid; midOf[m.bId] = m.mid; }
        for (const u of users) await store.putUser({ ...u, match: midOf[u.id] ? { runId, mid: midOf[u.id] } : null });
        s.runId = runId;
        await store.putSettings(s);
      }
      return {
        committed: !!ctx.body.commit, applicants: users.length, matched: pairs.length * 2, unmatched: users.length - pairs.length * 2,
        pairs: pairs.map((p) => ({ a: `${handleOf(p.a)} (${p.a.dept || '학과 미선택'})`, b: `${handleOf(p.b)} (${p.b.dept || '학과 미선택'})`, score: p.score })),
      };
    },
  };

  // 여러 명에게 같은 내용: 숨은참조(BCC) 50명씩 묶어서 발송 (지메일 발송 횟수 절약)
  async function bulk(users, subject, text) {
    const addrs = [...new Set(users.flatMap((u) => [u.email, u.notify_email]).filter(Boolean))];
    for (let i = 0; i < addrs.length; i += 50) await mail(null, subject, text, { bcc: addrs.slice(i, i + 50) }).catch((e) => console.error('bulk mail fail', e.message));
    return addrs.length;
  }

  // 응답 후에 이어서 처리하는 작업 (Vercel waitUntil / 크론)
  async function runJob(job) {
    if (job.type === 'announce-mail') {
      const users = await applicants();
      const n = await bulk(users, '[산타가 이어줄게] 매칭 결과가 나왔어요 🎁', `${cfg.siteUrl} 에 들어가서 결과를 확인해 보세요!\n답변 기한은 발표 후 ${ANSWER_HOURS}시간이에요.`);
      console.log('announce mails sent:', n);
      return { sent: n };
    }
    // 답변 마감 24시간 전쯤 아직 답 안 한 사람에게 한 번 더 (크론이 하루 한 번 호출, 한 번만 발송)
    if (job.type === 'reminders') {
      const s = await store.getSettings();
      const deadline = answerDeadline(s);
      if (s.phase !== 'announced' || !deadline || s.reminderSent) return { sent: 0 };
      const left = Date.parse(deadline) - Date.now();
      if (!job.force && (left > 25 * 36e5 || left <= 0)) return { sent: 0 };
      s.reminderSent = new Date().toISOString();
      await store.putSettings(s);
      const waitingForMe = [], notYet = [];
      for (const m of await store.listMatches(s.runId)) {
        if (m.aBlock || m.bBlock) continue;
        const [a, b] = [await store.getUser(m.aId), await store.getUser(m.bId)];
        if (!a || !b || a.blocked || b.blocked) continue;
        for (const [me, mine, theirs] of [[a, m.aAnswer, m.bAnswer], [b, m.bAnswer, m.aAnswer]]) {
          if (mine || theirs === 'no') continue;
          (theirs === 'yes' ? waitingForMe : notYet).push(me);
        }
      }
      const tail = `\n${cfg.siteUrl} 에서 확인하고 답해 주세요. 기한이 지나면 매칭이 끝나요.`;
      await bulk(waitingForMe, '[산타가 이어줄게] 상대가 기다리고 있어요! 마감 24시간 전 ⏰', '상대는 이미 "만나볼래요"를 눌렀어요! 💌' + tail);
      await bulk(notYet, '[산타가 이어줄게] 답변 마감까지 24시간 남았어요 ⏰', '아직 매칭 결과에 답하지 않았어요.' + tail);
      const sent = waitingForMe.length + notYet.length;
      console.log('reminder mails sent:', sent);
      return { sent };
    }
  }

  // ---------- 도우미 ----------
  async function logEvent(type, req, extra = {}) {
    const email = req.body && typeof req.body.email === 'string' ? normEmail(req.body.email).slice(0, 100) : undefined;
    await store.putEvent({ t: new Date().toISOString(), type, ip: req.ip || '', path: req.path, ...(email ? { email } : {}), ...extra }).catch((e) => console.error('event log fail', e.message));
  }
  // 차단 IP 목록은 10초 캐시 (요청마다 DB 읽기 줄이기)
  let blockCache = { at: 0, set: new Set() };
  async function blockedIpSet() {
    if (Date.now() - blockCache.at > 10_000) blockCache = { at: Date.now(), set: new Set(((await store.getSettings()).blockedIps || []).map((b) => b.ip)) };
    return blockCache.set;
  }
  // 신청자 목록. 11/3 잠깐 배포된 다른 ID 방식으로 생긴 중복 계정은 빼고, 정식 ID(uidOf) 계정만 사용
  async function applicants() {
    return (await store.listApplicants()).filter((u) => u.id === uid(u.email));
  }
  async function needUser(ctx) {
    if (!ctx.session.uid) bad('로그인이 필요해요', 401);
    const u = await store.getUser(ctx.session.uid);
    if (!u || u.id !== uid(u.email)) bad('로그인이 필요해요', 401); // 잘못된 ID 방식으로 생긴 세션이면 다시 로그인 → 원래 계정으로
    return u;
  }
  function needAdmin(ctx) { if (!ctx.session?.admin) bad('관리자 로그인이 필요해요', 401); }
  async function matchOf(u, s) {
    if (!u.match || u.match.runId !== s.runId) return null;
    const m = await store.getMatch(u.match.mid);
    if (!m) return null;
    const isA = m.aId === u.id;
    const other = await store.getUser(isA ? m.bId : m.aId);
    return { m, other, mine: isA ? m.aAnswer : m.bAnswer, theirs: isA ? m.bAnswer : m.aAnswer };
  }
  function selfView(u) {
    return {
      id: u.id, email: u.email, gender: u.gender, want_gender: u.want_gender, dept: u.dept, allow_same_dept: !!u.allow_same_dept, same_campus: !!u.same_campus, student_no: u.student_no,
      birth: u.birth, mbti: u.mbti, intro: u.intro, instagram: u.instagram || '', kakao: u.kakao || '', notify_email: u.notify_email || '', likes: u.likes || [], xmas: u.xmas || [], excludeCount: u.excludeCount || 0, applied: !!u.applied,
      college: (INFO[u.dept] || {}).college || null,
    };
  }
  function validate(b, u) {
    const str = (v) => (typeof v === 'string' ? v : '');
    if (!['M', 'F'].includes(b.gender)) bad('성별을 골라주세요', 400, 'gender');
    if (!['M', 'F', 'A'].includes(b.want_gender)) bad('원하는 상대 성별을 골라주세요', 400, 'want_gender');
    if (b.dept && !own(INFO, b.dept)) bad('학과를 목록에서 골라주세요', 400, 'dept'); // 학과는 선택 사항
    if (b.same_campus && !b.dept) bad('같은 캠퍼스만 원하면 학과를 골라주세요', 400, 'dept');
    if (!/^\d{2}$/.test(str(b.student_no))) bad('학번은 두 자리로 입력해 주세요 (예: 23)', 400, 'student_no');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str(b.birth)) || isNaN(Date.parse(b.birth))) bad('생년월일을 확인해 주세요', 400, 'birth');
    const year = Number(b.birth.slice(0, 4));
    // 청소년보호법 기준: 만 19세가 되는 해의 1월 1일부터 신청 가능
    if (year > new Date().getFullYear() - 19) bad('19세가 되는 해부터 신청할 수 있어요', 400, 'birth');
    if (year < new Date().getFullYear() - 40) bad('생년월일을 확인해 주세요', 400, 'birth');
    if (!/^[EI][NS][TF][JP]$/i.test(str(b.mbti))) bad('MBTI를 골라주세요', 400, 'mbti');
    const pick = (arr, list, max) => Array.isArray(arr) && arr.length <= max && arr.every((x) => list.includes(x)) && new Set(arr).size === arr.length;
    if (!pick(b.likes, TASTES.LIKES, TASTES.MAX_LIKES) || !b.likes.length) bad(`좋아하는 것을 1~${TASTES.MAX_LIKES}개 골라주세요`, 400, 'likes');
    if (!pick(b.xmas, TASTES.XMAS, TASTES.MAX_XMAS) || !b.xmas.length) bad(`크리스마스에 하고 싶은 것을 1~${TASTES.MAX_XMAS}개 골라주세요`, 400, 'xmas');
    if (b.notify_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail(b.notify_email))) bad('알림 받을 메일 주소를 확인해 주세요', 400, 'notify_email');
    // 연락처: 인스타·카톡 ID 중 하나 이상 (적은 칸은 형식이 맞아야 함)
    if (str(b.instagram).trim() && !normInsta(b.instagram)) bad('인스타 아이디를 확인해 주세요 (영문, 숫자, 마침표, 밑줄)', 400, 'instagram');
    if (str(b.kakao).trim() && !normKakao(b.kakao)) bad('카톡 ID를 확인해 주세요 (영문, 숫자, . _ - 4~20자)', 400, 'kakao');
    if (!normInsta(b.instagram) && !normKakao(b.kakao)) bad('인스타 아이디나 카톡 ID 중 하나는 적어주세요', 400, 'instagram');
    if (b.agree_collect !== true) bad('개인정보 수집·이용에 동의해 주세요', 400, 'agree_collect');
    if (b.agree_share !== true) bad('매칭 상대에게 정보 제공하는 데 동의해 주세요', 400, 'agree_share');
  }

  // ---------- 라우터 ----------
  const table = Object.entries(routes).map(([key, fn]) => {
    const [method, pattern] = key.split(' ');
    const names = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, n) => (names.push(n), '([^/]+)')) + '$');
    return { method, re, names, fn };
  });

  // req: { method, path, cookies: {name: value}, body: object, ip }
  async function handle(req) {
    const cookieOut = (v, name = 'sid', days = SESSION_DAYS) => `${name}=${v}; Path=/; HttpOnly; SameSite=Lax${cfg.secureCookie ? '; Secure' : ''}; Max-Age=${v ? days * 86400 : 0}`;
    try {
      // 관리자가 차단한 IP는 관리자 API 말고는 전부 거절
      if (req.ip && !req.path.startsWith('/api/admin/') && (await blockedIpSet()).has(req.ip)) {
        await store.hit('blocked-hit:' + req.ip, 86400).catch(() => {});
        return { status: 403, json: { error: '접근이 제한됐어요. 문의: andyhyunbin@gmail.com' } };
      }
      // 다른 사이트에서 보낸 요청 차단 (CSRF): POST인데 Origin이 우리 주소와 다르면 거절
      if (req.method !== 'GET' && req.origin && req.host) {
        let oh = ''; try { oh = new URL(req.origin).host; } catch {}
        if (oh !== req.host) { logEvent('csrf', req, { origin: String(req.origin).slice(0, 100) }); return { status: 403, json: { error: '허용되지 않은 요청이에요' } }; }
      }
      for (const r of table) {
        if (r.method !== req.method) continue;
        const mm = r.re.exec(req.path);
        if (!mm) continue;
        const params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(mm[i + 1])]));
        // 사용자 세션(sid)과 관리자 세션(adm)은 쿠키를 따로 씀
        const userSess = session.verify(req.cookies?.sid, cfg.secret);
        const adminSess = session.verify(req.cookies?.adm, cfg.secret);
        const ctx = { ...req, params, body: req.body || {}, session: { uid: userSess?.uid, admin: !!adminSess?.admin } };
        const out = await r.fn(ctx);
        if (out && out.__redirect) return { status: 302, headers: { Location: out.__redirect, 'Cache-Control': 'no-store' } };
        const cookies = [];
        if (out && !Array.isArray(out) && '__cookie' in out) { cookies.push(cookieOut(out.__cookie)); delete out.__cookie; }
        if (out && !Array.isArray(out) && '__adminCookie' in out) { cookies.push(cookieOut(out.__adminCookie, 'adm', 0.5)); delete out.__adminCookie; }
        return { status: 200, json: out, cookies };
      }
      return { status: 404, json: { error: '없는 주소예요' } };
    } catch (e) {
      if (e instanceof HttpError) {
        // 공격 흔적이 될 만한 실패만 기록: 요청 제한 초과, 관리자 로그인 실패, 인증 코드 틀림
        const type = e.status === 429 ? 'rate-limit' : req.path === '/api/admin/login' && e.status === 401 ? 'admin-login-fail' : req.path === '/api/auth/verify' && e.status === 400 ? 'code-fail' : null;
        if (type) await logEvent(type, req, { msg: e.message });
        return { status: e.status, json: { error: e.message, field: e.field } };
      }
      console.error(e);
      return { status: 500, json: { error: '서버 오류가 났어요' } };
    }
  }
  handle.runJob = runJob;
  return handle;
}

module.exports = { createApp, uidOf };
