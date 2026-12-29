(() => {
  let audioCtx = null, mediaSource = null, masterGain = null;
  let normalGain = null, vocalOutGain = null, vocalSpeakerGain = null;
  let vocalCancelOn = false;
  let hookedVideo = null;
  let lastExtractedVideoId = null;

  let isExporting = false;
  let exportRecorder = null, exportChunks = [], exportRaf = null;
  let exportMixDest = null, exportTakeSource = null;
  let mrExportGain = null, takeExportGain = null;
  let exportSubText = '';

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

  // Band-split Mid-Side Vocal Canceler (<150Hz bass kept + >150Hz L-R + formant dip)
  function ensureVocalGraph(v) {
    if (mediaSource) return true;
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      mediaSource = audioCtx.createMediaElementSource(v);
      masterGain = audioCtx.createGain();
      normalGain = audioCtx.createGain();
      vocalOutGain = audioCtx.createGain();
      vocalSpeakerGain = audioCtx.createGain();

      // 1) Normal bypass path
      mediaSource.connect(normalGain).connect(masterGain);

      // 2) Bass preservation path (<150Hz LR4)
      const lp1 = audioCtx.createBiquadFilter();
      lp1.type = 'lowpass'; lp1.frequency.value = 150; lp1.Q.value = 0.7071;
      const lp2 = audioCtx.createBiquadFilter();
      lp2.type = 'lowpass'; lp2.frequency.value = 150; lp2.Q.value = 0.7071;
      const bassGain = audioCtx.createGain();
      bassGain.gain.value = 0.9;
      mediaSource.connect(lp1).connect(lp2).connect(bassGain).connect(vocalOutGain);

      // 3) Mid-Side Vocal Cancellation path (>150Hz L-R + formant dip)
      const splitter = audioCtx.createChannelSplitter(2);
      const merger = audioCtx.createChannelMerger(2);
      const invR = audioCtx.createGain();
      invR.gain.value = -1;

      const hp1 = audioCtx.createBiquadFilter();
      hp1.type = 'highpass'; hp1.frequency.value = 150; hp1.Q.value = 0.7071;
      const hp2 = audioCtx.createBiquadFilter();
      hp2.type = 'highpass'; hp2.frequency.value = 150; hp2.Q.value = 0.7071;

      const vocalDip = audioCtx.createBiquadFilter();
      vocalDip.type = 'peaking'; vocalDip.frequency.value = 2200; vocalDip.Q.value = 0.9; vocalDip.gain.value = -4.5;

      const sideBoost = audioCtx.createGain();
      sideBoost.gain.value = 1.15;

      mediaSource.connect(splitter);
      splitter.connect(merger, 0, 0);
      splitter.connect(invR, 1);
      invR.connect(merger, 0, 0);
      splitter.connect(merger, 0, 1);
      invR.connect(merger, 0, 1);

      merger.connect(hp1).connect(hp2).connect(vocalDip).connect(sideBoost).connect(vocalOutGain);

      // vocalOutGain always carries the clean MR signal (used for both speaker monitoring & export!)
      vocalOutGain.connect(vocalSpeakerGain).connect(masterGain);
      masterGain.connect(audioCtx.destination);
      updateVocalRouting();
      return true;
    } catch (e) {
      return false;
    }
  }

  function updateVocalRouting() {
    if (!normalGain || !vocalSpeakerGain) return;
    normalGain.gain.value = vocalCancelOn ? 0 : 1;
    vocalSpeakerGain.gain.value = vocalCancelOn ? 1 : 0;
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
      isExporting = true;
      exportSubText = cfg.initialSub || '';
      const vw = v.videoWidth || 1280;
      const vh = v.videoHeight || 720;
      const isVertical = vh > vw;

      const canvas = document.createElement('canvas');
      canvas.width = isVertical ? 720 : 1280;
      canvas.height = isVertical ? 1280 : 720;
      const ctx2d = canvas.getContext('2d');

      try {
        ctx2d.drawImage(v, 0, 0, 10, 10);
        canvas.toDataURL();
      } catch (secErr) {
        throw new Error('DRM 보호 영상이라 직접 추출할 수 없습니다.');
      }

      const graphReady = ensureVocalGraph(v);
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') await audioCtx.resume();

      exportMixDest = audioCtx.createMediaStreamDestination();
      const shouldMixMR = (cfg.includeMR !== undefined) ? !!cfg.includeMR : vocalCancelOn;

      if (shouldMixMR && graphReady && vocalOutGain) {
        // Route ONLY the vocal-canceled MR signal into export & speakers (block raw normalGain)
        normalGain.gain.value = 0;
        vocalSpeakerGain.gain.value = 1;
        v.muted = false;
        v.volume = 1;

        mrExportGain = audioCtx.createGain();
        mrExportGain.gain.value = cfg.mrVolume ?? 0.85;
        vocalOutGain.connect(mrExportGain).connect(exportMixDest);
      } else {
        v.muted = true;
      }

      let takeBuffer = null;
      if (cfg.takeDataUrl) {
        const arr = await (await fetch(cfg.takeDataUrl)).arrayBuffer();
        takeBuffer = await audioCtx.decodeAudioData(arr);
      }

      const outStream = new MediaStream([
        ...canvas.captureStream(30).getVideoTracks(),
        ...exportMixDest.stream.getAudioTracks()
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

      v.currentTime = Math.max(0, Number(cfg.startTime) || 0);
      await v.play().catch(() => {});
      await new Promise((r) => setTimeout(r, 300));

      if (takeBuffer) {
        const src = audioCtx.createBufferSource();
        src.buffer = takeBuffer;
        takeExportGain = audioCtx.createGain();
        takeExportGain.gain.value = cfg.volume ?? 1;
        src.connect(takeExportGain).connect(exportMixDest);
        takeExportGain.connect(audioCtx.destination);
        exportTakeSource = src;
        const delaySec = (cfg.offsetMs || 0) / 1000;
        if (delaySec >= 0) src.start(audioCtx.currentTime + delaySec, 0);
        else src.start(audioCtx.currentTime, -delaySec);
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
    isExporting = false;
    cancelAnimationFrame(exportRaf);
    if (v) v.pause();
    if (exportTakeSource) { try { exportTakeSource.stop(); exportTakeSource.disconnect(); } catch {} exportTakeSource = null; }
    if (mrExportGain) { try { mrExportGain.disconnect(); } catch {} mrExportGain = null; }
    if (takeExportGain) { try { takeExportGain.disconnect(); } catch {} takeExportGain = null; }
    exportMixDest = null;
    updateVocalRouting();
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
        case 'SET_MUTE':
          if (!isExporting) v.muted = !!msg.muted;
          break;
        case 'SET_VOLUME':
          if (!isExporting) {
            v.muted = (msg.volume === 0);
            v.volume = Math.max(0, Math.min(1, (Number(msg.volume) || 0) / 100));
          }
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