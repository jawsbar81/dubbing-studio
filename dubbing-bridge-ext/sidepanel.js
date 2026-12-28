const DEFAULT_WEBAPP_URL = 'https://jawsbar81.github.io/dubbing-studio/';
const frame = document.getElementById('app-frame');
const urlInput = document.getElementById('webapp-url');

let exportRecorder = null;
let exportChunks = [];
let exportStream = null;
let exportRaf = null;
let exportAudioCtx = null;
let exportTakeSource = null;
let exportActiveSub = '';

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
    exportActiveSub = d.text || '';
  } else if (d.type === 'BRIDGE_EXPORT_START') {
    startHybridExport(d);
  } else if (d.type === 'BRIDGE_EXPORT_STOP') {
    if (exportRecorder && exportRecorder.state !== 'inactive') {
      exportRecorder.stop();
    }
  }
});

async function startHybridExport(cfg) {
  try {
    // 1. Hide all YouTube UI overlays and get pure <video> bounds
    const cleanRes = await sendToActiveYouTubeTab({
      type: 'SET_CLEAN_CAPTURE',
      enabled: true,
      hideCC: true
    });
    let cropRect = cleanRes?.rect || null;

    // 2. Capture active YouTube tab silently via tabCapture
    const res = await chrome.runtime.sendMessage({ type: 'GET_TAB_CAPTURE_STREAM_ID' });
    let dispStream = null;
    if (res?.streamId) {
      dispStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: res.streamId
          }
        }
      });
    } else {
      dispStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
        preferCurrentTab: true
      });
    }

    exportStream = dispStream;
    const vTrack = dispStream.getVideoTracks()[0];
    if (vTrack) {
      vTrack.onended = () => {
        if (exportRecorder && exportRecorder.state !== 'inactive') {
          exportRecorder.stop();
        }
      };
    }

    const vid = document.createElement('video');
    vid.srcObject = dispStream;
    vid.muted = true;
    await vid.play();

    // Match vertical (Shorts) or horizontal (16:9) aspect ratio
    const isVertical = cropRect && cropRect.height > cropRect.width;
    const canvas = document.createElement('canvas');
    canvas.width = isVertical ? 720 : 1280;
    canvas.height = isVertical ? 1280 : 720;
    const ctx2d = canvas.getContext('2d');

    exportAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const mixDest = exportAudioCtx.createMediaStreamDestination();

    let takeBuffer = null;
    if (cfg.takeArrayBuffer) {
      takeBuffer = await exportAudioCtx.decodeAudioData(cfg.takeArrayBuffer);
    }

    const outStream = new MediaStream([
      ...canvas.captureStream(30).getVideoTracks(),
      ...mixDest.stream.getAudioTracks()
    ]);

    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
      ? 'video/webm;codecs=vp9,opus'
      : 'video/webm';

    exportChunks = [];
    exportRecorder = new MediaRecorder(outStream, { mimeType: mime });
    exportRecorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) exportChunks.push(ev.data);
    };
    exportRecorder.onstop = () => {
      const blob = new Blob(exportChunks, { type: mime });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `dubbed-clean-${Date.now()}.webm`;
      a.click();
      cleanupHybridExport();
      postToWebApp({ type: 'BRIDGE_EXPORT_DONE' });
    };

    // 3. Mute YouTube, seek to take start, and start playback
    await sendToActiveYouTubeTab({ type: 'YT_CMD', cmd: 'SET_MUTE', muted: true });
    await sendToActiveYouTubeTab({ type: 'YT_CMD', cmd: 'SEEK', time: cfg.startTime || 0 });
    await sendToActiveYouTubeTab({ type: 'YT_CMD', cmd: 'PLAY' });
    await new Promise((r) => setTimeout(r, 350));

    // Refresh video rect once playback settles
    const rectRefresh = await sendToActiveYouTubeTab({ type: 'GET_VIDEO_RECT' });
    if (rectRefresh?.rect && rectRefresh.rect.width > 0) {
      cropRect = rectRefresh.rect;
    }

    if (takeBuffer) {
      const src = exportAudioCtx.createBufferSource();
      src.buffer = takeBuffer;
      const g = exportAudioCtx.createGain();
      g.gain.value = cfg.volume ?? 1;
      src.connect(g).connect(mixDest);
      g.connect(exportAudioCtx.destination);
      exportTakeSource = src;
      const delaySec = (cfg.offsetMs || 0) / 1000;
      if (delaySec >= 0) src.start(exportAudioCtx.currentTime + delaySec, 0);
      else src.start(exportAudioCtx.currentTime, -delaySec);
    }

    const draw = () => {
      if (!exportRecorder || exportRecorder.state === 'inactive') return;
      ctx2d.fillStyle = '#000';
      ctx2d.fillRect(0, 0, canvas.width, canvas.height);

      if (vid.readyState >= 2 && vid.videoWidth > 0) {
        if (cropRect && cropRect.width > 0 && cropRect.vw > 0) {
          const sx = vid.videoWidth / cropRect.vw;
          const sy = vid.videoHeight / cropRect.vh;
          const srcX = Math.max(0, cropRect.left * sx);
          const srcY = Math.max(0, cropRect.top * sy);
          const srcW = Math.min(vid.videoWidth - srcX, cropRect.width * sx);
          const srcH = Math.min(vid.videoHeight - srcY, cropRect.height * sy);

          // Fit cleanly preserving aspect ratio
          const scale = Math.min(canvas.width / srcW, canvas.height / srcH);
          const dstW = srcW * scale;
          const dstH = srcH * scale;
          const dstX = (canvas.width - dstW) / 2;
          const dstY = (canvas.height - dstH) / 2;

          if (srcW > 0 && srcH > 0) {
            ctx2d.drawImage(vid, srcX, srcY, srcW, srcH, dstX, dstY, dstW, dstH);
          }
        } else {
          ctx2d.drawImage(vid, 0, 0, canvas.width, canvas.height);
        }
      }

      if (cfg.burnSub && exportActiveSub) {
        ctx2d.font = 'bold 34px sans-serif';
        const tw = Math.min(canvas.width - 80, ctx2d.measureText(exportActiveSub).width + 44);
        ctx2d.fillStyle = 'rgba(0,0,0,0.75)';
        ctx2d.fillRect((canvas.width - tw) / 2, canvas.height - 96, tw, 54);
        ctx2d.fillStyle = '#fff';
        ctx2d.textAlign = 'center';
        ctx2d.textBaseline = 'middle';
        ctx2d.fillText(exportActiveSub, canvas.width / 2, canvas.height - 69, canvas.width - 100);
      }
      exportRaf = requestAnimationFrame(draw);
    };

    exportRecorder.start(250);
    draw();
    postToWebApp({ type: 'BRIDGE_EXPORT_STARTED' });
  } catch (err) {
    cleanupHybridExport();
    postToWebApp({ type: 'BRIDGE_EXPORT_ERROR', error: err.message });
  }
}

function cleanupHybridExport() {
  cancelAnimationFrame(exportRaf);
  sendToActiveYouTubeTab({ type: 'YT_CMD', cmd: 'PAUSE' });
  sendToActiveYouTubeTab({ type: 'SET_CLEAN_CAPTURE', enabled: false });
  if (exportTakeSource) {
    try { exportTakeSource.stop(); } catch {}
    exportTakeSource = null;
  }
  if (exportStream) {
    exportStream.getTracks().forEach((t) => t.stop());
    exportStream = null;
  }
  if (exportAudioCtx) {
    exportAudioCtx.close();
    exportAudioCtx = null;
  }
}