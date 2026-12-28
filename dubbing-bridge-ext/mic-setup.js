const statusEl = document.getElementById('ext-status');

document.getElementById('btn-grant-ext').addEventListener('click', async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    statusEl.textContent = '✅ 확장 프로그램 마이크 권한이 허용되었습니다! 이제 이 탭을 닫고 유튜브 사이드 패널에서 [마이크 연결]을 누르세요.';
    statusEl.style.color = '#34d399';
  } catch (err) {
    statusEl.textContent = `❌ 실패 (${err.name}): 주소창 왼쪽 아이콘을 눌러 마이크를 [허용]으로 바꾼 뒤 다시 시도하세요.`;
    statusEl.style.color = '#f87171';
  }
});

document.getElementById('btn-open-webapp').addEventListener('click', () => {
  window.open('https://jawsbar81.github.io/dubbing-studio/', '_blank', 'noopener');
});