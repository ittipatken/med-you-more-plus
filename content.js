(() => {
  const isTop = window === window.top;
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  const origCreateObjectURL = URL.createObjectURL;

  const getFullscreenEl = () =>
    document.fullscreenElement || document.webkitFullscreenElement || null;

  const isTyping = (e) => {
    const el = e.target;
    const tag = el?.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(el?.isContentEditable);
  };

  const AUTO_START_SEC = 15;
  const MAX_START_SEEK_ATTEMPTS = 12;
  const SENS_STEPS = [3, 5, 8, 12, 16, 25];
  const SPEED_STEPS = [1, 2, 3, 4, 6, 8, 16];

  const getSensThresholds = (pct) => {
    const p = SENS_STEPS.includes(pct) ? pct : 12;
    const changeRatio = p / 100;
    return {
      pct: p,
      label: `${p}%`,
      changeRatio,
      settleRatio: Math.max(0.01, Math.min(0.05, changeRatio * 0.32))
    };
  };

  // =========================================================================
  // VIMEO IFRAME: Tab Guard + Speed Override + Capture + Auto Detector + HUD
  // =========================================================================
  if (!isTop) {
    if (!location.hostname.includes('vimeo.com')) return;
    let capturing = false;
    let hiddenAt = 0;
    let fsHud = null;
    let fsFrames = [];
    let fsCollapsed = false;
    let toastTimer = null;

    // Speed override state
    let playbackSpeed = 1;
    let effectiveSpeed = 1;
    let bufSpeedEnabled = true;
    let bufMonitorTimer = null;
    let healthyBufferTicks = 0;
    let applyingSpeed = false;
    let savedMuteState = null;

    // Auto-capture state
    let autoEnabled = false;
    let autoSens = 12;
    let autoTimer = null;
    let lastCapturedLuma = null;
    let prevSampleLuma = null;
    let pendingSince = 0;
    let lastAutoCapAt = 0;
    let autoHoldUntil = 0;
    let lastVideoSrc = '';
    let lastVideoEl = null;
    let needStartReset = false;
    let waitingForStartSeek = false;
    let startSeekToken = 0;
    let startSeekTimer = null;
    let startSeekAttempts = 0;

    const SAMPLE_W = 80;
    const SAMPLE_H = 45;
    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = SAMPLE_W;
    sampleCanvas.height = SAMPLE_H;
    const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

    // Guard against Chromium C++ media engine auto-pausing muted videos on tab hide
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) hiddenAt = performance.now();
    }, true);

    document.addEventListener('pause', (e) => {
      const v = e.target;
      if (v?.tagName === 'VIDEO' && !v.ended && document.hidden && performance.now() - hiddenAt < 600) {
        v.play().catch(() => {});
      }
    }, true);

    const getActiveVideo = () => {
      const root = getFullscreenEl() || document;
      const videos = Array.from(root.querySelectorAll?.('video') || []);
      if (root.tagName === 'VIDEO') videos.unshift(root);
      return (
        videos.find((v) => v.videoWidth > 0) ||
        Array.from(document.querySelectorAll('video')).find((v) => v.videoWidth > 0) ||
        document.querySelector('video')
      );
    };

    const initVideo = getActiveVideo();
    if (initVideo) {
      lastVideoEl = initVideo;
      lastVideoSrc = initVideo.currentSrc || initVideo.src || '';
    }

    const getBufferedAheadSec = (v) => {
      if (!v || !v.buffered || !v.buffered.length) return 0;
      const t = v.currentTime || 0;
      for (let i = 0; i < v.buffered.length; i++) {
        const start = v.buffered.start(i);
        const end = v.buffered.end(i);
        if (t >= start - 0.25 && t <= end + 0.25) {
          return Math.max(0, end - t);
        }
      }
      for (let i = 0; i < v.buffered.length; i++) {
        const start = v.buffered.start(i);
        if (start > t) {
          return Math.max(0, v.buffered.end(i) - start);
        }
      }
      return 0;
    };

    const computeBufferCappedSpeed = (v, targetSpeed) => {
      if (!bufSpeedEnabled || targetSpeed <= 1 || !v) return targetSpeed;
      if (v.readyState < 3) return 1;

      const ahead = getBufferedAheadSec(v);
      const lowThreshold = Math.min(6, Math.max(2, targetSpeed * 0.75));
      const recoverThreshold = Math.min(14, Math.max(5, targetSpeed * 1.8));

      if (ahead < lowThreshold) {
        healthyBufferTicks = 0;
        return 1;
      }

      if (effectiveSpeed < targetSpeed) {
        if (ahead >= recoverThreshold) {
          healthyBufferTicks++;
          if (healthyBufferTicks >= 2) {
            healthyBufferTicks = 0;
            const nextIdx = Math.min(
              SPEED_STEPS.indexOf(targetSpeed),
              Math.max(0, SPEED_STEPS.indexOf(effectiveSpeed)) + 1
            );
            return SPEED_STEPS[nextIdx] ?? targetSpeed;
          }
        } else {
          healthyBufferTicks = 0;
        }
        return effectiveSpeed;
      }

      return targetSpeed;
    };

    const applySpeedToVideo = (v, rate = effectiveSpeed) => {
      if (!v) return;
      try {
        if (rate >= 3) {
          if (savedMuteState === null) savedMuteState = v.muted;
          v.muted = true;
        } else if (savedMuteState !== null) {
          v.muted = savedMuteState;
          savedMuteState = null;
        }
        if (Math.abs(v.playbackRate - rate) > 0.01) {
          applyingSpeed = true;
          v.playbackRate = rate;
          applyingSpeed = false;
        }
      } catch {
        applyingSpeed = false;
      }
    };

    const syncEffectiveSpeed = (v = getActiveVideo(), notifyTop = false) => {
      const nextEffective = v ? computeBufferCappedSpeed(v, playbackSpeed) : playbackSpeed;
      const changed = Math.abs(nextEffective - effectiveSpeed) > 0.01;
      effectiveSpeed = nextEffective;
      if (v) applySpeedToVideo(v, effectiveSpeed);
      if (changed) {
        if (fsHud) updateFsHud(fsFrames);
        if (notifyTop) {
          window.top.postMessage({
            type: 'VIMEO_EFFECTIVE_SPEED',
            effectiveSpeed
          }, '*');
        }
      }
    };

    const startBufferMonitor = () => {
      if (bufMonitorTimer) clearInterval(bufMonitorTimer);
      bufMonitorTimer = setInterval(() => {
        if (!bufSpeedEnabled || playbackSpeed <= 1) {
          if (Math.abs(effectiveSpeed - playbackSpeed) > 0.01) {
            effectiveSpeed = playbackSpeed;
            applySpeedToVideo(getActiveVideo(), effectiveSpeed);
          }
          return;
        }
        syncEffectiveSpeed(getActiveVideo(), true);
      }, 600);
    };

    startBufferMonitor();

    const enforceSpeedOnEvent = (e) => {
      if (applyingSpeed || playbackSpeed <= 1) return;
      const v = e.target;
      if (v?.tagName === 'VIDEO') {
        syncEffectiveSpeed(v, false);
      }
    };

    document.addEventListener('ratechange', enforceSpeedOnEvent, true);
    document.addEventListener('play', enforceSpeedOnEvent, true);
    document.addEventListener('waiting', () => {
      if (!bufSpeedEnabled || playbackSpeed <= 1) return;
      healthyBufferTicks = 0;
      effectiveSpeed = 1;
      applySpeedToVideo(getActiveVideo(), 1);
      if (fsHud) updateFsHud(fsFrames);
      window.top.postMessage({ type: 'VIMEO_EFFECTIVE_SPEED', effectiveSpeed: 1 }, '*');
    }, true);

    document.addEventListener('emptied', (e) => {
      if (e.target?.tagName === 'VIDEO' && autoEnabled) {
        cancelPendingStartSeek();
        needStartReset = true;
        startSeekAttempts = 0;
      }
    }, true);

    document.addEventListener('loadedmetadata', (e) => {
      const v = e.target;
      if (v?.tagName !== 'VIDEO') return;
      healthyBufferTicks = 0;
      effectiveSpeed = playbackSpeed;
      enforceSpeedOnEvent(e);
      const src = v.currentSrc || v.src || '';
      const isNewVideo = Boolean(
        (lastVideoEl && v !== lastVideoEl) ||
        (src && lastVideoSrc && src !== lastVideoSrc)
      );
      if (isNewVideo) {
        window.top.postMessage({ type: 'VIMEO_VIDEO_CHANGED' }, '*');
      }
      lastVideoEl = v;
      if (src) lastVideoSrc = src;
      lastCapturedLuma = null;
      prevSampleLuma = null;
      pendingSince = 0;
      autoHoldUntil = 0;
      if (autoEnabled && (needStartReset || isNewVideo)) {
        scheduleStartReset(v);
      }
      window.top.postMessage({ type: 'REQUEST_VIMEO_STATE_SYNC' }, '*');
    }, true);

    const retryStartSeekOnMediaEvent = (e) => {
      const v = e.target;
      if (v?.tagName === 'VIDEO' && autoEnabled && needStartReset) {
        seekToAutoStart(v);
      }
    };
    document.addEventListener('loadeddata', retryStartSeekOnMediaEvent, true);
    document.addEventListener('canplay', retryStartSeekOnMediaEvent, true);
    document.addEventListener('playing', retryStartSeekOnMediaEvent, true);

    document.addEventListener('ended', (e) => {
      if (e.target?.tagName === 'VIDEO') {
        window.top.postMessage({ type: 'VIMEO_VIDEO_ENDED' }, '*');
      }
    }, true);

    const getAutoTimings = () => {
      const spd = Math.max(1, effectiveSpeed || playbackSpeed);
      return {
        pollMs: Math.max(100, Math.round(500 / Math.min(spd, 5))),
        settleTimeoutMs: Math.max(300, Math.round(2000 / spd)),
        cooldownMs: Math.max(250, Math.round(1500 / spd))
      };
    };

    const getTimestamp = () => {
      const tc = document.querySelector('[data-progress-bar-timecode="true"]');
      if (tc?.textContent?.trim()) return tc.textContent.trim();
      const sec = Math.floor(getActiveVideo()?.currentTime || 0);
      const h = Math.floor(sec / 3600);
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      const s = String(sec % 60).padStart(2, '0');
      return h ? `${h}:${m}:${s}` : `${m}:${s}`;
    };

    const sampleVideoLuma = (v) => {
      if (!v?.videoWidth || !sampleCtx) return null;
      sampleCtx.drawImage(v, 0, 0, SAMPLE_W, SAMPLE_H);
      const data = sampleCtx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
      const luma = new Uint8Array(SAMPLE_W * SAMPLE_H);
      for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
        luma[i] = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
      }
      return luma;
    };

    const isBlackFrame = (luma) => {
      let sum = 0;
      let bright = 0;
      for (let i = 0; i < luma.length; i++) {
        sum += luma[i];
        if (luma[i] > 20) bright++;
      }
      return sum / luma.length < 8 && bright / luma.length < 0.01;
    };

    const calcDiffRatio = (a, b, pxDelta = 22) => {
      if (!a || !b || a.length !== b.length) return 1;
      let changed = 0;
      for (let i = 0; i < a.length; i++) {
        if (Math.abs(a[i] - b[i]) > pxDelta) changed++;
      }
      return changed / a.length;
    };

    const makeThumb = (srcCanvas) => {
      const maxW = 208;
      const scale = Math.min(1, maxW / (srcCanvas.width || 1));
      const tc = document.createElement('canvas');
      tc.width = Math.max(1, Math.round(srcCanvas.width * scale));
      tc.height = Math.max(1, Math.round(srcCanvas.height * scale));
      tc.getContext('2d').drawImage(srcCanvas, 0, 0, tc.width, tc.height);
      return tc.toDataURL('image/jpeg', 0.72);
    };

    const sendCanvasFrame = (canvas, source = 'manual') => {
      window.top.postMessage(
        {
          type: 'VIMEO_FRAME_CAPTURED',
          dataUrl: canvas.toDataURL('image/jpeg', 0.92),
          thumbUrl: makeThumb(canvas),
          width: canvas.width || 1280,
          height: canvas.height || 720,
          timestamp: getTimestamp(),
          source
        },
        '*'
      );
    };

    const blobToJpeg = (input) => {
      const url = typeof input === 'string' ? input : origCreateObjectURL.call(URL, input);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || 1280;
        c.height = img.naturalHeight || 720;
        c.getContext('2d').drawImage(img, 0, 0);
        sendCanvasFrame(c, 'manual');
        if (typeof input !== 'string') URL.revokeObjectURL(url);
      };
      img.src = url;
    };

    const captureDirect = (source = 'manual') => {
      const v = getActiveVideo();
      if (!v?.videoWidth) return false;
      try {
        const c = document.createElement('canvas');
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        c.getContext('2d').drawImage(v, 0, 0);
        sendCanvasFrame(c, source);
        const luma = sampleVideoLuma(v);
        if (luma) lastCapturedLuma = luma;
        return true;
      } catch {
        return false;
      }
    };

    HTMLAnchorElement.prototype.click = function (...args) {
      const href = this.getAttribute('href') || this.href || '';
      if ((capturing || this.hasAttribute('download')) && (href.startsWith('blob:') || href.startsWith('data:image'))) {
        capturing = false;
        blobToJpeg(href);
        return;
      }
      return origAnchorClick.apply(this, args);
    };

    URL.createObjectURL = function (obj) {
      const url = origCreateObjectURL.apply(this, arguments);
      if (capturing && obj instanceof Blob && obj.type.startsWith('image/')) {
        capturing = false;
        blobToJpeg(obj);
      }
      return url;
    };

    const triggerCapture = () => {
      if (captureDirect('manual')) return;

      const fsEl = getFullscreenEl();
      const scope = fsEl && fsEl.tagName !== 'VIDEO' ? fsEl : document;
      const target =
        scope.querySelector('.vp-target, .vp-video-wrapper, #player, video') ||
        document.querySelector('.vp-target, .vp-video-wrapper, #player, video');
      if (!target) return;

      capturing = true;

      let hide = document.getElementById('vimeo-hide-ctx-style');
      if (!hide && document.head) {
        hide = document.createElement('style');
        hide.id = 'vimeo-hide-ctx-style';
        document.head.appendChild(hide);
      }
      if (hide) hide.textContent = '[class*="ContextMenu_module_contextMenu"]{opacity:0!important;pointer-events:none!important}';

      const r = target.getBoundingClientRect();
      const opts = {
        bubbles: true,
        cancelable: true,
        view: window,
        button: 2,
        buttons: 2,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2
      };
      target.dispatchEvent(new PointerEvent('pointerdown', opts));
      target.dispatchEvent(new MouseEvent('mousedown', opts));
      target.dispatchEvent(new MouseEvent('contextmenu', opts));

      let tries = 0;
      const poll = setInterval(() => {
        const item = Array.from(document.querySelectorAll('[role="menuitem"], [class*="ContextMenuOption_module_menuItem"]'))
          .find((el) => el.textContent?.toLowerCase().includes('screenshot frame'));
        if (item || ++tries >= 10) {
          clearInterval(poll);
          if (item) item.click();
          setTimeout(() => {
            if (hide) hide.textContent = '';
            if (document.querySelector('[class*="ContextMenu_module_contextMenu"]')) {
              document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            }
            if (capturing) {
              capturing = false;
              captureDirect('manual');
            }
          }, 90);
        }
      }, 15);
    };

    // --- Auto Slide Change Watcher ---
    const cancelPendingStartSeek = () => {
      startSeekToken++;
      waitingForStartSeek = false;
      if (startSeekTimer) {
        clearTimeout(startSeekTimer);
        startSeekTimer = null;
      }
    };

    const stopAutoWatcher = () => {
      cancelPendingStartSeek();
      needStartReset = false;
      startSeekAttempts = 0;
      if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
      }
      pendingSince = 0;
      prevSampleLuma = null;
    };

    const startAutoWatcher = () => {
      if (autoTimer) clearInterval(autoTimer);
      autoTimer = setInterval(checkSlideChange, getAutoTimings().pollMs);
    };

    const captureInitialAutoFrame = (v) => {
      if (!autoEnabled || !v?.videoWidth || v.readyState < 2 || v.ended || performance.now() < autoHoldUntil) {
        return true;
      }
      try {
        const curr = sampleVideoLuma(v);
        const preset = getSensThresholds(autoSens);
        if (curr && !isBlackFrame(curr)) {
          if (!lastCapturedLuma || calcDiffRatio(curr, lastCapturedLuma) >= preset.changeRatio) {
            if (captureDirect('auto')) {
              lastCapturedLuma = curr;
              lastAutoCapAt = performance.now();
            }
          }
          prevSampleLuma = curr;
        }
        return true;
      } catch {
        stopAutoWatcher();
        autoEnabled = false;
        window.top.postMessage({
          type: 'VIMEO_AUTO_ERROR',
          message: 'Auto-capture blocked by video CORS restriction'
        }, '*');
        return false;
      }
    };

    const isSeekableTo = (v, targetTime) => {
      if (!v || v.readyState < 2 || !Number.isFinite(v.duration) || v.duration <= 0) return false;
      if (!v.seekable || !v.seekable.length) return false;
      const maxSeekable = v.seekable.end(v.seekable.length - 1);
      return maxSeekable >= Math.min(targetTime, Math.max(0, v.duration - 0.5));
    };

    const scheduleStartReset = (v) => {
      if (!autoEnabled) return;
      cancelPendingStartSeek();
      needStartReset = true;
      startSeekAttempts = 0;
      startAutoWatcher();
      if (v) seekToAutoStart(v);
    };

    const seekToAutoStart = (v) => {
      if (!autoEnabled || !needStartReset || !v || v.ended) return;
      if (waitingForStartSeek && v.seeking) return;
      if (!Number.isFinite(v.duration) || v.duration <= 0) return;

      const targetTime = Math.min(AUTO_START_SEC, Math.max(0, v.duration - 0.5));
      if (!isSeekableTo(v, targetTime)) return;

      const isAtTarget = () => Math.abs((v.currentTime || 0) - targetTime) < 1.5;

      const completeReset = () => {
        cancelPendingStartSeek();
        needStartReset = false;
        startSeekAttempts = 0;
        lastCapturedLuma = null;
        prevSampleLuma = null;
        pendingSince = 0;
        if (captureInitialAutoFrame(v)) {
          startAutoWatcher();
        }
      };

      if (isAtTarget()) {
        if (!v.paused) completeReset();
        return;
      }

      if (startSeekAttempts >= MAX_START_SEEK_ATTEMPTS) {
        completeReset();
        return;
      }

      cancelPendingStartSeek();
      const token = startSeekToken;
      startSeekAttempts++;
      waitingForStartSeek = true;

      const handleSeekResult = () => {
        if (token !== startSeekToken || !autoEnabled) return;
        v.removeEventListener('seeked', onSeeked);
        if (startSeekTimer) {
          clearTimeout(startSeekTimer);
          startSeekTimer = null;
        }
        waitingForStartSeek = false;

        if (isAtTarget()) {
          if (!v.paused) {
            startSeekTimer = setTimeout(() => {
              if (token !== startSeekToken || !autoEnabled) return;
              startSeekTimer = null;
              const maxDrift = Math.max(2, (v.playbackRate || 1) * 0.6 + 1);
              const stayedAtTarget =
                (v.currentTime || 0) >= targetTime - 1 &&
                (v.currentTime || 0) <= targetTime + maxDrift;
              if (stayedAtTarget) {
                completeReset();
              } else {
                seekToAutoStart(v);
              }
            }, 350);
          }
        } else if (startSeekAttempts < MAX_START_SEEK_ATTEMPTS) {
          startSeekTimer = setTimeout(() => {
            if (token !== startSeekToken || !autoEnabled) return;
            startSeekTimer = null;
            seekToAutoStart(v);
          }, 350);
        } else {
          completeReset();
        }
      };

      const onSeeked = () => handleSeekResult();

      v.addEventListener('seeked', onSeeked, { once: true });
      startSeekTimer = setTimeout(handleSeekResult, 1500);
      try {
        v.currentTime = targetTime;
      } catch {
        handleSeekResult();
      }
    };

    const checkSlideChange = () => {
      if (!autoEnabled || waitingForStartSeek || performance.now() < autoHoldUntil) return;
      const v = getActiveVideo();
      if (!v || v.ended) return;
      if (needStartReset) {
        seekToAutoStart(v);
        return;
      }
      if (!v.videoWidth || v.paused || v.readyState < 2) return;

      let curr;
      try {
        curr = sampleVideoLuma(v);
      } catch {
        stopAutoWatcher();
        autoEnabled = false;
        window.top.postMessage({
          type: 'VIMEO_AUTO_ERROR',
          message: 'Auto-capture blocked by video CORS restriction'
        }, '*');
        return;
      }
      if (!curr || isBlackFrame(curr)) return;

      const preset = getSensThresholds(autoSens);
      const { settleTimeoutMs, cooldownMs } = getAutoTimings();
      const now = performance.now();

      if (!lastCapturedLuma) {
        if (captureDirect('auto')) {
          lastCapturedLuma = curr;
          lastAutoCapAt = now;
        }
        prevSampleLuma = curr;
        return;
      }

      const diffFromLastCap = calcDiffRatio(curr, lastCapturedLuma);

      if (diffFromLastCap >= preset.changeRatio) {
        if (!pendingSince) pendingSince = now;

        const diffFromPrev = prevSampleLuma ? calcDiffRatio(curr, prevSampleLuma) : 1;
        const settled = diffFromPrev <= preset.settleRatio;
        const timedOut = now - pendingSince >= settleTimeoutMs;

        if ((settled || timedOut) && now - lastAutoCapAt >= cooldownMs) {
          if (captureDirect('auto')) {
            lastCapturedLuma = curr;
            lastAutoCapAt = now;
          }
          pendingSince = 0;
        }
      } else {
        pendingSince = 0;
      }

      prevSampleLuma = curr;
    };

    const setSpeedConfig = (speed, bufEnabled) => {
      const speedChanged = Number.isFinite(speed) && SPEED_STEPS.includes(speed) && playbackSpeed !== speed;
      const bufChanged = typeof bufEnabled === 'boolean' && bufSpeedEnabled !== bufEnabled;

      if (Number.isFinite(speed) && SPEED_STEPS.includes(speed)) {
        playbackSpeed = speed;
      }
      if (typeof bufEnabled === 'boolean') {
        bufSpeedEnabled = bufEnabled;
      }

      healthyBufferTicks = 0;
      effectiveSpeed = playbackSpeed;
      const v = getActiveVideo();
      if (v) {
        syncEffectiveSpeed(v, false);
        applySpeedToVideo(v, effectiveSpeed);
      }

      if ((speedChanged || bufChanged) && autoEnabled) startAutoWatcher();
    };

    const setAutoConfig = (enabled, sens) => {
      const wasEnabled = autoEnabled;
      autoEnabled = Boolean(enabled);
      if (Number.isFinite(sens) && SENS_STEPS.includes(sens)) autoSens = sens;

      if (autoEnabled && !wasEnabled) {
        lastCapturedLuma = null;
        pendingSince = 0;
        prevSampleLuma = null;
        scheduleStartReset(getActiveVideo());
      } else if (!autoEnabled && wasEnabled) {
        stopAutoWatcher();
      }
    };

    // --- Fullscreen HUD with Thumbnail Strip + Auto + Speed Controls ---
    const ensureFsHud = () => {
      if (fsHud) return fsHud;

      const wrap = document.createElement('div');
      wrap.id = 'medumore-fs-hud';
      wrap.style.cssText =
        'position:fixed;top:16px;right:16px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:6px;font-family:system-ui,-apple-system,sans-serif;pointer-events:auto;transition:opacity 0.2s ease;opacity:0.45;user-select:none;';

      wrap.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px;max-width:580px;background:rgba(24,24,24,0.88);color:#fff;padding:8px 10px;border-radius:10px;border:1px solid rgba(255,255,255,0.16);box-shadow:0 6px 20px rgba(0,0,0,0.5);backdrop-filter:blur(6px);">
          <div style="display:flex;align-items:center;gap:5px;flex-wrap:nowrap;">
            <strong id="mym-fs-count" style="font-size:12px;margin-right:auto;white-space:nowrap;">Frames: 0</strong>
            <button id="mym-fs-toggle" type="button" title="Toggle thumbnails" style="display:none;background:transparent;color:#ccc;border:1px solid rgba(255,255,255,0.18);padding:2px 6px;border-radius:5px;cursor:pointer;font-size:11px;line-height:1.2;">▾</button>
            <button id="mym-fs-speed" type="button" title="Cycle playback speed (Shift+R)" style="background:#3a3a3a;color:#ddd;border:1px solid rgba(255,255,255,0.16);padding:4px 6px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;white-space:nowrap;">1x</button>
            <button id="mym-fs-bufspd" type="button" title="Auto-adjust speed by buffer" style="background:#3a3a3a;color:#ddd;border:1px solid rgba(255,255,255,0.16);padding:4px 6px;border-radius:6px;cursor:pointer;font-weight:600;font-size:10px;white-space:nowrap;">BufSpd</button>
            <button id="mym-fs-auto" type="button" title="Auto-capture on slide change (Shift+A)" style="background:#3a3a3a;color:#ddd;border:1px solid rgba(255,255,255,0.16);padding:4px 7px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;white-space:nowrap;">Auto: OFF</button>
            <button id="mym-fs-sens" type="button" title="Slide-change threshold (% of pixels changed)" style="background:transparent;color:#bbb;border:1px solid rgba(255,255,255,0.16);padding:4px 6px;border-radius:6px;cursor:pointer;font-size:10px;white-space:nowrap;">12%</button>
            <button id="mym-fs-cap" type="button" style="background:#2d7dd2;color:#fff;border:none;padding:4px 8px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;white-space:nowrap;">+ Cap</button>
            <button id="mym-fs-undo" type="button" style="background:#444;color:#fff;border:none;padding:4px 7px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;opacity:0.5;white-space:nowrap;">Undo</button>
            <button id="mym-fs-clear" type="button" title="Clear all captured frames" style="background:#7f1d1d;color:#fff;border:none;padding:4px 7px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;opacity:0.5;white-space:nowrap;">Clr</button>
            <button id="mym-fs-pdf" type="button" style="background:#648d2f;color:#fff;border:none;padding:4px 8px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;opacity:0.5;white-space:nowrap;">PDF</button>
          </div>
          <div id="mym-fs-list" style="display:none;gap:6px;overflow-x:auto;padding-bottom:2px;max-width:558px;"></div>
        </div>
        <div id="mym-fs-toast" style="display:none;background:rgba(20,20,20,0.92);color:#e8f5e9;font-size:12px;padding:5px 10px;border-radius:8px;border:1px solid rgba(255,255,255,0.14);box-shadow:0 4px 12px rgba(0,0,0,0.4);"></div>
      `;

      const stop = (e) => e.stopPropagation();
      wrap.addEventListener('pointerdown', stop);
      wrap.addEventListener('mousedown', stop);
      wrap.addEventListener('click', stop);
      wrap.addEventListener('dblclick', stop);
      wrap.addEventListener('wheel', stop, { passive: true });

      wrap.addEventListener('mouseenter', () => { wrap.style.opacity = '1'; });
      wrap.addEventListener('mouseleave', () => {
        if (!toastTimer) wrap.style.opacity = '0.45';
      });

      const countEl = wrap.querySelector('#mym-fs-count');
      const toggleBtn = wrap.querySelector('#mym-fs-toggle');
      const speedBtn = wrap.querySelector('#mym-fs-speed');
      const bufSpdBtn = wrap.querySelector('#mym-fs-bufspd');
      const autoBtn = wrap.querySelector('#mym-fs-auto');
      const sensBtn = wrap.querySelector('#mym-fs-sens');
      const capBtn = wrap.querySelector('#mym-fs-cap');
      const undoBtn = wrap.querySelector('#mym-fs-undo');
      const clearBtn = wrap.querySelector('#mym-fs-clear');
      const pdfBtn = wrap.querySelector('#mym-fs-pdf');
      const listEl = wrap.querySelector('#mym-fs-list');
      const toastEl = wrap.querySelector('#mym-fs-toast');

      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleBtn.blur();
        fsCollapsed = !fsCollapsed;
        renderFsThumbnails();
      });

      speedBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        speedBtn.blur();
        window.top.postMessage({ type: 'CYCLE_VIMEO_SPEED' }, '*');
      });

      bufSpdBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        bufSpdBtn.blur();
        window.top.postMessage({ type: 'TOGGLE_VIMEO_BUF_SPEED' }, '*');
      });

      autoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        autoBtn.blur();
        window.top.postMessage({ type: 'TOGGLE_VIMEO_AUTO' }, '*');
      });

      sensBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sensBtn.blur();
        window.top.postMessage({ type: 'CYCLE_VIMEO_AUTO_SENS' }, '*');
      });

      capBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        capBtn.blur();
        triggerCapture();
      });

      undoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        undoBtn.blur();
        window.top.postMessage({ type: 'REMOVE_LAST_VIMEO_FRAME' }, '*');
      });

      clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearBtn.blur();
        window.top.postMessage({ type: 'CLEAR_VIMEO_FRAMES' }, '*');
      });

      pdfBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pdfBtn.blur();
        window.top.postMessage({ type: 'DOWNLOAD_VIMEO_PDF' }, '*');
      });

      fsHud = { wrap, countEl, toggleBtn, speedBtn, bufSpdBtn, autoBtn, sensBtn, undoBtn, clearBtn, pdfBtn, listEl, toastEl };
      return fsHud;
    };

    const renderFsThumbnails = () => {
      if (!fsHud) return;
      const n = fsFrames.length;
      fsHud.toggleBtn.style.display = n ? 'inline-block' : 'none';
      fsHud.toggleBtn.textContent = fsCollapsed ? '▸' : '▾';

      if (!n || fsCollapsed) {
        fsHud.listEl.style.display = 'none';
        if (!n) fsHud.listEl.textContent = '';
        return;
      }

      fsHud.listEl.style.display = 'flex';
      const frag = document.createDocumentFragment();

      fsFrames.forEach((frame, idx) => {
        const item = document.createElement('div');
        item.style.cssText =
          'position:relative;flex-shrink:0;width:96px;height:54px;border-radius:6px;overflow:hidden;border:1px solid rgba(255,255,255,0.28);background:#000;';

        const img = document.createElement('img');
        img.src = frame.thumbUrl;
        img.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';

        const tag = document.createElement('span');
        tag.textContent = `#${idx + 1} ${frame.timestamp}`;
        tag.style.cssText =
          'position:absolute;bottom:2px;left:2px;background:rgba(0,0,0,0.78);color:#fff;font-size:9px;padding:1px 4px;border-radius:3px;';

        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '×';
        del.style.cssText =
          'position:absolute;top:2px;right:2px;width:16px;height:16px;background:rgba(220,53,69,0.92);color:#fff;border:none;border-radius:50%;cursor:pointer;font-size:11px;line-height:1;padding:0;';
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          del.blur();
          window.top.postMessage({ type: 'REMOVE_VIMEO_FRAME_AT', index: idx }, '*');
        });

        item.append(img, tag, del);
        frag.appendChild(item);
      });

      fsHud.listEl.replaceChildren(frag);
      fsHud.listEl.scrollLeft = fsHud.listEl.scrollWidth;
    };

    const updateFsHud = (frames, toastMsg) => {
      if (Array.isArray(frames)) fsFrames = frames;
      if (!fsHud) return;

      const count = fsFrames.length;
      fsHud.countEl.textContent = `Frames: ${count}`;
      fsHud.undoBtn.style.opacity = count ? '1' : '0.5';
      fsHud.clearBtn.style.opacity = count ? '1' : '0.5';
      fsHud.pdfBtn.style.opacity = count ? '1' : '0.5';

      fsHud.speedBtn.textContent =
        bufSpeedEnabled && playbackSpeed > 1 && Math.abs(effectiveSpeed - playbackSpeed) > 0.01
          ? `${effectiveSpeed}x/${playbackSpeed}x`
          : `${playbackSpeed}x`;
      fsHud.speedBtn.style.background = effectiveSpeed > 1 ? '#7c3aed' : '#3a3a3a';
      fsHud.speedBtn.style.color = '#fff';

      fsHud.bufSpdBtn.style.background = bufSpeedEnabled ? '#0f766e' : '#3a3a3a';
      fsHud.bufSpdBtn.style.color = bufSpeedEnabled ? '#fff' : '#aaa';

      fsHud.autoBtn.textContent = autoEnabled ? 'Auto: ON' : 'Auto: OFF';
      fsHud.autoBtn.style.background = autoEnabled ? '#d97706' : '#3a3a3a';
      fsHud.autoBtn.style.color = '#fff';
      fsHud.sensBtn.textContent = getSensThresholds(autoSens).label;

      renderFsThumbnails();

      if (toastMsg && getFullscreenEl()) {
        fsHud.toastEl.textContent = toastMsg;
        fsHud.toastEl.style.display = 'block';
        fsHud.wrap.style.opacity = '1';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
          toastTimer = null;
          if (fsHud) {
            fsHud.toastEl.style.display = 'none';
            if (!fsHud.wrap.matches(':hover')) fsHud.wrap.style.opacity = '0.45';
          }
        }, 1800);
      }
    };

    const syncFsHud = () => {
      const fsEl = getFullscreenEl();
      if (fsEl && fsEl.tagName !== 'VIDEO') {
        const hud = ensureFsHud();
        if (hud.wrap.parentElement !== fsEl) fsEl.appendChild(hud.wrap);
        updateFsHud(fsFrames);
        window.top.postMessage({ type: 'REQUEST_VIMEO_STATE_SYNC' }, '*');
      } else if (fsHud?.wrap.parentElement) {
        fsHud.wrap.remove();
      }
    };

    document.addEventListener('fullscreenchange', syncFsHud);
    document.addEventListener('webkitfullscreenchange', syncFsHud);

    window.addEventListener('message', (e) => {
      const d = e.data;
      if (!d) return;
      if (d.type === 'TRIGGER_VIMEO_SCREENSHOT') {
        triggerCapture();
      } else if (d.type === 'VIMEO_RESET_START') {
        if (autoEnabled) scheduleStartReset(getActiveVideo());
      } else if (d.type === 'VIMEO_FRAMES_CLEARED') {
        lastCapturedLuma = null;
        prevSampleLuma = null;
        pendingSince = 0;
        if (Number.isFinite(d.pauseAutoMs) && d.pauseAutoMs > 0) {
          autoHoldUntil = performance.now() + d.pauseAutoMs;
        }
        updateFsHud([], d.toast);
      } else if (d.type === 'VIMEO_STATE_SYNC') {
        setSpeedConfig(
          Number.isFinite(d.playbackSpeed) ? d.playbackSpeed : playbackSpeed,
          typeof d.bufSpeedEnabled === 'boolean' ? d.bufSpeedEnabled : bufSpeedEnabled
        );
        if (typeof d.autoEnabled === 'boolean' || Number.isFinite(d.autoSens)) {
          setAutoConfig(
            typeof d.autoEnabled === 'boolean' ? d.autoEnabled : autoEnabled,
            Number.isFinite(d.autoSens) ? d.autoSens : autoSens
          );
        }
        updateFsHud(d.frames, d.toast);
      }
    });

    window.addEventListener('keydown', (e) => {
      if (isTyping(e)) return;
      if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyS') {
        e.preventDefault();
        e.stopImmediatePropagation();
        triggerCapture();
      } else if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyA') {
        e.preventDefault();
        e.stopImmediatePropagation();
        window.top.postMessage({ type: 'TOGGLE_VIMEO_AUTO' }, '*');
      } else if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyR') {
        e.preventDefault();
        e.stopImmediatePropagation();
        window.top.postMessage({ type: 'CYCLE_VIMEO_SPEED' }, '*');
      } else if (!e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyX') {
        e.preventDefault();
        e.stopImmediatePropagation();
        window.top.postMessage({ type: 'REMOVE_LAST_VIMEO_FRAME' }, '*');
      }
    }, true);

    // Sync state immediately when a new Vimeo iframe loads
    window.top.postMessage({ type: 'REQUEST_VIMEO_STATE_SYNC' }, '*');
    setTimeout(() => window.top.postMessage({ type: 'REQUEST_VIMEO_STATE_SYNC' }, '*'), 600);

    return;
  }

  // =========================================================================
  // TOP WINDOW (medumore.org): Draggable PDF Capture Dock
  // =========================================================================
  const POS_KEY = 'medumore-dock-pos';
  const AUTO_STATE_KEY = 'medumore-auto-state';
  const capturedFrames = [];
  let autoEnabled = false;
  let autoSens = 12;
  let playbackSpeed = 1;
  let effectiveSpeed = 1;
  let bufSpeedEnabled = true;
  let ui = null;

  // Track active video & batch filename for auto-download across course videos
  let batchFilename = '';
  let lastLessonKey = '';
  let lastVimeoId = '';
  let lastIframeEl = null;

  const loadAutoState = () => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(AUTO_STATE_KEY) || 'null');
      if (!saved) return;
      if (typeof saved.autoEnabled === 'boolean') autoEnabled = saved.autoEnabled;
      if (SENS_STEPS.includes(saved.autoSens)) autoSens = saved.autoSens;
      if (SPEED_STEPS.includes(saved.playbackSpeed)) {
        playbackSpeed = saved.playbackSpeed;
        effectiveSpeed = saved.playbackSpeed;
      }
      if (typeof saved.bufSpeedEnabled === 'boolean') bufSpeedEnabled = saved.bufSpeedEnabled;
    } catch {}
  };

  const saveAutoState = () => {
    try {
      sessionStorage.setItem(
        AUTO_STATE_KEY,
        JSON.stringify({ autoEnabled, autoSens, playbackSpeed, bufSpeedEnabled })
      );
    } catch {}
  };

  loadAutoState();

  const postToVimeoFrames = (payload) => {
    document.querySelectorAll('iframe[src*="vimeo.com"]').forEach((f) => {
      f.contentWindow?.postMessage(payload, '*');
    });
  };

  const requestCapture = () => {
    postToVimeoFrames({ type: 'TRIGGER_VIMEO_SCREENSHOT' });
  };

  const broadcastState = (toast) => {
    postToVimeoFrames({
      type: 'VIMEO_STATE_SYNC',
      frames: capturedFrames.map((f) => ({
        thumbUrl: f.thumbUrl || f.dataUrl,
        timestamp: f.timestamp
      })),
      autoEnabled,
      autoSens,
      playbackSpeed,
      bufSpeedEnabled,
      toast
    });
  };

  const getVideoMeta = () => {
    const active = document.querySelector('[class*="multiVisualLearning_active"]');
    const numText = active?.querySelector('[class*="multiVisualLearning_lessonNumber"]')?.textContent || '';
    const epFromDom = numText.replace(/\D+/g, '');
    const epParam = new URLSearchParams(location.search).get('ep');
    const epFromUrl = epParam !== null && /^\d+$/.test(epParam) ? String(parseInt(epParam, 10) + 1) : '';
    const ep = epFromDom || epFromUrl;

    const rawTitle = active?.querySelector('[class*="multiVisualLearning_lessonTitle"]')?.textContent || '';
    const safeTitle = rawTitle
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/g, '')
      .trim();

    const iframe = document.querySelector('iframe[src*="vimeo.com"]');
    const iframeSrc = iframe?.getAttribute('src') || '';
    const vimeoId = iframeSrc.match(/vimeo\.com\/video\/(\d+)/)?.[1] || iframeSrc;

    let filename = 'video_screenshots.pdf';
    if (safeTitle) filename = `${safeTitle}.pdf`;
    else if (ep) filename = `ep${ep}_screenshots.pdf`;

    const lessonKey = ep || safeTitle ? `${ep}|${safeTitle}` : '';
    return { lessonKey, vimeoId, filename, iframe };
  };

  const clearAllFrames = () => {
    if (!capturedFrames.length) {
      renderTray('No frames to clear');
      return;
    }
    let text;
    if (confirm("Clear all captured frames?") == true) {
      text = "Confirmed";
      const count = capturedFrames.length;
      capturedFrames.length = 0;
      batchFilename = '';
      const msg = `Cleared ${count} frame${count === 1 ? '' : 's'} (${text})`;
      renderTray(msg);
      postToVimeoFrames({ type: 'VIMEO_FRAMES_CLEARED', toast: msg });
    } else {
      text = "Canceled";
      renderTray(text);
    }
  };

  const toggleAuto = () => {
    autoEnabled = !autoEnabled;
    saveAutoState();
    const msg = autoEnabled
      ? `Auto-capture ON (start at ${AUTO_START_SEC}s · ${getSensThresholds(autoSens).label} · auto-PDF per video)`
      : 'Auto-capture OFF';
    renderTray(msg);
  };

  const toggleBufSpeed = () => {
    bufSpeedEnabled = !bufSpeedEnabled;
    if (!bufSpeedEnabled) effectiveSpeed = playbackSpeed;
    saveAutoState();
    renderTray(bufSpeedEnabled ? 'Buffer speed guard: ON' : 'Buffer speed guard: OFF');
  };

  const cycleAutoSens = () => {
    const idx = SENS_STEPS.indexOf(autoSens);
    autoSens = SENS_STEPS[(idx + 1) % SENS_STEPS.length];
    saveAutoState();
    renderTray(`Auto threshold: ${getSensThresholds(autoSens).label}`);
  };

  const cycleSpeed = () => {
    const idx = SPEED_STEPS.indexOf(playbackSpeed);
    playbackSpeed = SPEED_STEPS[(idx + 1) % SPEED_STEPS.length];
    effectiveSpeed = playbackSpeed;
    saveAutoState();
    const extra = playbackSpeed >= 3 ? ' (muted)' : '';
    renderTray(`Playback speed: ${playbackSpeed}x${extra}`);
  };

  const buildPdfFromJpegs = (frames) => {
    const enc = new TextEncoder();
    const chunks = [];
    const offsets = [];
    let len = 0;

    const pushStr = (s) => { const b = enc.encode(s); chunks.push(b); len += b.length; };
    const pushBytes = (b) => { chunks.push(b); len += b.length; };
    const startObj = (id) => { offsets[id] = len; pushStr(`${id} 0 obj\n`); };
    const endObj = () => pushStr('\nendobj\n');

    pushStr('%PDF-1.4\n');
    const pageIds = [];
    let nextId = 3;

    for (const f of frames) {
      const pageId = nextId++, contentId = nextId++, imgId = nextId++;
      pageIds.push(pageId);

      const raw = atob(f.dataUrl.split(',')[1]);
      const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      const stream = `q\n${f.width} 0 0 ${f.height} 0 0 cm\n/Im0 Do\nQ`;

      startObj(pageId);
      pushStr(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f.width} ${f.height}] /Contents ${contentId} 0 R /Resources << /XObject << /Im0 ${imgId} 0 R >> >> >>`);
      endObj();

      startObj(contentId);
      pushStr(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
      endObj();

      startObj(imgId);
      pushStr(`<< /Type /XObject /Subtype /Image /Width ${f.width} /Height ${f.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${bytes.length} >>\nstream\n`);
      pushBytes(bytes);
      pushStr('\nendstream');
      endObj();
    }

    startObj(1);
    pushStr('<< /Type /Catalog /Pages 2 0 R >>');
    endObj();

    startObj(2);
    pushStr(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
    endObj();

    const xref = len;
    pushStr(`xref\n0 ${nextId}\n0000000000 65535 f \n`);
    for (let i = 1; i < nextId; i++) pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
    pushStr(`trailer\n<< /Size ${nextId} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);

    return new Blob(chunks, { type: 'application/pdf' });
  };

  const downloadPdf = (overrideFilename) => {
    if (!capturedFrames.length) {
      renderTray('Capture at least 1 frame before saving to PDF!');
      return false;
    }
    if (ui) ui.status.textContent = 'Building PDF...';
    const filename = overrideFilename || batchFilename || getVideoMeta().filename;
    const url = origCreateObjectURL.call(URL, buildPdfFromJpegs(capturedFrames));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    origAnchorClick.call(a);
    URL.revokeObjectURL(url);
    const msg = `Saved ${filename}!`;
    if (ui) ui.status.textContent = msg;
    broadcastState(msg);
    return filename;
  };

  // Auto-mode: save current video's PDF, clear frames, and prepare for the next video
  const autoSaveAndAdvance = (pauseAutoMs = 0) => {
    if (!autoEnabled) return;
    if (capturedFrames.length > 0) {
      const savedName = downloadPdf(batchFilename || getVideoMeta().filename);
      capturedFrames.length = 0;
      batchFilename = '';
      const msg = `Auto-saved ${savedName} · Continuing...`;
      renderTray(msg);
      postToVimeoFrames({ type: 'VIMEO_FRAMES_CLEARED', pauseAutoMs, toast: msg });
    } else if (pauseAutoMs > 0) {
      postToVimeoFrames({ type: 'VIMEO_FRAMES_CLEARED', pauseAutoMs });
    }
  };

  const checkVideoChange = () => {
    const meta = getVideoMeta();

    if (meta.iframe && meta.iframe !== lastIframeEl) {
      lastIframeEl = meta.iframe;
      meta.iframe.addEventListener('load', () => {
        broadcastState();
      });
    }

    const lessonChanged = Boolean(lastLessonKey && meta.lessonKey && meta.lessonKey !== lastLessonKey);
    const vimeoChanged = Boolean(lastVimeoId && meta.vimeoId && meta.vimeoId !== lastVimeoId);

    if (lessonChanged || vimeoChanged) {
      // Pause old iframe briefly if DOM lesson changed slightly before iframe src updated
      const pauseMs = lessonChanged && !vimeoChanged ? 1500 : 0;
      autoSaveAndAdvance(pauseMs);
      broadcastState();
      if (vimeoChanged) {
        postToVimeoFrames({ type: 'VIMEO_RESET_START' });
      }
    }

    if (meta.lessonKey) lastLessonKey = meta.lessonKey;
    if (meta.vimeoId) lastVimeoId = meta.vimeoId;
  };

  const clampAndMove = (panel, x, y) => {
    const pad = 8;
    const maxX = Math.max(pad, window.innerWidth - panel.offsetWidth - pad);
    const maxY = Math.max(pad, window.innerHeight - panel.offsetHeight - pad);
    const left = Math.min(Math.max(pad, x), maxX);
    const top = Math.min(Math.max(pad, y), maxY);
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    return { x: Math.round(left), y: Math.round(top) };
  };

  const syncDockHost = () => {
    if (!ui?.panel) return;
    const fsEl = getFullscreenEl();
    const host = fsEl && fsEl.tagName !== 'IFRAME' && fsEl.tagName !== 'VIDEO' ? fsEl : document.body;
    if (ui.panel.parentElement !== host) host.appendChild(ui.panel);
    if (ui.panel.style.left && ui.panel.style.top) {
      const r = ui.panel.getBoundingClientRect();
      clampAndMove(ui.panel, r.left, r.top);
    }
  };

  const ensureUI = () => {
    if (ui || !document.body) return;

    const panel = document.createElement('div');
    panel.id = 'medumore-vimeo-pdf-dock';
    panel.style.cssText =
      'position:fixed;bottom:20px;right:20px;width:416px;background:#1e1e1e;color:#fff;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,0.55);font-family:system-ui,-apple-system,sans-serif;z-index:2147483647;padding:12px;display:flex;flex-direction:column;gap:8px;border:1px solid #3a3a3a;user-select:none;touch-action:none;cursor:grab;';

    panel.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:5px;">
        <span style="color:#777;font-size:13px;line-height:1;" title="Drag to move">⋮⋮</span>
        <strong id="mym-count" style="font-size:13px;flex:1;">Captured Frames (0)</strong>
        <button id="mym-clear" title="Clear all captured frames" style="background:#7f1d1d;color:#fff;border:none;padding:6px 8px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;opacity:0.5;">Clear</button>
        <button id="mym-cap" style="background:#2d7dd2;color:#fff;border:none;padding:6px 9px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;">+ Capture</button>
        <button id="mym-pdf" style="background:#648d2f;color:#fff;border:none;padding:6px 10px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;opacity:0.5;">Save PDF</button>
      </div>
      <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
        <button id="mym-auto" title="Auto-capture & auto-save PDF per video (Shift+A)" style="background:#333;color:#ddd;border:1px solid #555;padding:4px 7px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;">Auto: OFF</button>
        <button id="mym-sens" title="Cycle slide-change threshold (% of pixels changed)" style="background:#2a2a2a;color:#bbb;border:1px solid #444;padding:4px 7px;border-radius:6px;cursor:pointer;font-size:11px;">Sens: 12%</button>
        <button id="mym-speed" title="Cycle playback speed (Shift+R)" style="background:#2a2a2a;color:#ddd;border:1px solid #444;padding:4px 7px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;">Speed: 1x</button>
        <button id="mym-bufspd" title="Auto-adjust speed according to video buffer" style="background:#0f766e;color:#fff;border:1px solid #14b8a6;padding:4px 7px;border-radius:6px;cursor:pointer;font-weight:600;font-size:10px;">BufSpd: ON</button>
        <span style="margin-left:auto;font-size:10px;color:#888;white-space:nowrap;">Shift+S/A/R · X</span>
      </div>
      <div id="mym-status" style="font-size:11px;color:#bbb;">Turn on Auto or press Shift+S to capture · Shift+R speed</div>
      <div id="mym-list" style="display:none;gap:8px;overflow-x:auto;padding-bottom:4px;cursor:default;"></div>
    `;

    document.body.appendChild(panel);

    try {
      const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        clampAndMove(panel, saved.x, saved.y);
      }
    } catch {}

    let drag = null;

    const endDrag = (e) => {
      if (!drag) return;
      if (e && panel.hasPointerCapture?.(e.pointerId)) {
        panel.releasePointerCapture(e.pointerId);
      }
      panel.style.cursor = 'grab';
      document.querySelectorAll('iframe').forEach((f) => {
        if (f.dataset.mymPrevPe !== undefined) {
          f.style.pointerEvents = f.dataset.mymPrevPe;
          delete f.dataset.mymPrevPe;
        }
      });
      try {
        const r = panel.getBoundingClientRect();
        localStorage.setItem(POS_KEY, JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) }));
      } catch {}
      drag = null;
    };

    panel.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, #mym-list')) return;
      e.preventDefault();
      const r = panel.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      panel.style.cursor = 'grabbing';
      panel.setPointerCapture?.(e.pointerId);
      document.querySelectorAll('iframe').forEach((f) => {
        f.dataset.mymPrevPe = f.style.pointerEvents;
        f.style.pointerEvents = 'none';
      });
    });

    panel.addEventListener('pointermove', (e) => {
      if (!drag) return;
      clampAndMove(panel, e.clientX - drag.dx, e.clientY - drag.dy);
    });

    panel.addEventListener('pointerup', endDrag);
    panel.addEventListener('pointercancel', endDrag);

    window.addEventListener('resize', () => {
      if (panel.style.left && panel.style.top) {
        const r = panel.getBoundingClientRect();
        clampAndMove(panel, r.left, r.top);
      }
    });

    ui = {
      panel,
      count: panel.querySelector('#mym-count'),
      clear: panel.querySelector('#mym-clear'),
      auto: panel.querySelector('#mym-auto'),
      sens: panel.querySelector('#mym-sens'),
      speed: panel.querySelector('#mym-speed'),
      bufSpd: panel.querySelector('#mym-bufspd'),
      pdf: panel.querySelector('#mym-pdf'),
      status: panel.querySelector('#mym-status'),
      list: panel.querySelector('#mym-list')
    };

    ui.clear.onclick = clearAllFrames;
    panel.querySelector('#mym-cap').onclick = requestCapture;
    ui.auto.onclick = toggleAuto;
    ui.sens.onclick = cycleAutoSens;
    ui.speed.onclick = cycleSpeed;
    ui.bufSpd.onclick = toggleBufSpeed;
    ui.pdf.onclick = () => downloadPdf();
    syncDockHost();
  };

  const renderTray = (msg) => {
    ensureUI();
    if (!ui) return;

    const n = capturedFrames.length;
    ui.count.textContent = `Captured Frames (${n})`;
    ui.clear.style.opacity = n ? '1' : '0.5';
    ui.pdf.style.opacity = n ? '1' : '0.5';

    ui.auto.textContent = autoEnabled ? 'Auto: ON' : 'Auto: OFF';
    ui.auto.style.background = autoEnabled ? '#d97706' : '#333';
    ui.auto.style.color = '#fff';
    ui.auto.style.borderColor = autoEnabled ? '#f59e0b' : '#555';
    ui.sens.textContent = `Sens: ${getSensThresholds(autoSens).label}`;

    const isThrottled = bufSpeedEnabled && playbackSpeed > 1 && Math.abs(effectiveSpeed - playbackSpeed) > 0.01;
    ui.speed.textContent = isThrottled ? `Speed: ${effectiveSpeed}x (${playbackSpeed}x)` : `Speed: ${playbackSpeed}x`;
    ui.speed.style.background = effectiveSpeed > 1 ? '#7c3aed' : '#2a2a2a';
    ui.speed.style.color = '#fff';
    ui.speed.style.borderColor = effectiveSpeed > 1 ? '#8b5cf6' : '#444';

    ui.bufSpd.textContent = bufSpeedEnabled ? 'BufSpd: ON' : 'BufSpd: OFF';
    ui.bufSpd.style.background = bufSpeedEnabled ? '#0f766e' : '#2a2a2a';
    ui.bufSpd.style.color = bufSpeedEnabled ? '#fff' : '#aaa';
    ui.bufSpd.style.borderColor = bufSpeedEnabled ? '#14b8a6' : '#444';

    if (msg) ui.status.textContent = msg;
    broadcastState(msg);

    if (!n) {
      ui.list.style.display = 'none';
      ui.list.textContent = '';
      return;
    }

    ui.list.style.display = 'flex';
    const frag = document.createDocumentFragment();

    capturedFrames.forEach((frame, idx) => {
      const item = document.createElement('div');
      item.style.cssText = 'position:relative;flex-shrink:0;width:104px;height:58px;border-radius:6px;overflow:hidden;border:1px solid #555;background:#000;';

      const img = document.createElement('img');
      img.src = frame.thumbUrl || frame.dataUrl;
      img.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';

      const tag = document.createElement('span');
      tag.textContent = `#${idx + 1} ${frame.timestamp}`;
      tag.style.cssText = 'position:absolute;bottom:2px;left:2px;background:rgba(0,0,0,0.75);color:#fff;font-size:10px;padding:1px 4px;border-radius:3px;';

      const del = document.createElement('button');
      del.textContent = '×';
      del.style.cssText = 'position:absolute;top:2px;right:2px;width:18px;height:18px;background:rgba(220,53,69,0.9);color:#fff;border:none;border-radius:50%;cursor:pointer;font-size:12px;line-height:1;padding:0;';
      del.onclick = () => {
        capturedFrames.splice(idx, 1);
        if (!capturedFrames.length) batchFilename = '';
        renderTray(`Removed frame #${idx + 1}`);
      };

      item.append(img, tag, del);
      frag.appendChild(item);
    });

    ui.list.replaceChildren(frag);
    ui.list.scrollLeft = ui.list.scrollWidth;

    if (ui.panel.style.left && ui.panel.style.top) {
      const r = ui.panel.getBoundingClientRect();
      clampAndMove(ui.panel, r.left, r.top);
    }
  };

  document.addEventListener('fullscreenchange', syncDockHost);
  document.addEventListener('webkitfullscreenchange', syncDockHost);

  // Detect SPA navigation and video/iframe switches
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  history.pushState = function (...args) {
    const res = origPushState.apply(this, args);
    setTimeout(checkVideoChange, 100);
    return res;
  };
  history.replaceState = function (...args) {
    const res = origReplaceState.apply(this, args);
    setTimeout(checkVideoChange, 100);
    return res;
  };
  window.addEventListener('popstate', () => setTimeout(checkVideoChange, 100));
  window.addEventListener('hashchange', () => setTimeout(checkVideoChange, 100));
  setInterval(checkVideoChange, 800);

  window.addEventListener('keydown', (e) => {
    if (isTyping(e)) return;
    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyS') {
      e.preventDefault();
      e.stopImmediatePropagation();
      requestCapture();
    } else if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyA') {
      e.preventDefault();
      e.stopImmediatePropagation();
      toggleAuto();
    } else if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyR') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cycleSpeed();
    } else if (!e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyX') {
      if (capturedFrames.length) {
        const removed = capturedFrames.pop();
        if (!capturedFrames.length) batchFilename = '';
        renderTray(`Removed frame at ${removed.timestamp}`);
      }
    }
  }, true);

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d) return;
    if (d.type === 'VIMEO_FRAME_CAPTURED') {
      const meta = getVideoMeta();
      if (!batchFilename || batchFilename === 'video_screenshots.pdf') {
        batchFilename = meta.filename;
      }
      if (meta.lessonKey) lastLessonKey = meta.lessonKey;
      if (meta.vimeoId) lastVimeoId = meta.vimeoId;

      capturedFrames.push({
        dataUrl: d.dataUrl,
        thumbUrl: d.thumbUrl || d.dataUrl,
        width: d.width,
        height: d.height,
        timestamp: d.timestamp
      });
      const prefix = d.source === 'auto' ? 'Auto-captured slide' : 'Captured frame';
      renderTray(`${prefix} at ${d.timestamp} (Press X to undo)`);
    } else if (d.type === 'VIMEO_EFFECTIVE_SPEED') {
      if (Number.isFinite(d.effectiveSpeed)) {
        effectiveSpeed = d.effectiveSpeed;
        if (ui) renderTray();
      }
    } else if (d.type === 'VIMEO_VIDEO_ENDED') {
      autoSaveAndAdvance(0);
    } else if (d.type === 'VIMEO_VIDEO_CHANGED') {
      autoSaveAndAdvance(0);
      broadcastState();
    } else if (d.type === 'CLEAR_VIMEO_FRAMES') {
      clearAllFrames();
    } else if (d.type === 'REMOVE_LAST_VIMEO_FRAME') {
      if (capturedFrames.length) {
        const removed = capturedFrames.pop();
        if (!capturedFrames.length) batchFilename = '';
        renderTray(`Removed frame at ${removed.timestamp}`);
      } else {
        broadcastState('No frames to remove');
      }
    } else if (
      d.type === 'REMOVE_VIMEO_FRAME_AT' &&
      Number.isInteger(d.index) &&
      d.index >= 0 &&
      d.index < capturedFrames.length
    ) {
      const [removed] = capturedFrames.splice(d.index, 1);
      if (!capturedFrames.length) batchFilename = '';
      renderTray(`Removed frame #${d.index + 1} (${removed.timestamp})`);
    } else if (d.type === 'TOGGLE_VIMEO_AUTO') {
      toggleAuto();
    } else if (d.type === 'TOGGLE_VIMEO_BUF_SPEED') {
      toggleBufSpeed();
    } else if (d.type === 'CYCLE_VIMEO_AUTO_SENS') {
      cycleAutoSens();
    } else if (d.type === 'CYCLE_VIMEO_SPEED') {
      cycleSpeed();
    } else if (d.type === 'VIMEO_AUTO_ERROR') {
      autoEnabled = false;
      saveAutoState();
      renderTray(d.message || 'Auto-capture unavailable for this video');
    } else if (d.type === 'DOWNLOAD_VIMEO_PDF') {
      downloadPdf();
    } else if (d.type === 'REQUEST_VIMEO_STATE_SYNC') {
      broadcastState();
    }
  });

  ensureUI();
  checkVideoChange();
  if (autoEnabled || playbackSpeed > 1 || autoSens !== 12 || !bufSpeedEnabled) {
    renderTray(autoEnabled ? `Auto-capture active (start at ${AUTO_START_SEC}s · auto-PDF per video)` : undefined);
  }
})();