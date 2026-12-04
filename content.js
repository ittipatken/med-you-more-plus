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

  // =========================================================================
  // VIMEO IFRAME: Muted-Video Tab Guard + Fast Frame Capture + Fullscreen HUD
  // =========================================================================
  if (!isTop) {
    if (!location.hostname.includes('vimeo.com')) return;
    let capturing = false;
    let hiddenAt = 0;
    let fsHud = null;
    let fsFrames = [];
    let fsCollapsed = false;
    let toastTimer = null;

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

    const getTimestamp = () => {
      const tc = document.querySelector('[data-progress-bar-timecode="true"]');
      if (tc?.textContent?.trim()) return tc.textContent.trim();
      const sec = Math.floor(getActiveVideo()?.currentTime || 0);
      const h = Math.floor(sec / 3600);
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      const s = String(sec % 60).padStart(2, '0');
      return h ? `${h}:${m}:${s}` : `${m}:${s}`;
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

    const sendCanvasFrame = (canvas) => {
      window.top.postMessage(
        {
          type: 'VIMEO_FRAME_CAPTURED',
          dataUrl: canvas.toDataURL('image/jpeg', 0.92),
          thumbUrl: makeThumb(canvas),
          width: canvas.width || 1280,
          height: canvas.height || 720,
          timestamp: getTimestamp()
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
        sendCanvasFrame(c);
        if (typeof input !== 'string') URL.revokeObjectURL(url);
      };
      img.src = url;
    };

    const captureDirect = () => {
      const v = getActiveVideo();
      if (!v?.videoWidth) return false;
      try {
        const c = document.createElement('canvas');
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        c.getContext('2d').drawImage(v, 0, 0);
        sendCanvasFrame(c);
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
      if (captureDirect()) return;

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
            // Close leftover menu without toggling video play/pause
            if (document.querySelector('[class*="ContextMenu_module_contextMenu"]')) {
              document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            }
            if (capturing) {
              capturing = false;
              captureDirect();
            }
          }, 90);
        }
      }, 15);
    };

    // --- Fullscreen HUD with Thumbnail Strip inside Vimeo iframe ---
    const ensureFsHud = () => {
      if (fsHud) return fsHud;

      const wrap = document.createElement('div');
      wrap.id = 'medumore-fs-hud';
      wrap.style.cssText =
        'position:fixed;top:16px;right:16px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:6px;font-family:system-ui,-apple-system,sans-serif;pointer-events:auto;transition:opacity 0.2s ease;opacity:0.45;user-select:none;';

      wrap.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px;max-width:364px;background:rgba(24,24,24,0.88);color:#fff;padding:8px 10px;border-radius:10px;border:1px solid rgba(255,255,255,0.16);box-shadow:0 6px 20px rgba(0,0,0,0.5);backdrop-filter:blur(6px);">
          <div style="display:flex;align-items:center;gap:6px;">
            <strong id="mym-fs-count" style="font-size:12px;margin-right:auto;white-space:nowrap;">Frames: 0</strong>
            <button id="mym-fs-toggle" type="button" title="Toggle thumbnails" style="display:none;background:transparent;color:#ccc;border:1px solid rgba(255,255,255,0.18);padding:2px 6px;border-radius:5px;cursor:pointer;font-size:11px;line-height:1.2;">▾</button>
            <button id="mym-fs-cap" type="button" style="background:#2d7dd2;color:#fff;border:none;padding:4px 8px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;white-space:nowrap;">+ Capture (Shift+S)</button>
            <button id="mym-fs-undo" type="button" style="background:#444;color:#fff;border:none;padding:4px 8px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;opacity:0.5;white-space:nowrap;">Undo (X)</button>
            <button id="mym-fs-pdf" type="button" style="background:#648d2f;color:#fff;border:none;padding:4px 8px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;opacity:0.5;white-space:nowrap;">Save PDF</button>
          </div>
          <div id="mym-fs-list" style="display:none;gap:6px;overflow-x:auto;padding-bottom:2px;max-width:342px;"></div>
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
      const capBtn = wrap.querySelector('#mym-fs-cap');
      const undoBtn = wrap.querySelector('#mym-fs-undo');
      const pdfBtn = wrap.querySelector('#mym-fs-pdf');
      const listEl = wrap.querySelector('#mym-fs-list');
      const toastEl = wrap.querySelector('#mym-fs-toast');

      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleBtn.blur();
        fsCollapsed = !fsCollapsed;
        renderFsThumbnails();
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

      pdfBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pdfBtn.blur();
        window.top.postMessage({ type: 'DOWNLOAD_VIMEO_PDF' }, '*');
      });

      fsHud = { wrap, countEl, toggleBtn, undoBtn, pdfBtn, listEl, toastEl };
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
      fsHud.pdfBtn.style.opacity = count ? '1' : '0.5';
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
      } else if (d.type === 'VIMEO_STATE_SYNC') {
        updateFsHud(d.frames, d.toast);
      }
    });

    window.addEventListener('keydown', (e) => {
      if (isTyping(e)) return;
      if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyS') {
        e.preventDefault();
        e.stopImmediatePropagation();
        triggerCapture();
      } else if (!e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyX') {
        e.preventDefault();
        e.stopImmediatePropagation();
        window.top.postMessage({ type: 'REMOVE_LAST_VIMEO_FRAME' }, '*');
      }
    }, true);

    return;
  }

  // =========================================================================
  // TOP WINDOW (medumore.org): Draggable PDF Capture Dock
  // =========================================================================
  const POS_KEY = 'medumore-dock-pos';
  const capturedFrames = [];
  let ui = null;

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
      toast
    });
  };

  const getEpisodeTag = () =>
    parseInt(new URLSearchParams(location.search).get('ep'), 10) + 1 ||
    document.querySelector('[class*="multiVisualLearning_active"] [class*="multiVisualLearning_lessonNumber"]')?.textContent.replace(/\D+/g, '') ||
    'video';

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

  const downloadPdf = () => {
    if (!capturedFrames.length) {
      renderTray('Capture at least 1 frame before saving to PDF!');
      return;
    }
    ui.status.textContent = 'Building PDF...';
    const ep = getEpisodeTag();
    const url = origCreateObjectURL.call(URL, buildPdfFromJpegs(capturedFrames));
    const a = document.createElement('a');
    a.href = url;
    a.download = `ep${ep}_screenshots.pdf`;
    origAnchorClick.call(a);
    URL.revokeObjectURL(url);
    const msg = `Saved ep${ep}_screenshots.pdf!`;
    ui.status.textContent = msg;
    broadcastState(msg);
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
      'position:fixed;bottom:20px;right:20px;width:350px;background:#1e1e1e;color:#fff;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,0.55);font-family:system-ui,-apple-system,sans-serif;z-index:2147483647;padding:12px;display:flex;flex-direction:column;gap:10px;border:1px solid #3a3a3a;user-select:none;touch-action:none;cursor:grab;';

    panel.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
        <span style="color:#777;font-size:13px;line-height:1;" title="Drag to move">⋮⋮</span>
        <strong id="mym-count" style="font-size:13px;flex:1;">Captured Frames (0)</strong>
        <button id="mym-cap" style="background:#2d7dd2;color:#fff;border:none;padding:6px 10px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;">+ Capture (Shift+S)</button>
        <button id="mym-pdf" style="background:#648d2f;color:#fff;border:none;padding:6px 12px;border-radius:6px;cursor:pointer;font-weight:600;font-size:11px;opacity:0.5;">Save to PDF</button>
      </div>
      <div id="mym-status" style="font-size:11px;color:#bbb;">Press Shift+S (or click + Capture) to grab frame, X to remove</div>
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
      pdf: panel.querySelector('#mym-pdf'),
      status: panel.querySelector('#mym-status'),
      list: panel.querySelector('#mym-list')
    };

    panel.querySelector('#mym-cap').onclick = requestCapture;
    ui.pdf.onclick = downloadPdf;
    syncDockHost();
  };

  const renderTray = (msg) => {
    ensureUI();
    if (!ui) return;

    const n = capturedFrames.length;
    ui.count.textContent = `Captured Frames (${n})`;
    ui.pdf.style.opacity = n ? '1' : '0.5';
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

  window.addEventListener('keydown', (e) => {
    if (isTyping(e)) return;
    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyS') {
      e.preventDefault();
      e.stopImmediatePropagation();
      requestCapture();
    } else if (!e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyX') {
      if (capturedFrames.length) {
        const removed = capturedFrames.pop();
        renderTray(`Removed frame at ${removed.timestamp}`);
      }
    }
  }, true);

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d) return;
    if (d.type === 'VIMEO_FRAME_CAPTURED') {
      capturedFrames.push({
        dataUrl: d.dataUrl,
        thumbUrl: d.thumbUrl || d.dataUrl,
        width: d.width,
        height: d.height,
        timestamp: d.timestamp
      });
      renderTray(`Captured frame at ${d.timestamp} (Press X to undo)`);
    } else if (d.type === 'REMOVE_LAST_VIMEO_FRAME') {
      if (capturedFrames.length) {
        const removed = capturedFrames.pop();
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
      renderTray(`Removed frame #${d.index + 1} (${removed.timestamp})`);
    } else if (d.type === 'DOWNLOAD_VIMEO_PDF') {
      downloadPdf();
    } else if (d.type === 'REQUEST_VIMEO_STATE_SYNC') {
      broadcastState();
    }
  });

  ensureUI();
})();