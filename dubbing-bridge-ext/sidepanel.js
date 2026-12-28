const DEFAULT_WEBAPP_URL = 'https://jawsbar81.github.io/dubbing-studio/';
const frame = document.getElementById('app-frame');
const urlInput = document.getElementById('webapp-url');
let currentExportSub = '';

function loadWebApp(url) {
  urlInput.value = url;
  const sep = url.includes('?') ? '&' : '?';
  frame.src = `${url}${sep}bridge=1`;
}

chrome.storage.local.get(['webappUrl'], (res) => {
  loadWebApp(res.webappUrl || DEFAULT_WEBAPP_URL);
});

document.getElementById('btn-save-url').addEventListener('click', () => {
  const u = urlInput.value.trim();
  if (!u) return;
  chrome.storage.local.set({ webappUrl: u }, () => loadWebApp(u));
});

document.getElementById('btn-mic-setup').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('mic-setup.html') });
});

async function sendToActiveYouTubeTab(msg) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url?.includes('youtube.com')) {
    return { error: '현재 탭이 유튜브가 아닙니다.' };
  }
  return chrome.tabs.sendMessage(tab.id, msg).catch((e) => ({ error: e.message }));
}

function postToWebApp(data) {
  frame.contentWindow?.postMessage({ __DUB_BRIDGE__: true, ...data }, '*');
}

async function pingCurrentYouTubeTab() {
  const res = await sendToActiveYouTubeTab({ type: 'BRIDGE_PING' });
  postToWebApp({ type: 'BRIDGE_STATUS', connected: !res?.error, error: res?.error });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.source === 'YT_CONTENT') {
    postToWebApp(msg);
  }
});

chrome.tabs.onActivated.addListener(() => {
  setTimeout(pingCurrentYouTubeTab, 200);
});

window.addEventListener('message', async (e) => {
  const d = e.data;
  if (!d || !d.__DUB_WEBAPP__) return;

  if (d.type === 'WEBAPP_READY') {
    await pingCurrentYouTubeTab();
  } else if (d.type === 'YT_CMD' || d.type === 'FETCH_TRACK') {
    const res = await sendToActiveYouTubeTab(d);
    if (d.type === 'FETCH_TRACK' && res?.subtitles) {
      postToWebApp({ type: 'YT_TRACK_LOADED', subtitles: res.subtitles });
    }
  } else if (d.type === 'BRIDGE_EXPORT_SUB_TEXT') {
    currentExportSub = d.text || '';
    sendToActiveYouTubeTab({ type: 'CONTENT_EXPORT_SUB_TEXT', text: currentExportSub });
  } else if (d.type === 'BRIDGE_EXPORT_START') {
    let takeDataUrl = null;
    if (d.takeArrayBuffer) {
      takeDataUrl = await new Promise((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.readAsDataURL(new Blob([d.takeArrayBuffer], { type: 'audio/webm' }));
      });
    }
    const res = await sendToActiveYouTubeTab({
      type: 'CONTENT_EXPORT_START',
      takeDataUrl,
      startTime: d.startTime,
      offsetMs: d.offsetMs,
      volume: d.volume,
      burnSub: d.burnSub,
      initialSub: currentExportSub
    });
    if (res?.error) {
      postToWebApp({ type: 'BRIDGE_EXPORT_ERROR', error: res.error });
    }
  } else if (d.type === 'BRIDGE_EXPORT_STOP') {
    sendToActiveYouTubeTab({ type: 'CONTENT_EXPORT_STOP' });
  }
});