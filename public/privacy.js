// 개인정보처리방침의 삭제일·답변 마감을 현재 시즌 설정에서 채움
(async () => {
  try {
    const c = await (await fetch('/api/config', { credentials: 'same-origin' })).json();
    document.querySelectorAll('.retention').forEach((el) => (el.textContent = c.retentionDate));
    document.querySelectorAll('.answer-close').forEach((el) => (el.textContent = c.answerCloseText));
  } catch {}
})();
