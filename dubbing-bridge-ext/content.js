(() => {
  let audioCtx = null, mediaSource = null, masterGain = null, normalGain = null, vocalGain = null;
  let vocalCancelOn = false;
  let hookedVideo = null;
  let lastExtractedVideoId = null;

  // Direct pure-video export state
  let exportRecorder = null, exportChunks = [], exportRaf = null;
  let exportAudioCtx = null, exportTakeSource = null, exportSubText = '';

  function getVideoEl() {
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function getVideoIdFromUrl() {
    try {
      const u = new URL(location.href);
      if (u.searchParams.has('v')) return u.searchParams.get('v');
      const m = u.pathname.match(/\/(shorts|live)\/([a-zA-Z0-9_-]{11})/);
      return m ? m[2] : null;
    } catch { return null; }
  }

  function notifySidePanel(payload) {
    chrome.runtime.sendMessage({ source: 'YT_CONTENT', ...payload }).catch(() => {});
  }

  function hookVideoEvents() {
    const v = getVideoEl();
    if (!v || v === hookedVideo) return;
    hookedVideo = v;
    const emitState = () => {
      notifySidePanel({
        type: 'YT_STATE',
        videoId: getVideoIdFromUrl(),
        currentTime: v.currentTime || 0,
        duration: v.duration || 0,
        paused: v.paused,
        muted: v.muted,
        volume: Math.round((v.volume ?? 1) * 100),
        playbackRate: v.playbackRate || 1
      });
    };
    ['timeupdate', 'play', 'pause', 'ratechange', 'volumechange', 'loadedmetadata'].forEach((ev) => {
      v.addEventListener(ev, emitState);
    });
    emitState();
  }

  function ensureVocalGraph(v) {
    if (mediaSource) return true;
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      mediaSource = audioCtx.createMediaElementSource(v);
      masterGain = audioCtx.createGain();
      normalGain = audioCtx.createGain();
      vocalGain = audioCtx.createGain();

      const splitter = audioCtx.createChannelSplitter(2);
      const merger = audioCtx.createChannelMerger(2);
      const invR = audioCtx.createGain();
      invR.gain.value = -1;

      mediaSource.connect(normalGain).connect(masterGain);
      mediaSource.connect(splitter);
      splitter.connect(merger, 0, 0);
      splitter.connect(invR, 1);
      invR.connect(merger, 0, 0);
      splitter.connect(merger, 0, 1);
      invR.connect(merger, 0, 1);
      merger.connect(vocalGain).connect(masterGain);
      masterGain.connect(audioCtx.destination);
      updateVocalRouting();
      return true;
    } catch (e) {
      return false;
    }
  }

  function updateVocalRouting() {
    if (!normalGain || !vocalGain) return;
    normalGain.gain.value = vocalCancelOn ? 0 : 1;
    vocalGain.gain.value = vocalCancelOn ? 1 : 0;
  }

  function parsePlayerResponseFromScripts() {
    for (const sc of document.scripts) {
      const txt = sc.textContent || '';
      if (!txt.includes('ytInitialPlayerResponse')) continue;
      const m = txt.match(/var\s+ytInitialPlayerResponse\s*=\s*(\{.+?\});/s);
      if (m) {
        try { return JSON.parse(m[1]); } catch {}
      }
    }
    return null;
  }

  async function extractYouTubeInfo(force = false) {
    const vid = getVideoIdFromUrl();
    if (!vid) return;
    if (!force && vid === lastExtractedVideoId) return;
    lastExtractedVideoId = vid;

    let pr = parsePlayerResponseFromScripts();
    if (!pr || pr?.videoDetails?.videoId !== vid) {
      try {
        const html = await (await fetch(location.href)).text();
        const m = html.match(/var\s+ytInitialPlayerResponse\s*=\s*(\{.+?\});/s);
        if (m) pr = JSON.parse(m[1]);
      } catch {}
    }

    const details = pr?.videoDetails || {};
    const title = details.title || document.title.replace(' - YouTube', '');
    const author = details.author || '';
    const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    const hasCCLink = !!document.querySelector('a[href*="creativecommons.org/licenses"]');
    const licenseStatus = hasCCLink ? 'cc' : 'standard';

    let subtitles = [];
    let selectedTrackName = '';
    if (tracks.length) {
      const chosen = tracks.find((t) => t.languageCode === 'ko') || tracks[0];
      selectedTrackName = chosen.name?.simpleText || chosen.languageCode || '';
      try {
        const res = await fetch(chosen.baseUrl + '&fmt=json3');
        const json = await res.json();
        subtitles = (json.events || [])
          .filter((ev) => Array.isArray(ev.segs))
          .map((ev) => ({
            time: (ev.tStartMs || 0) / 1000,
            text: ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim()
          }))
          .filter((x) => x.text && x.text !== '\n');
      } catch {}
    }

    notifySidePanel({
      type: 'YT_META',
      videoId: vid,
      title,
      author,
      licenseStatus,
      tracks: tracks.map((t) => ({ lang: t.languageCode, name: t.name?.simpleText || t.languageCode, baseUrl: t.baseUrl })),
      selectedTrackName,
      subtitles
    });
  }

  async function startPureVideoExport(cfg) {
    const v = getVideoEl();
    if (!v) return notifySidePanel({ type: 'BRIDGE_EXPORT_ERROR', error: '유튜브 영상 요소를 찾을 수 없습니다.' });

    try {
      exportSubText = cfg.initialSub || '';
      const vw = v.videoWidth || 1280;
      const vh = v.videoHeight || 720;
      const isVertical = vh > vw;

      const canvas = document.createElement('canvas');
      canvas.width = isVertical ? 720 : 1280;
      canvas.height = isVertical ? 1280 : 720;
      const ctx2d = canvas.getContext('2d');

      // Test canvas access (fails only on DRM-protected paid movies)
      try {
        ctx2d.drawImage(v, 0, 0, 10, 10);
        canvas.toDataURL();
      } catch (secErr) {
        throw new Error('DRM 보호 영상이라 직접 추출할 수 없습니다.');
      }

      exportAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const mixDest = exportAudioCtx.createMediaStreamDestination();

      let takeBuffer = null;
      if (cfg.takeDataUrl) {
        const arr = await (await fetch(cfg.takeDataUrl)).arrayBuffer();
        takeBuffer = await exportAudioCtx.decodeAudioData(arr);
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
      exportRecorder.ondataavailable = (ev) => { if (ev.data.size > 0) exportChunks.push(ev.data); };
      exportRecorder.onstop = () => {
        const blob = new Blob(exportChunks, { type: mime });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `dubbed-pure-${Date.now()}.webm`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        cleanupPureExport(v);
        notifySidePanel({ type: 'BRIDGE_EXPORT_DONE' });
      };

      v.muted = true;
      v.currentTime = Math.max(0, Number(cfg.startTime) || 0);
      await v.play().catch(() => {});
      await new Promise((r) => setTimeout(r, 300));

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

        if (v.readyState >= 2 && v.videoWidth > 0) {
          const scale = Math.min(canvas.width / v.videoWidth, canvas.height / v.videoHeight);
          const dw = v.videoWidth * scale;
          const dh = v.videoHeight * scale;
          ctx2d.drawImage(v, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
        }

        if (cfg.burnSub && exportSubText) {
          ctx2d.font = 'bold 34px sans-serif';
          const tw = Math.min(canvas.width - 80, ctx2d.measureText(exportSubText).width + 44);
          ctx2d.fillStyle = 'rgba(0,0,0,0.75)';
          ctx2d.fillRect((canvas.width - tw) / 2, canvas.height - 96, tw, 54);
          ctx2d.fillStyle = '#fff';
          ctx2d.textAlign = 'center';
          ctx2d.textBaseline = 'middle';
          ctx2d.fillText(exportSubText, canvas.width / 2, canvas.height - 69, canvas.width - 100);
        }
        exportRaf = requestAnimationFrame(draw);
      };

      exportRecorder.start(250);
      draw();
      notifySidePanel({ type: 'BRIDGE_EXPORT_STARTED' });
    } catch (err) {
      cleanupPureExport(v);
      notifySidePanel({ type: 'BRIDGE_EXPORT_ERROR', error: err.message });
    }
  }

  function cleanupPureExport(v) {
    cancelAnimationFrame(exportRaf);
    if (v) v.pause();
    if (exportTakeSource) { try { exportTakeSource.stop(); } catch {} exportTakeSource = null; }
    if (exportAudioCtx) { exportAudioCtx.close(); exportAudioCtx = null; }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const v = getVideoEl();
    if (msg?.type === 'BRIDGE_PING') {
      hookVideoEvents();
      extractYouTubeInfo(true);
      sendResponse({ ok: true, videoId: getVideoIdFromUrl() });
      return true;
    }

    if (msg?.type === 'CONTENT_EXPORT_SUB_TEXT') {
      exportSubText = msg.text || '';
      return;
    }
    if (msg?.type === 'CONTENT_EXPORT_START') {
      startPureVideoExport(msg);
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === 'CONTENT_EXPORT_STOP') {
      if (exportRecorder && exportRecorder.state !== 'inactive') exportRecorder.stop();
      sendResponse({ ok: true });
      return true;
    }

    if (!v) return sendResponse({ error: '유튜브 영상 요소를 찾을 수 없습니다.' });

    if (msg.type === 'YT_CMD') {
      switch (msg.cmd) {
        case 'PLAY':
          if (audioCtx?.state === 'suspended') audioCtx.resume();
          v.play().catch(() => {});
          break;
        case 'PAUSE': v.pause(); break;
        case 'SEEK': v.currentTime = Math.max(0, Number(msg.time) || 0); break;
        case 'SET_RATE': v.playbackRate = Number(msg.rate) || 1; break;
        case 'SET_MUTE': v.muted = !!msg.muted; break;
        case 'SET_VOLUME':
          v.muted = (msg.volume === 0);
          v.volume = Math.max(0, Math.min(1, (Number(msg.volume) || 0) / 100));
          break;
        case 'SET_VOCAL_CANCEL':
          vocalCancelOn = !!msg.enabled;
          const ok = ensureVocalGraph(v);
          if (ok && audioCtx?.state === 'suspended') audioCtx.resume();
          updateVocalRouting();
          sendResponse({ ok });
          return true;
      }
      sendResponse({ ok: true });
    }

    if (msg.type === 'FETCH_TRACK') {
      fetch(msg.baseUrl + '&fmt=json3')
        .then((r) => r.json())
        .then((json) => {
          const subtitles = (json.events || [])
            .filter((ev) => Array.isArray(ev.segs))
            .map((ev) => ({
              time: (ev.tStartMs || 0) / 1000,
              text: ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim()
            }))
            .filter((x) => x.text);
          sendResponse({ subtitles });
        })
        .catch(() => sendResponse({ subtitles: [] }));
      return true;
    }
  });

  window.addEventListener('yt-navigate-finish', () => {
    setTimeout(() => { hookVideoEvents(); extractYouTubeInfo(true); }, 800);
  });

  setInterval(() => { hookVideoEvents(); }, 1500);
  hookVideoEvents();
  setTimeout(() => extractYouTubeInfo(false), 1000);
})();