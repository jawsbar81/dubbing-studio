const DEFAULT_WEBAPP_URL = 'https://jawsbar81.github.io/dubbing-studio/';
const frame = document.getElementById('app-frame');
const urlInput = document.getElementById('webapp-url');
const ytNavInput = document.getElementById('yt-nav-input');
const settingsBar = document.getElementById('settings-bar');
let currentExportSub = '';

function isYouTubeUrl(u) {
  return /(youtube\.com|youtu\.be)/i.test(u);
}

function normalizeUrl(raw) {
  let u = (raw || '').trim();
  if (!u) return DEFAULT_WEBAPP_URL;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

function loadWebApp(url, forceReload = false) {
  const clean = normalizeUrl(url);
  urlInput.value = clean;
  const sep = clean.includes('?') ? '&' : '?';
  const bust = forceReload ? `&_t=${Date.now()}` : '';
  frame.src = `${clean}${sep}bridge=1${bust}`;
}

chrome.storage.local.get(['webappUrl'], (res) => {
  const saved = res.webappUrl;
  if (!saved || isYouTubeUrl(saved) || !/^https?:\/\//i.test(saved)) {
    chrome.storage.local.set({ webappUrl: DEFAULT_WEBAPP_URL }, () => loadWebApp(DEFAULT_WEBAPP_URL));
  } else {
    loadWebApp(saved);
  }
});

// Open YouTube home, direct video URL, or search query in the main active tab
async function openYouTubeInMainTab() {
  const raw = ytNavInput.value.trim();
  let targetUrl = 'https://www.youtube.com';

  if (raw) {
    if (/^[a-zA-Z0-9_-]{11}$/.test(raw)) {
      targetUrl = `https://www.youtube.com/watch?v=${raw}`;
    } else if (/^https?:\/\//i.test(raw) || isYouTubeUrl(raw)) {
      targetUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    } else {
      targetUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(raw)}`;
    }
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) await chrome.tabs.update(tab.id, { url: targetUrl });
  else await chrome.tabs.create({ url: targetUrl });
}

document.getElementById('btn-go-yt').addEventListener('click', openYouTubeInMainTab);
ytNavInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') openYouTubeInMainTab();
});

document.getElementById('btn-toggle-settings').addEventListener('click', () => {
  settingsBar.classList.toggle('open');
});

document.getElementById('btn-save-url').addEventListener('click', () => {
  const u = normalizeUrl(urlInput.value);
  chrome.storage.local.set({ webappUrl: u }, () => {
    loadWebApp(u, true);
    settingsBar.classList.remove('open');
  });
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