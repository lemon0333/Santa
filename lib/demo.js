// 시연 모드 (DEMO_MODE=1): 시즌이 끝난 뒤 심사자·방문자가 전체 흐름을 직접 눌러 볼 수 있게 함
// - 메일을 보내지 않고 인증 코드를 화면에 바로 채워 줌 (실제 학교 메일이 필요 없음)
// - 가짜 신청자 30명을 미리 넣어 둠 (메일이 demo로 시작)
// - 가짜 신청자는 매칭 결과에 자동으로 '수락'해서, 서로 수락 → 연락처 공개까지 볼 수 있음
// - 누구나 '처음부터 다시'로 초기 상태로 되돌릴 수 있음
const DEPTS = require('./departments');
const T = require('./tastes');

const DEMO_PREFIX = 'demo';
const isDemoUser = (u) => !!u && typeof u.email === 'string' && u.email.startsWith(DEMO_PREFIX + '-');

async function seedDemo(store, uidOf, emailDomain, n = 30) {
  const names = Object.keys(DEPTS.INFO || {});
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  for (let i = 0; i < n; i++) {
    const email = `${DEMO_PREFIX}-${i}@${emailDomain}`, g = i % 2 ? 'F' : 'M';
    const y = 1999 + Math.floor(Math.random() * 6);
    await store.putUser({
      id: uidOf(email), email, gender: g, want_gender: g === 'M' ? 'F' : 'M',
      dept: names.length && Math.random() < 0.7 ? pick(names) : '', allow_same_dept: true, same_campus: false,
      student_no: String(y - 1981).padStart(2, '0'), birth: `${y}-0${1 + Math.floor(Math.random() * 9)}-1${Math.floor(Math.random() * 9)}`,
      mbti: pick(['E', 'I']) + pick(['N', 'S']) + pick(['T', 'F']) + pick(['J', 'P']), intro: '시연용 가짜 신청자예요',
      instagram: `santa_demo_${i}`, kakao: '', likes: [...T.LIKES].sort(() => Math.random() - 0.5).slice(0, 3),
      xmas: [...T.XMAS].sort(() => Math.random() - 0.5).slice(0, 2), applied: true, exclude: [], createdAt: new Date().toISOString(),
    });
  }
}

// 시연 상태를 처음으로: 저장소 비우기 → 신청 기간(앞으로 3일)으로 설정 → 가짜 신청자 30명
async function resetDemo(store, uidOf, emailDomain) {
  await store.wipe();
  const now = Date.now();
  await store.putSettings({
    phase: 'open', closeAt: new Date(now + 3 * 864e5).toISOString(), announceAt: new Date(now + 4 * 864e5).toISOString(),
    runId: null, announcedAt: null, demoSeededAt: new Date(now).toISOString(),
  });
  await seedDemo(store, uidOf, emailDomain);
}

module.exports = { resetDemo, seedDemo, isDemoUser };
