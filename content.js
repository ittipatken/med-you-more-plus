(() => {
  const isTop = window === window.top;
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  const origCreateObjectURL = URL.createObjectURL;

  const isTyping = (e) => {
    const el = e.target;
    const tag = el?.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(el?.isContentEditable);
  };

  // =========================================================================
  // VIMEO IFRAME: Muted-Video Tab Guard + Fast Frame Capture
  // =========================================================================
  if (!isTop) {
    if (!location.hostname.includes('vimeo.com')) return;
    let capturing = false;
    let hiddenAt = 0;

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

    const getTimestamp = () => {
      const tc = document.querySelector('[data-progress-bar-timecode="true"]');
      if (tc?.textContent) return tc.textContent.trim();
      const sec = document.querySelector('video')?.currentTime || 0;
      const m = String((sec / 60) | 0).padStart(2, '0');
      const s = String((sec % 60) | 0).padStart(2, '0');
      return `${m}:${s}`;
    };

    const sendFrame = (dataUrl, width, height) => {
      window.top.postMessage(
        { type: 'VIMEO_FRAME_CAPTURED', dataUrl, width: width || 1280, height: height || 720, timestamp: getTimestamp() },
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
        sendFrame(c.toDataURL('image/jpeg', 0.92), c.width, c.height);
        if (typeof input !== 'string') URL.revokeObjectURL(url);
      };
      img.src = url;
    };

    const captureDirect = () => {
      const v = document.querySelector('video');
      if (!v?.videoWidth) return false;
      try {
        const c = document.createElement('canvas');
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        c.getContext('2d').drawImage(v, 0, 0);
        sendFrame(c.toDataURL('image/jpeg', 0.92), c.width, c.height);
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

      const player = document.querySelector('#player, .vp-video-wrapper, video');
      if (!player) return;
      capturing = true;

      let hide = document.getElementById('vimeo-hide-ctx-style');
      if (!hide && document.head) {
        hide = document.createElement('style');
        hide.id = 'vimeo-hide-ctx-style';
        document.head.appendChild(hide);
      }
      if (hide) hide.textContent = '[class*="ContextMenu_module_contextMenu"]{opacity:0!important;pointer-events:none!important}';

      const r = player.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, view: window, button: 2, buttons: 2, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      player.dispatchEvent(new PointerEvent('pointerdown', opts));
      player.dispatchEvent(new MouseEvent('mousedown', opts));
      player.dispatchEvent(new MouseEvent('contextmenu', opts));

      let tries = 0;
      const poll = setInterval(() => {
        const item = Array.from(document.querySelectorAll('[role="menuitem"], [class*="ContextMenuOption_module_menuItem"]'))
          .find((el) => el.textContent?.toLowerCase().includes('screenshot frame'));
        if (item || ++tries >= 8) {
          clearInterval(poll);
          if (item) item.click();
          setTimeout(() => {
            if (hide) hide.textContent = '';
            player.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            if (capturing) {
              capturing = false;
              captureDirect();
            }
          }, 90);
        }
      }, 15);
    };

    window.addEventListener('message', (e) => {
      if (e.data?.type === 'TRIGGER_VIMEO_SCREENSHOT') triggerCapture();
    });

    window.addEventListener('keydown', (e) => {
      if (isTyping(e)) return;
      if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyS') {
        e.preventDefault();
        e.stopPropagation();
        triggerCapture();
      } else if (!e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyX') {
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

  const requestCapture = () => {
    document.querySelectorAll('iframe[src*="vimeo.com"]').forEach((f) => {
      f.contentWindow?.postMessage({ type: 'TRIGGER_VIMEO_SCREENSHOT' }, '*');
    });
  };

  const getEpisodeTag = () => {
    const q = new URLSearchParams(location.search).get('ep');
    if (q) return q;
    const num = document.querySelector('[class*="multiVisualLearning_active"] [class*="multiVisualLearning_lessonNumber"]');
    return num ? num.textContent.replace(/\D+/g, '') || 'video' : 'video';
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
    ui.status.textContent = `Saved ep${ep}_screenshots.pdf!`;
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

    // Restore last dragged position if saved
    try {
      const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        clampAndMove(panel, saved.x, saved.y);
      }
    } catch {}

    // Pointer-capture drag logic (works smoothly over Vimeo iframes)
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
  };

  const renderTray = (msg) => {
    ensureUI();
    if (!ui) return;

    const n = capturedFrames.length;
    ui.count.textContent = `Captured Frames (${n})`;
    ui.pdf.style.opacity = n ? '1' : '0.5';
    if (msg) ui.status.textContent = msg;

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
      img.src = frame.dataUrl;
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

    // Keep dock inside viewport if expanding the tray pushes it past the bottom edge
    if (ui.panel.style.left && ui.panel.style.top) {
      const r = ui.panel.getBoundingClientRect();
      clampAndMove(ui.panel, r.left, r.top);
    }
  };

  window.addEventListener('keydown', (e) => {
    if (isTyping(e)) return;
    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyS') {
      e.preventDefault();
      e.stopPropagation();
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
      capturedFrames.push({ dataUrl: d.dataUrl, width: d.width, height: d.height, timestamp: d.timestamp });
      renderTray(`Captured frame at ${d.timestamp} (Press X to undo)`);
    } else if (d.type === 'REMOVE_LAST_VIMEO_FRAME' && capturedFrames.length) {
      const removed = capturedFrames.pop();
      renderTray(`Removed frame at ${removed.timestamp}`);
    }
  });

  ensureUI();
})();