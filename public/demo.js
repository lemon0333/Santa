// 시연 모드 안내 띠 (서버가 DEMO_MODE=1일 때만 보임)
(async () => {
  let cfg;
  try { cfg = await (await fetch('/api/config', { credentials: 'same-origin' })).json(); } catch { return; }
  if (!cfg || !cfg.demo) return;
  const bar = document.createElement('div');
  bar.setAttribute('role', 'note');
  bar.style.cssText = 'position:sticky;top:0;z-index:50;background:#e8b64c;color:#2b1d14;font:500 14px/1.5 "Noto Sans KR",sans-serif;padding:10px 14px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.25)';
  const admin = location.pathname.startsWith('/admin');
  bar.innerHTML = (admin
    ? `<b>시연판 관리자</b> · 비밀번호 <code>${cfg.demo.adminPassword}</code> · ① 신청 마감 → ② 미리보기 → 매칭 확정 → ③ 결과 발표 순서로 눌러 보세요.`
    : `<b>🎄 시연판이에요.</b> 2026년 11월 실제 시즌은 끝났고, 지금은 누구나 흐름을 직접 눌러 볼 수 있어요. 메일은 보내지 않고 인증 코드가 자동으로 채워져요. <b>아무 @${cfg.emailDomain} 주소</b>(예: guest@${cfg.emailDomain})로 시작해 신청한 뒤, <a href="/admin.html">관리자 화면</a>에서 매칭·발표를 해 보세요. 가짜 신청자 30명이 들어 있어요.`)
    + ' <button type="button" id="demo-reset" style="margin-left:6px;border:0;border-radius:999px;padding:3px 12px;background:#2b1d14;color:#fff;cursor:pointer;font:inherit">처음부터 다시</button>';
  document.body.prepend(bar);
  document.getElementById('demo-reset').onclick = async () => {
    const r = await fetch('/api/demo/reset', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!r.ok) { alert((await r.json().catch(() => ({}))).error || '초기화하지 못했어요'); return; }
    location.href = admin ? '/admin.html' : '/';
  };
})();
