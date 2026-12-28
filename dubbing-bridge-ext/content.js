(() => {
  let audioCtx = null, mediaSource = null, masterGain = null, normalGain = null, vocalGain = null;
  let vocalCancelOn = false;
  let hookedVideo = null;
  let lastExtractedVideoId = null;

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

  function ensureCleanCaptureStyle() {
    if (document.getElementById('dub-clean-capture-style')) return;
    const style = document.createElement('style');
    style.id = 'dub-clean-capture-style';
    style.textContent = `
      html.dub-clean-capture .ytp-chrome-top,
      html.dub-clean-capture .ytp-chrome-bottom,
      html.dub-clean-capture .ytp-gradient-top,
      html.dub-clean-capture .ytp-gradient-bottom,
      html.dub-clean-capture .ytp-bezel,
      html.dub-clean-capture .ytp-bezel-text-wrapper,
      html.dub-clean-capture .ytp-pause-overlay,
      html.dub-clean-capture .ytp-ce-element,
      html.dub-clean-capture .ytp-watermark,
      html.dub-clean-capture .ytp-cards-button,
      html.dub-clean-capture .ytp-cards-teaser,
      html.dub-clean-capture .ytp-spinner,
      html.dub-clean-capture .iv-branding,
      html.dub-clean-capture.dub-hide-cc .ytp-caption-window-container {
        opacity: 0 !important;
        visibility: hidden !important;
        pointer-events: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function getCleanVideoRect() {
    const v = getVideoEl();
    if (!v) return null;
    const r = v.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      vw: window.innerWidth,
      vh: window.innerHeight
    };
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

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const v = getVideoEl();
    if (msg?.type === 'BRIDGE_PING') {
      hookVideoEvents();
      extractYouTubeInfo(true);
      sendResponse({ ok: true, videoId: getVideoIdFromUrl() });
      return true;
    }

    if (msg?.type === 'SET_CLEAN_CAPTURE') {
      ensureCleanCaptureStyle();
      if (msg.enabled) {
        window.scrollTo({ top: 0, behavior: 'instant' });
        document.documentElement.classList.add('dub-clean-capture');
        document.documentElement.classList.toggle('dub-hide-cc', !!msg.hideCC);
      } else {
        document.documentElement.classList.remove('dub-clean-capture', 'dub-hide-cc');
      }
      sendResponse({ ok: true, rect: getCleanVideoRect() });
      return true;
    }

    if (msg?.type === 'GET_VIDEO_RECT') {
      sendResponse({ rect: getCleanVideoRect() });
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