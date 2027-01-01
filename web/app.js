/* pocketpad phone client — full-screen trackpad, dictation bridge. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'pocketpad.token';
  const SETTINGS_KEY = 'pocketpad.settings';

  // ------------------------------------------------------------ pairing token
  const url = new URL(location.href);
  const urlToken = url.searchParams.get('t');
  if (urlToken) {
    localStorage.setItem(TOKEN_KEY, urlToken);
    url.searchParams.delete('t');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  const token = localStorage.getItem(TOKEN_KEY) || '';

  // Track the visual viewport so the input panel stays above the on-screen keyboard (iOS / Android).
  const vv = window.visualViewport;
  let kbPeak = 0;
  let panelHideTimer = 0;
  let panelAnim = null;
  let closingPanel = false;
  let fileBusy = false;
  let pickPending = false;
  let imageViewerOpen = false;
  let panelButtonPressUntil = 0;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const isStandalone = navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  document.documentElement.classList.toggle('ios-browser', isIOS && !isStandalone);

  // 禁缩放的监听器已提前在 index.html <head> 内联脚本注册，这里只负责在
  // WebSocket 连上后把诊断样本发给调试环（/debug），不影响界面。
  let zoomDebugSent = false;
  function sendZoomDebug() {
    if (zoomDebugSent || !ws || ws.readyState !== 1) return;
    zoomDebugSent = true;
    try {
      ws.send(JSON.stringify({
        type: 'debug',
        event: 'zoom',
        samples: window.__ppZoomSamples || [],
        scaleNow: vv ? vv.scale : null,
        iw: innerWidth,
        ih: innerHeight,
        dpr: devicePixelRatio,
        sw: screen.width,
        sh: screen.height,
        ua: navigator.userAgent.slice(0, 120)
      }));
    } catch (_) {}
  }

  function syncViewport() {
    const root = document.documentElement;
    if (!vv) {
      root.style.setProperty('--kb-offset', '0px');
      return;
    }
    // Keep geometry frozen while the panel's close animation plays.
    if (closingPanel) return;
    // While the native file picker is open (or an upload is in flight) iOS
    // dismisses the keyboard and expands the visual viewport. Freeze the
    // keyboard-up geometry so the input panel stays put instead of sliding
    // down behind the floating system sheet.
    if (pickPending || fileBusy || imageViewerOpen) return;
    // Distance from the layout viewport bottom to the keyboard's top edge.
    const kbOffset = Math.max(0, window.innerHeight - (vv.offsetTop + vv.height));
    const kbOpen = kbOffset > 60;
    if (kbOpen) kbPeak = Math.max(kbPeak, kbOffset);
    const wasOpen = document.body.classList.contains('keyboard-open');
    // Close as soon as the keyboard starts retracting (or focus leaves the draft).
    const kbClosing = wasOpen && (!kbOpen || kbOffset < kbPeak - 24);
    // While the iOS file picker / upload owns the field, the keyboard may drop;
    // keep the panel open and simply pin it to the bottom until focus returns.
    if (kbClosing && !(pickPending || fileBusy)) {
      kbPeak = 0;
      const panel = $('input-panel');
      if (panel && !panel.classList.contains('hidden')) {
        closeInputPanel(true);
        return;
      }
      document.body.classList.remove('keyboard-open');
      root.style.setProperty('--kb-offset', '0px');
      root.style.setProperty('--vv-height', `${Math.round(window.innerHeight)}px`);
      return;
    }
    root.style.setProperty('--kb-offset', `${Math.round(kbOffset)}px`);
    root.style.setProperty('--vv-height', `${Math.round(vv.height)}px`);
    document.body.classList.toggle('keyboard-open', kbOpen);
    if (!kbOpen) kbPeak = 0;
  }
  if (vv) {
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
  }
  window.addEventListener('resize', syncViewport);
  syncViewport();

  // ---------------------------------------------------------------- settings
  const MAX_SHORTCUTS = 12;
  const DEFAULT_SHORTCUTS = [
    { id: 'copy', label: '复制', combo: 'cmd+c', double: false },
    { id: 'paste', label: '粘贴', combo: 'cmd+v', double: false },
    { id: 'cut', label: '剪切', combo: 'cmd+x', double: false },
    { id: 'selectall', label: '全选', combo: 'cmd+a', double: false },
  ];
  const DEFAULTS = {
    touchSens: 4.0,
    scrollSens: 1.0,
    scrollInvert: false,
    enterAfterSend: true,
    autoOpenInput: true,
    showShortcuts: true,
    shortcuts: DEFAULT_SHORTCUTS,
  };
  const settings = { ...DEFAULTS };
  try {
    Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
  } catch (_) {}
  function normalizeShortcut(sc, i) {
    const legacyLabels = { '快捷键一': '快捷键1', '快捷键二': '快捷键2', '快捷键三': '快捷键3', '快捷键四': '快捷键4', '快捷键五': '快捷键5', '快捷键六': '快捷键6', '快捷键七': '快捷键7', '快捷键八': '快捷键8' };
    let label = typeof sc?.label === 'string' && sc.label.trim() ? sc.label.trim() : `快捷键${i + 1}`;
    if (legacyLabels[label]) label = legacyLabels[label];
    return {
      id: typeof sc?.id === 'string' && sc.id ? sc.id : `s${i + 1}`,
      label: label.slice(0, 12),
      combo: typeof sc?.combo === 'string' ? sc.combo : '',
      double: !!sc?.double,
    };
  }
  let shortcutsMigrated = false;
  if (!Array.isArray(settings.shortcuts) || settings.shortcuts.length === 0) {
    settings.shortcuts = DEFAULT_SHORTCUTS.map((item) => ({ ...item }));
  } else {
    settings.shortcuts = settings.shortcuts.slice(0, MAX_SHORTCUTS).map(normalizeShortcut);
    // Old versions seeded two empty "快捷键1/2" placeholders.  Replace those
    // untouched placeholders with our useful presets (copy/paste/...), while
    // keeping any shortcuts the user actually configured.
    const legacyPlaceholders = settings.shortcuts.every(
      (sc) => !sc.combo && /^快捷键\d+$/.test(sc.label)
    );
    if (legacyPlaceholders) {
      settings.shortcuts = DEFAULT_SHORTCUTS.map((item) => ({ ...item }));
      shortcutsMigrated = true;
    } else {
      // Earlier preset set included undo; drop it for users who still have the
      // untouched preset while keeping any shortcut they customised themselves.
      const before = settings.shortcuts.length;
      settings.shortcuts = settings.shortcuts.filter(
        (sc) => !(sc.id === 'undo' && sc.label === '撤销' && sc.combo === 'cmd+z' && !sc.double)
      );
      if (settings.shortcuts.length !== before) shortcutsMigrated = true;
    }
  }
  if (settings.shortcuts.length === 0) {
    settings.shortcuts = DEFAULT_SHORTCUTS.map((item) => ({ ...item }));
    shortcutsMigrated = true;
  }
  const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  if (shortcutsMigrated) saveSettings();

  // ------------------------------------------------------------- WebSocket
  let ws = null;
  let wsReady = false;
  let retryMs = 400;
  let failCount = 0;
  let reconnectTimer = 0;
  let lastPong = 0;
  let probeSeq = 0;

  function setConnected(on) {
    wsReady = on;
    $('status-dot').classList.toggle('on', on);
    $('conn-label').textContent = on ? '已连接' : '未连接';
  }

  function showPairWarning() {
    $('pair-warning').classList.remove('hidden');
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    const delay = retryMs;
    retryMs = Math.min(retryMs * 1.6, 4000);
    reconnectTimer = setTimeout(() => connect(), delay);
  }

  function connect(force = false) {
    if (!token) {
      showPairWarning();
      $('conn-label').textContent = '未配对';
      return;
    }
    if (!force && ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    if (ws) {
      const old = ws;
      ws = null;
      old.onopen = old.onclose = old.onerror = old.onmessage = null;
      try { old.close(); } catch (_) {}
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const sock = new WebSocket(`${proto}://${location.host}/ws?t=${encodeURIComponent(token)}`);
    ws = sock;
    sock.onopen = () => {
      if (sock !== ws) { try { sock.close(); } catch (_) {} return; }
      retryMs = 400;
      failCount = 0;
      lastPong = Date.now();
      setConnected(true);
      $('pair-warning').classList.add('hidden');
      send({ type: 'ping', t: Date.now() });
      setTimeout(sendZoomDebug, 1100);
      if (!inputPanel.classList.contains('hidden')) requestLivePull();
    };
    sock.onclose = () => {
      if (sock !== ws) return;
      ws = null;
      setMouseHeld(false, { silent: true });
      setConnected(false);
      failCount += 1;
      if (failCount >= 4) showPairWarning();
      scheduleReconnect();
    };
    sock.onerror = () => {
      if (sock === ws) {
        try { sock.close(); } catch (_) {}
      }
    };
    sock.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'pong') lastPong = Date.now();
        if (m.type === 'live_state') handleLiveState(m);
        if (m.type === 'clear_attachments_result') {
          const cb = pendingClearAttach.get(m.reply);
          if (cb) {
            pendingClearAttach.delete(m.reply);
            cb(m);
          }
        }
        // Release state is maintained locally; server releases on disconnect.
        if (m.type === 'focus_input' && settings.autoOpenInput) {
          if (inputPanel.classList.contains('hidden')) {
            openInputPanel();
            focusDraft();
          }
        }
        if (m.type === 'focus_blur') {
          if (!inputPanel.classList.contains('hidden')) closeInputPanel(true);
        }
      } catch (_) {}
    };
  }

  // iOS suspends backgrounded pages and can leave a dead WebSocket behind.
  // When the PWA returns to the foreground, probe the socket and reconnect.
  function ensureConnected() {
    if (!token) return;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      connect(true);
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    const seq = ++probeSeq;
    const before = lastPong;
    send({ type: 'ping', t: Date.now() });
    setTimeout(() => {
      if (seq !== probeSeq) return;
      if (!ws || ws.readyState !== WebSocket.OPEN || lastPong <= before) {
        connect(true);
      }
    }, 1800);
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  // --------------------------------------------------- per-frame delta batch
  let moveX = 0, moveY = 0;
  let scrollAccX = 0, scrollAccY = 0;
  const momentum = { x: 0, y: 0, active: false };

  function queueMove(dx, dy) {
    moveX += dx;
    moveY += dy;
  }

  function stopMomentum() {
    momentum.active = false;
    momentum.x = 0;
    momentum.y = 0;
  }

  function frame() {
    if (moveX || moveY) {
      const ix = Math.round(moveX);
      const iy = Math.round(moveY);
      if (ix || iy) {
        send({ type: 'move', dx: ix, dy: iy });
        moveX -= ix;
        moveY -= iy;
      }
    }
    if (momentum.active) {
      scrollAccX += momentum.x;
      scrollAccY += momentum.y;
      momentum.x *= 0.94;
      momentum.y *= 0.94;
      if (Math.hypot(momentum.x, momentum.y) < 0.15) stopMomentum();
    }
    if (Math.abs(scrollAccX) >= 1 || Math.abs(scrollAccY) >= 1) {
      const sx = Math.round(scrollAccX);
      const sy = Math.round(scrollAccY);
      if (sx || sy) {
        send({ type: 'scroll', dx: sx, dy: sy });
        scrollAccX -= sx;
        scrollAccY -= sy;
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ----------------------------------------------------------------- wake lock
  let wakeLock = null;
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && (!wakeLock || wakeLock.released)) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (_) {}
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      keepAwake();
      ensureConnected();
    }
  });
  window.addEventListener('online', () => ensureConnected());
  window.addEventListener('pageshow', () => ensureConnected());

  // ------------------------------------------------------------------ touchpad
  const pad = $('touchpad');
  const pointers = new Map();
  let mode = 'idle'; // idle | single | two | multi | done
  let dragActive = false;
  let mouseHeld = false;
  let longPressTimer = 0;
  let longPressFired = false;
  let singleStart = null;
  let singleMoved = 0;
  let tapCount = 1;
  let pendingDrag = false;
  // A double-tap-drag must be deliberate: the second touch has to rest briefly
  // before travelling far enough, otherwise a quick point-then-move turns into
  // an accidental click-drag.
  const TAP_DRAG_HOLD_MS = 140;
  const TAP_DRAG_DIST = 10;
  let twoState = null;
  let multiState = null;
  let lastTap = { time: 0, x: 0, y: 0 };

  const buzz = () => { try { navigator.vibrate && navigator.vibrate(8); } catch (_) {} };

  // ------------------------------------------------------------------ touch trails
  const trailCanvas = $('pad-trail');
  const trailCtx = trailCanvas.getContext('2d');
  const TRAIL_PALETTE = [
    { hue: 196, sat: 86, light: 78 }, // 冰川蓝
    { hue: 254, sat: 74, light: 81 }, // 雾紫
    { hue: 168, sat: 62, light: 74 }, // 薄荷
    { hue: 326, sat: 68, light: 82 }, // 樱粉
    { hue: 42, sat: 72, light: 80 },  // 香槟
  ];
  const TRAIL_LIFE = 520;
  const TRAIL_SPACING = 5;
  const trailStrokes = [];
  const trailRipples = [];
  const trailActive = new Map();
  let trailRaf = 0;
  let trailW = 0;
  let trailH = 0;
  let trailDpr = 1;

  function trailColor(p, alpha = 1, light = p.light, sat = p.sat) {
    const a = Math.max(0, Math.min(1, alpha)).toFixed(3);
    return `hsla(${p.hue}, ${sat}%, ${Math.min(96, light)}%, ${a})`;
  }

  function resizeTrailCanvas() {
    const rect = pad.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const changed = w !== trailW || h !== trailH;
    if (!changed && dpr === trailDpr) return;
    trailW = w;
    trailH = h;
    trailDpr = dpr;
    trailCanvas.width = Math.round(w * dpr);
    trailCanvas.height = Math.round(h * dpr);
    if (changed) {
      trailStrokes.length = 0;
      trailRipples.length = 0;
      trailActive.clear();
    }
  }

  function trailPoint(e, rect = pad.getBoundingClientRect()) {
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function scheduleTrail() {
    if (!trailRaf) trailRaf = requestAnimationFrame(trailFrame);
  }

  function spawnRipple(x, y, palette, opts = {}) {
    trailRipples.push({
      x, y, palette,
      start: opts.start ?? performance.now(),
      life: opts.life ?? 480,
      r0: opts.r0 ?? 5,
      r1: opts.r1 ?? 40,
      width: opts.width ?? 1.3,
      alpha: opts.alpha ?? 0.7,
      flash: opts.flash ?? 0,
    });
    scheduleTrail();
  }

  function startTrail(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    resizeTrailCanvas();
    const now = performance.now();
    const { x, y } = trailPoint(e);
    const used = new Set();
    for (const stroke of trailStrokes) {
      if (stroke.active) used.add(stroke.palette);
    }
    let palette = TRAIL_PALETTE.find((p) => !used.has(p));
    if (!palette) palette = TRAIL_PALETTE[trailStrokes.length % TRAIL_PALETTE.length];
    const stroke = {
      palette,
      points: [{ x, y, t: now }],
      active: true,
      x, y,
      lastX: x, lastY: y, lastT: now,
      downX: x, downY: y, downT: now,
      moved: false,
    };
    trailStrokes.push(stroke);
    trailActive.set(e.pointerId, stroke);
    // A barely-there press ring, so a touch registers visually before it moves.
    spawnRipple(x, y, palette, { life: 280, r0: 3, r1: 20, width: 1.0, alpha: 0.32 });
  }

  function pushTrailPoint(stroke, x, y, now) {
    const dx = x - stroke.lastX;
    const dy = y - stroke.lastY;
    const dist = Math.hypot(dx, dy);
    if (dist < TRAIL_SPACING) return;
    const steps = Math.min(24, Math.ceil(dist / TRAIL_SPACING));
    for (let i = 1; i <= steps; i++) {
      const f = i / steps;
      stroke.points.push({
        x: stroke.lastX + dx * f,
        y: stroke.lastY + dy * f,
        t: now,
      });
    }
    stroke.lastX = x;
    stroke.lastY = y;
    stroke.lastT = now;
  }

  function moveTrail(e) {
    const stroke = trailActive.get(e.pointerId);
    if (!stroke) return;
    const now = performance.now();
    const rect = pad.getBoundingClientRect();
    const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
    const events = coalesced && coalesced.length ? coalesced : [e];
    for (const ev of events) {
      const { x, y } = trailPoint(ev, rect);
      const downDx = x - stroke.downX;
      const downDy = y - stroke.downY;
      if (!stroke.moved && downDx * downDx + downDy * downDy > 144) stroke.moved = true;
      stroke.x = x;
      stroke.y = y;
      pushTrailPoint(stroke, x, y, now);
    }
    scheduleTrail();
  }

  function endTrail(e, cancelled = false) {
    const stroke = trailActive.get(e.pointerId);
    if (!stroke) return;
    trailActive.delete(e.pointerId);
    const now = performance.now();
    if (!cancelled) {
      const { x, y } = trailPoint(e);
      if (Math.hypot(x - stroke.lastX, y - stroke.lastY) > 0.4) {
        stroke.points.push({ x, y, t: now });
      }
      stroke.x = x;
      stroke.y = y;
      if (!stroke.moved && now - stroke.downT < 550) {
        // Tap: fine expanding rings with a soft center bloom.
        spawnRipple(x, y, stroke.palette, {
          life: 560, r0: 5, r1: 46, width: 1.35, alpha: 0.78, flash: 24,
        });
        spawnRipple(x, y, stroke.palette, {
          start: now + 70, life: 560, r0: 4, r1: 30, width: 0.95, alpha: 0.36,
        });
        spawnRipple(x, y, stroke.palette, {
          start: now + 130, life: 620, r0: 3, r1: 18, width: 0.8, alpha: 0.22,
        });
      } else if (!stroke.moved) {
        spawnRipple(x, y, stroke.palette, {
          life: 420, r0: 4, r1: 30, width: 1.1, alpha: 0.46,
        });
      }
    }
    stroke.active = false;
    scheduleTrail();
  }

  function smoothTrailPoints(input, radius = 4) {
    const n = input.length;
    if (n < radius * 2 + 1) return input;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const r = Math.min(radius, i, n - 1 - i);
      if (r <= 0) {
        out[i] = input[i];
        continue;
      }
      let sx = 0, sy = 0, sw = 0;
      for (let j = -r; j <= r; j++) {
        const w = r + 1 - Math.abs(j);
        const pt = input[i + j];
        sx += pt.x * w;
        sy += pt.y * w;
        sw += w;
      }
      out[i] = { x: sx / sw, y: sy / sw, t: input[i].t };
    }
    return out;
  }

  function traceSmoothPath(pts) {
    trailCtx.beginPath();
    trailCtx.moveTo(pts[0].x, pts[0].y);
    if (pts.length === 2) {
      trailCtx.lineTo(pts[1].x, pts[1].y);
      return;
    }
    // Catmull-Rom spline (converted to cubic Beziers), smooth through every point.
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] || p2;
      trailCtx.bezierCurveTo(
        p1.x + (p2.x - p0.x) / 6,
        p1.y + (p2.y - p0.y) / 6,
        p2.x - (p3.x - p1.x) / 6,
        p2.y - (p3.y - p1.y) / 6,
        p2.x,
        p2.y,
      );
    }
  }

  function drawTrailLine(pts, palette, overall) {
    if (pts.length < 2 || overall <= 0) return;
    const smoothed = smoothTrailPoints(pts, 4);
    const a = smoothed[0];
    const b = smoothed[smoothed.length - 1];
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    traceSmoothPath(smoothed);
    trailCtx.lineCap = 'round';
    trailCtx.lineJoin = 'round';

    // Layered soft glow: wide aura, colored ribbon, bright inner ribbon, white core.
    const layers = [
      { width: 22, sat: palette.sat * 0.8, light: palette.light - 4, alpha: 0.14 },
      { width: 11, sat: palette.sat, light: palette.light, alpha: 0.34 },
      { width: 5.2, sat: palette.sat * 0.65, light: palette.light + 8, alpha: 0.42 },
      { width: 2.0, sat: palette.sat * 0.25, light: 95, alpha: 0.88 },
    ];
    const stops = [[0, 0], [0.28, 0.1], [0.58, 0.32], [0.82, 0.66], [1, 1]];
    for (const layer of layers) {
      if (dist > 1.5) {
        const g = trailCtx.createLinearGradient(a.x, a.y, b.x, b.y);
        for (const [stop, factor] of stops) {
          g.addColorStop(stop, trailColor(palette, layer.alpha * factor * overall, layer.light, layer.sat));
        }
        trailCtx.strokeStyle = g;
      } else {
        trailCtx.strokeStyle = trailColor(palette, layer.alpha * 0.42 * overall, layer.light, layer.sat);
      }
      trailCtx.lineWidth = layer.width;
      trailCtx.stroke();
    }
  }

  function drawTrailTip(x, y, palette, now) {
    const pulse = 0.5 + 0.5 * Math.sin(now / 260);
    const r = 16 + pulse * 1.6;
    const g = trailCtx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, trailColor(palette, 0.9, 94, palette.sat * 0.35));
    g.addColorStop(0.18, trailColor(palette, 0.5, palette.light + 4));
    g.addColorStop(0.46, trailColor(palette, 0.13, palette.light));
    g.addColorStop(1, trailColor(palette, 0));
    trailCtx.fillStyle = g;
    trailCtx.beginPath();
    trailCtx.arc(x, y, r, 0, Math.PI * 2);
    trailCtx.fill();

    trailCtx.fillStyle = 'rgba(255,255,255,.92)';
    trailCtx.beginPath();
    trailCtx.arc(x, y, 2.1 + pulse * 0.25, 0, Math.PI * 2);
    trailCtx.fill();

    trailCtx.strokeStyle = trailColor(palette, 0.24, 92, palette.sat * 0.3);
    trailCtx.lineWidth = 0.8;
    trailCtx.beginPath();
    trailCtx.arc(x, y, 5.2 + pulse * 0.4, 0, Math.PI * 2);
    trailCtx.stroke();
  }

  function trailFrame(now) {
    trailRaf = 0;
    if (!trailW || !trailH) resizeTrailCanvas();
    trailCtx.setTransform(trailDpr, 0, 0, trailDpr, 0, 0);
    trailCtx.clearRect(0, 0, trailW, trailH);
    trailCtx.globalCompositeOperation = 'source-over';
    trailCtx.globalAlpha = 1;
    let alive = false;

    for (let i = trailStrokes.length - 1; i >= 0; i--) {
      const stroke = trailStrokes[i];
      let cut = 0;
      while (cut < stroke.points.length && now - stroke.points[cut].t > TRAIL_LIFE) cut++;
      if (cut) stroke.points.splice(0, cut);

      let pts = stroke.points;
      if (stroke.active) {
        alive = true;
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(stroke.x - last.x, stroke.y - last.y) > 0.4) {
          pts = pts.concat({ x: stroke.x, y: stroke.y, t: now });
        }
        drawTrailLine(pts, stroke.palette, 1);
        drawTrailTip(stroke.x, stroke.y, stroke.palette, now);
      } else if (pts.length) {
        alive = true;
        const last = pts[pts.length - 1];
        const fade = Math.pow(Math.max(0, 1 - (now - last.t) / TRAIL_LIFE), 1.25);
        drawTrailLine(pts, stroke.palette, fade);
      }
      if (!stroke.active && !pts.length) trailStrokes.splice(i, 1);
    }

    for (let i = trailRipples.length - 1; i >= 0; i--) {
      const r = trailRipples[i];
      const elapsed = now - r.start;
      if (elapsed < 0) { alive = true; continue; }
      const k = elapsed / r.life;
      if (k >= 1) { trailRipples.splice(i, 1); continue; }
      alive = true;
      const ease = 1 - Math.pow(1 - k, 3);
      const radius = r.r0 + (r.r1 - r.r0) * ease;
      const alpha = r.alpha * Math.pow(1 - k, 1.8);
      const p = r.palette;

      trailCtx.strokeStyle = trailColor(p, alpha * 0.16, p.light);
      trailCtx.lineWidth = r.width * 4.5;
      trailCtx.beginPath();
      trailCtx.arc(r.x, r.y, radius, 0, Math.PI * 2);
      trailCtx.stroke();

      trailCtx.strokeStyle = trailColor(p, alpha * 0.9, Math.min(94, p.light + 8));
      trailCtx.lineWidth = r.width;
      trailCtx.beginPath();
      trailCtx.arc(r.x, r.y, radius, 0, Math.PI * 2);
      trailCtx.stroke();

      if (r.flash) {
        const fk = Math.max(0, 1 - k * 2.4);
        if (fk > 0) {
          const fr = r.flash * (0.45 + 0.55 * (1 - k));
          const fg = trailCtx.createRadialGradient(r.x, r.y, 0, r.x, r.y, fr);
          fg.addColorStop(0, trailColor(p, alpha * 0.75 * fk, 96, 30));
          fg.addColorStop(0.35, trailColor(p, alpha * 0.25 * fk));
          fg.addColorStop(1, trailColor(p, 0));
          trailCtx.fillStyle = fg;
          trailCtx.beginPath();
          trailCtx.arc(r.x, r.y, fr, 0, Math.PI * 2);
          trailCtx.fill();
        }
      }
    }

    if (alive) scheduleTrail();
  }

  pad.addEventListener('pointerdown', startTrail, { passive: true });
  pad.addEventListener('pointermove', moveTrail, { passive: true });
  pad.addEventListener('pointerup', (e) => endTrail(e, false), { passive: true });
  pad.addEventListener('pointercancel', (e) => endTrail(e, true), { passive: true });
  if (window.ResizeObserver) {
    new ResizeObserver(() => {
      resizeTrailCanvas();
      scheduleTrail();
    }).observe(pad);
  } else {
    window.addEventListener('resize', () => {
      resizeTrailCanvas();
      scheduleTrail();
    });
  }
  resizeTrailCanvas();

  function centroid() {
    let x = 0, y = 0;
    for (const p of pointers.values()) { x += p.x; y += p.y; }
    const n = pointers.size || 1;
    return { x: x / n, y: y / n };
  }

  function spread() {
    if (pointers.size < 2) return 0;
    const arr = [...pointers.values()];
    return Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y);
  }

  function spreadFromCentroid() {
    if (pointers.size < 2) return 0;
    const c = centroid();
    let total = 0;
    for (const p of pointers.values()) total += Math.hypot(p.x - c.x, p.y - c.y);
    return total / pointers.size;
  }

  function blurEditable() {
    const el = document.activeElement;
    if (el && el !== document.body && typeof el.blur === 'function') {
      try { el.blur(); } catch (_) {}
    }
  }

  // iOS Safari treats a 3-finger swipe as system Undo/Redo. Blur any focused
  // text field as soon as a multi-finger touch begins so that gesture has no
  // editable target and the 撤销/重做 banner does not appear over the pad.
  window.addEventListener('touchstart', (e) => {
    if (e.touches.length >= 3) blurEditable();
  }, { capture: true, passive: true });
  document.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
      e.preventDefault();
      blurEditable();
    }
  }, true);

  function beginDrag() {
    if (mouseHeld) return;
    dragActive = true;
    longPressFired = true;
    send({ type: 'down', button: 'left' });
    pad.classList.add('dragging');
    buzz();
  }

  function endDrag() {
    if (!dragActive) return;
    dragActive = false;
    send({ type: 'up', button: 'left' });
    pad.classList.remove('dragging');
  }

  function resetTouch() {
    clearTimeout(longPressTimer);
    mode = 'idle';
    singleStart = null;
    singleMoved = 0;
    twoState = null;
    multiState = null;
    longPressFired = false;
    pendingDrag = false;
  }

  function rightClick(e) {
    if (dragActive) endDrag();
    if (mouseHeld) return;
    send({ type: 'click', button: 'right' });
    buzz();
  }

  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try { pad.setPointerCapture(e.pointerId); } catch (_) {}
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    keepAwake();
    stopMomentum();
    const now = performance.now();
    send({ type: 'debug', ev: 'down', n: pointers.size });

    if (pointers.size === 1) {
      mode = 'single';
      singleStart = { x: e.clientX, y: e.clientY, time: now };
      singleMoved = 0;
      longPressFired = false;
      // Second quick tap turns into double-click (if lifted) or tap-drag (if moved).
      const isSecondTap =
        !mouseHeld &&
        now - lastTap.time < 400 &&
        Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 48;
      tapCount = isSecondTap ? 2 : 1;
      pendingDrag = isSecondTap;
      clearTimeout(longPressTimer);
      if (!isSecondTap && !mouseHeld) {
        longPressTimer = setTimeout(() => {
          if (mode === 'single' && pointers.size === 1 && !longPressFired && !dragActive && singleMoved < 12) {
            longPressFired = true;
            rightClick(e);
          }
        }, 650);
      }
    } else if (pointers.size === 2) {
      clearTimeout(longPressTimer);
      pendingDrag = false;
      endDrag();
      mode = 'two';
      const c = centroid();
      const sp0 = spread();
      const starts = new Map();
      for (const [id, pt] of pointers) starts.set(id, { x: pt.x, y: pt.y });
      twoState = {
        startTime: now,
        startX: c.x, startY: c.y,
        startSpread: sp0,
        starts,
        lastX: c.x, lastY: c.y, lastT: now,
        moved: 0, zoomAcc: 0, zoomDir: 0,
        lastSpread: sp0,
        gesture: null, // locked per gesture: 'scroll' | 'zoom'
        vx: 0, vy: 0,
      };
    } else {
      clearTimeout(longPressTimer);
      pendingDrag = false;
      endDrag();
      blurEditable();
      // Keep an in-progress swipe intact if another finger lands mid-gesture.
      if (!(mode === 'multi' && multiState && (multiState.active || multiState.fired))) {
        mode = 'multi';
        const c = centroid();
        multiState = {
          sx: c.x, sy: c.y, startTime: now, fired: false,
          axis: null, active: false, progress: 0, lastSent: 0,
          pxPerSpace: Math.max(100, Math.min(170, window.innerWidth * 0.32)),
          lastX: c.x, lastY: c.y, lastT: now, vx: 0, vy: 0,
          spread0: spreadFromCentroid(), pinchFired: false, pinchArmed: false,
          pinchDir: null,
        };
      }
    }
  });

  pad.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    e.preventDefault();
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;

    if (mode === 'single' && pointers.size === 1) {
      if (singleStart) {
        const dist = Math.hypot(e.clientX - singleStart.x, e.clientY - singleStart.y);
        singleMoved = Math.max(singleMoved, dist);
      } else {
        singleMoved += Math.hypot(dx, dy);
      }
      if (pendingDrag && !dragActive && singleMoved > TAP_DRAG_DIST) {
        const held = singleStart ? performance.now() - singleStart.time : 0;
        pendingDrag = false;
        if (held >= TAP_DRAG_HOLD_MS) {
          // second tap rested long enough and moved → drag
          beginDrag();
        }
        // otherwise: quick second tap that slides → plain cursor movement
      }
      if (dragActive) {
        queueMove(dx * settings.touchSens * 1.15, dy * settings.touchSens * 1.15);
      } else if (singleMoved > 12) {
        clearTimeout(longPressTimer);
        queueMove(dx * settings.touchSens, dy * settings.touchSens);
      }
      return;
    }

    if (mode === 'two' && pointers.size === 2 && twoState) {
      const c = centroid();
      const now = performance.now();
      const ddx = c.x - twoState.lastX;
      const ddy = c.y - twoState.lastY;
      const dt = Math.max(now - twoState.lastT, 4);
      const moved = Math.hypot(ddx, ddy);
      twoState.moved = Math.max(twoState.moved, 0) + moved;

      const inv = settings.scrollInvert ? -1 : 1;
      const sens = Number(settings.scrollSens) || 1;
      const sp = spread();

      // Classify once per two-finger gesture. Scrolling moves both fingers
      // in the same direction; pinching moves them in opposite directions.
      // Locking the mode prevents vertical scrolling from ever flipping zoom.
      if (!twoState.gesture) {
        const disp = [];
        for (const [id, pt] of pointers) {
          const st = twoState.starts.get(id);
          if (st) disp.push([pt.x - st.x, pt.y - st.y]);
        }
        let n1 = 0, n2 = 0, n1n2 = 0, sameDir = false, opposite = false;
        if (disp.length === 2) {
          const [ax, ay] = disp[0];
          const [bx, by] = disp[1];
          n1 = Math.hypot(ax, ay);
          n2 = Math.hypot(bx, by);
          n1n2 = n1 * n2;
          if (n1 >= 3 && n2 >= 3 && n1n2 > 0) {
            const cos = (ax * bx + ay * by) / n1n2;
            sameDir = cos > 0;
            opposite = cos < -0.35;
          }
        }
        const centerTravel = Math.hypot(
          c.x - twoState.startX, c.y - twoState.startY
        );
        const spreadAbs = Math.abs(sp - twoState.startSpread);
        const elapsed = now - twoState.startTime;
        if (spreadAbs >= 10 && opposite && spreadAbs >= centerTravel * 0.9) {
          // Keep lastSpread at the gesture start so the first pinch motion is
          // applied smoothly rather than discarded during classification.
          twoState.gesture = 'zoom';
        } else if (centerTravel >= 8 && sameDir && centerTravel >= spreadAbs * 0.6) {
          twoState.gesture = 'scroll';
        } else if (centerTravel >= 14 && n1 >= 3 && n2 >= 3 && !opposite) {
          twoState.gesture = 'scroll';
        } else if (
          spreadAbs >= 22 && !sameDir && spreadAbs >= centerTravel * 1.5 && elapsed >= 60
        ) {
          twoState.gesture = 'zoom';
          twoState.lastSpread = sp;
        }
      }

      if (twoState.gesture === 'zoom') {
        // Pinch: continuous spread delta drives native smooth Accessibility
        // screen zoom. A deadband + same-direction requirement keeps resting
        // finger jitter from accumulating into unwanted zoom.
        const dSpread = sp - twoState.lastSpread;
        twoState.lastSpread = sp;
        const ZOOM_DEADBAND = 1.5;
        if (Math.abs(dSpread) > ZOOM_DEADBAND) {
          const dir = dSpread > 0 ? 1 : -1;
          if (twoState.zoomDir !== dir) {
            twoState.zoomDir = dir;
            twoState.zoomAcc = 0;
          }
          twoState.zoomAcc += dSpread - dir * ZOOM_DEADBAND;
          const z = Math.trunc(twoState.zoomAcc);
          if (z !== 0) {
            twoState.zoomAcc -= z;
            send({ type: 'zoom', dy: z });
          }
        } else {
          twoState.zoomDir = 0;
          twoState.zoomAcc = 0;
        }
      } else if (twoState.gesture === 'scroll' && twoState.moved > 6 && moved > 0) {
        // Scroll: finger movement moves the content in the same direction.
        const sx = -ddx * sens * inv;
        const sy = -ddy * sens * inv;
        scrollAccX += sx;
        scrollAccY += sy;
        twoState.vx = 0.6 * twoState.vx + 0.4 * (sx / dt);
        twoState.vy = 0.6 * twoState.vy + 0.4 * (sy / dt);
      }
      twoState.lastX = c.x;
      twoState.lastY = c.y;
      twoState.lastT = now;
      return;
    }

    if (mode === 'multi' && pointers.size >= 3 && multiState) {
      const c = centroid();
      const now = performance.now();
      const mx = c.x - multiState.sx;
      const my = c.y - multiState.sy;
      const dist = Math.hypot(mx, my);
      const dt = Math.max(4, Math.min(80, now - multiState.lastT));

      if (multiState.pinchFired) return;

      const sp = spreadFromCentroid();
      const spreadDelta = sp - multiState.spread0;
      const spreadRatio = multiState.spread0 > 0 ? sp / multiState.spread0 : 1;

      // Three-finger pinch inward opens Launchpad; pinch outward closes it.
      // A pinch is fingers changing spread around a fairly stable centroid;
      // a swipe moves the centroid while keeping the spread roughly constant.
      if (!multiState.active && !multiState.fired && multiState.spread0 > 10) {
        if (!multiState.pinchArmed) {
          if (Math.abs(spreadDelta) >= 6 && Math.abs(spreadDelta) >= dist * 0.75) {
            multiState.pinchArmed = true;
            multiState.pinchDir = spreadDelta < 0 ? 'in' : 'out';
          }
        }
        if (multiState.pinchArmed) {
          const fired = multiState.pinchDir === 'in'
            ? (spreadDelta <= -16 || spreadRatio <= 0.80)
            : (spreadDelta >= 16 || spreadRatio >= 1.20);
          if (fired) {
            multiState.pinchFired = true;
            send({ type: 'gesture', name: 'pinch', dir: multiState.pinchDir });
            buzz();
          }
          // Hold off horizontal/vertical swipe while fingers are pinching.
          multiState.lastX = c.x;
          multiState.lastY = c.y;
          multiState.lastT = now;
          return;
        }
      }

      // Require a deliberate centroid movement before starting a Dock swipe,
      // so slight finger drift during a pinch never triggers space switching.
      if (multiState.axis === null && dist > 22) {
        const spreadChanging = Math.abs(spreadDelta) >= Math.max(8, dist * 0.5);
        if (spreadChanging) {
          // Let pinch arbitration decide instead of committing to a swipe.
          multiState.lastX = c.x;
          multiState.lastY = c.y;
          multiState.lastT = now;
          return;
        }
        if (Math.abs(mx) >= Math.abs(my)) {
          // Horizontal: drive macOS Dock swipe continuously so the desktop
          // slides with the fingers and snaps back / completes on release.
          multiState.axis = 'x';
          multiState.active = true;
          multiState.progress = mx / multiState.pxPerSpace;
          multiState.lastSent = multiState.progress;
          send({
            type: 'gesture', name: 'swipe', phase: 'begin', axis: 'x',
            dir: mx > 0 ? 'right' : 'left', progress: multiState.progress,
          });
          buzz();
        } else {
          multiState.axis = 'y';
        }
      }

      if (multiState.axis === 'y') {
        if (!multiState.fired && Math.hypot(mx, my) > 40) {
          const dir = my > 0 ? 'down' : 'up';
          send({ type: 'gesture', name: 'swipe', dir });
          multiState.fired = true;
          buzz();
        }
      } else if (multiState.axis === 'x' && multiState.active) {
        const p = mx / multiState.pxPerSpace;
        const vNow = ((c.x - multiState.lastX) / multiState.pxPerSpace) / (dt / 1000);
        multiState.vx = multiState.vx * 0.6 + vNow * 0.4;
        multiState.progress = p;
        if (Math.abs(p - multiState.lastSent) > 0.002) {
          send({
            type: 'gesture', name: 'swipe', phase: 'changed', axis: 'x', progress: p,
          });
          multiState.lastSent = p;
        }
      }
      multiState.lastX = c.x;
      multiState.lastY = c.y;
      multiState.lastT = now;
    }
  });

  function startMomentum(st) {
    const vx = Math.max(-60, Math.min(60, st.vx * 16));
    const vy = Math.max(-60, Math.min(60, st.vy * 16));
    if (Math.hypot(vx, vy) < 0.5) return;
    momentum.x = vx;
    momentum.y = vy;
    momentum.active = true;
  }

  function flushMoves() {
    if (moveX || moveY) {
      const ix = Math.round(moveX), iy = Math.round(moveY);
      if (ix || iy) {
        send({ type: 'move', dx: ix, dy: iy });
        moveX -= ix; moveY -= iy;
      }
    }
  }

  function sendTapClick(button, count) {
    if (button === 'left' && settings.autoOpenInput && token) {
      flushMoves();
      let delivered = false;
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/tap?t=${encodeURIComponent(token)}`, false);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send(JSON.stringify({ button, count }));
        if (xhr.status === 200) {
          delivered = true;
          let out = {};
          try { out = JSON.parse(xhr.responseText || '{}'); } catch (_) {}
          if (out && out.focus) {
            // Still inside the pointerup user gesture: the browser will show the keyboard.
            openInputPanel();
            focusDraft();
          } else if (out && out.focus === false && !inputPanel.classList.contains('hidden')) {
            closeInputPanel(true);
          }
        }
      } catch (_) {}
      if (delivered) return;
    }
    send({ type: 'click', button, count });
  }

  function onPointerEnd(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    const now = performance.now();
    const cancelled = e.type === 'pointercancel';

    if (mode === 'done') {
      if (pointers.size === 0) resetTouch();
      return;
    }

    if (mode === 'multi') {
      if (multiState && multiState.active) {
        const stale = now - multiState.lastT > 120;
        const vel = stale ? 0 : multiState.vx;
        send({
          type: 'gesture', name: 'swipe',
          phase: cancelled ? 'cancel' : 'end', axis: 'x',
          progress: multiState.progress, vel,
        });
        multiState.active = false;
      }
      if (pointers.size === 0) {
        resetTouch();
      } else {
        // The centroid changes when any finger lifts; finish this gesture so
        // remaining fingers cannot turn into scroll/right-click or jump the swipe.
        mode = 'done';
        multiState = null;
      }
      return;
    }

    send({
      type: 'debug', ev: cancelled ? 'cancel' : 'up', n: pointers.size, mode,
      moved: Math.round(singleMoved), held: singleStart ? Math.round(now - singleStart.time) : 0,
      lp: longPressFired, tap: tapCount,
    });

    if (mode === 'two') {
      if (pointers.size > 0) return; // wait for all fingers to lift
      if (twoState && !cancelled) startMomentum(twoState);
      resetTouch();
      return;
    }

    if (mode === 'single') {
      clearTimeout(longPressTimer);
      if (cancelled) {
        if (dragActive) endDrag();
        resetTouch();
        return;
      }
      if (dragActive) {
        endDrag();
        lastTap = { time: 0, x: 0, y: 0 };
      } else if (!mouseHeld && !longPressFired && singleStart && singleMoved < 18) {
        if (pendingDrag && tapCount === 2) {
          // second tap lifted without moving → double click
          sendTapClick('left', 2);
          lastTap = { time: 0, x: 0, y: 0 };
          buzz();
        } else if (tapCount === 1) {
          sendTapClick('left', 1);
          lastTap = { time: now, x: e.clientX, y: e.clientY };
          buzz();
        }
      }
      resetTouch();
      return;
    }
  }

  pad.addEventListener('pointerup', onPointerEnd);
  pad.addEventListener('pointercancel', onPointerEnd);
  pad.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---------------------------------------------------------------- voice I/O
  const draft = $('draft');
  const inputPanel = $('input-panel');
  const fileInput = $('file-input');
  const btnFile = $('btn-file');
  const fileLabel = $('file-label');
  const attachPreview = $('attach-preview');
  const attachNote = $('attach-note');
  const imageViewer = $('image-viewer');
  const imageViewerImg = $('image-viewer-img');
  // iOS Safari restores form values after a reload / PWA restart even when the
  // HTML was empty, so a stale test draft could show up as soon as the panel
  // opens. The Mac field is the source of truth: never trust a restored value.
  draft.value = '';
  window.addEventListener('pageshow', () => {
    if (inputPanel.classList.contains('hidden')) draft.value = '';
  });
  let pickerTimer = 0;
  let fileLabelTimer = 0;
  let liveSyncTimer = 0;
  let composingDraft = false;
  let suppressLiveSelection = false;
  let liveReady = false;
  let liveWatching = false;
  let livePullSeq = 0;
  let livePullDraft = '';
  let lastLocalLiveAt = 0;
  let clearAttachSeq = 0;
  const pendingClearAttach = new Map();

  function requestClearMacAttachments() {
    return new Promise((resolve) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        resolve({ ok: false, error: '未连接到电脑' });
        return;
      }
      const id = ++clearAttachSeq;
      const timer = setTimeout(() => {
        if (!pendingClearAttach.has(id)) return;
        pendingClearAttach.delete(id);
        resolve({ ok: false, error: '电脑没有响应，未清除电脑上的附件' });
      }, 4000);
      pendingClearAttach.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      send({ type: 'clear_attachments', id });
    });
  }

  function liveSelection() {
    const len = draft.value.length;
    let start = typeof draft.selectionStart === 'number' ? draft.selectionStart : len;
    let end = typeof draft.selectionEnd === 'number' ? draft.selectionEnd : start;
    start = Math.max(0, Math.min(start, len));
    end = Math.max(0, Math.min(end, len));
    if (start > end) [start, end] = [end, start];
    return { selStart: start, selEnd: end };
  }
  function sendLiveText() {
    lastLocalLiveAt = Date.now();
    send({ type: 'live_text', text: draft.value, ...liveSelection() });
  }
  function startLiveWatch() {
    if (liveWatching) return;
    liveWatching = true;
    send({ type: 'live_watch' });
  }
  function requestLivePull() {
    if (!token) return;
    liveReady = false;
    liveWatching = true;
    livePullDraft = draft.value;
    const id = ++livePullSeq;
    send({ type: 'live_pull', id });
  }
  function queueLiveText(delay = 70) {
    lastLocalLiveAt = Date.now();
    if (!liveReady) return;
    clearTimeout(liveSyncTimer);
    liveSyncTimer = setTimeout(() => {
      liveSyncTimer = 0;
      sendLiveText();
    }, delay);
  }
  function flushLiveText() {
    if (!liveSyncTimer) return;
    clearTimeout(liveSyncTimer);
    liveSyncTimer = 0;
    sendLiveText();
  }
  function endLiveText() {
    liveWatching = false;
    clearTimeout(liveSyncTimer);
    liveSyncTimer = 0;
    send({ type: 'live_end' });
  }
  function applyLiveState(text, selStart, selEnd) {
    const value = typeof text === 'string' ? text : '';
    const len = value.length;
    let s = Number.isFinite(Number(selStart)) ? Math.trunc(Number(selStart)) : len;
    let e = Number.isFinite(Number(selEnd)) ? Math.trunc(Number(selEnd)) : s;
    s = Math.max(0, Math.min(s, len));
    e = Math.max(0, Math.min(e, len));
    if (s > e) [s, e] = [e, s];
    const sameText = draft.value === value;
    if (sameText && draft.selectionStart === s && draft.selectionEnd === e) return;
    suppressLiveSelection = true;
    clearTimeout(liveSyncTimer);
    liveSyncTimer = 0;
    if (!sameText) draft.value = value;
    try { draft.setSelectionRange(s, e); } catch (_) {}
    setTimeout(() => { suppressLiveSelection = false; }, 80);
  }
  function handleLiveState(m) {
    if (m.reply !== undefined) {
      if (m.reply !== livePullSeq) return;
      liveReady = !!m.ok;
      if (closingPanel || inputPanel.classList.contains('hidden')) return;
      if (m.ok) {
        const userChanged = draft.value !== livePullDraft;
        if (!userChanged) applyLiveState(m.text, m.selStart, m.selEnd);
        else sendLiveText();
      }
      return;
    }
    if (!m.push || !m.ok) return;
    if (!liveReady || composingDraft || closingPanel) return;
    if (inputPanel.classList.contains('hidden')) return;
    if (Date.now() - lastLocalLiveAt < 450) return;
    applyLiveState(m.text, m.selStart, m.selEnd);
  }

  function syncPanelHeight() {
    const height = inputPanel.classList.contains('hidden') ? 0 : inputPanel.offsetHeight;
    document.documentElement.style.setProperty('--panel-height', `${height}px`);
  }
  if (window.ResizeObserver) new ResizeObserver(syncPanelHeight).observe(inputPanel);

  function openInputPanel() {
    if (mouseHeld) setMouseHeld(false);
    clearTimeout(panelHideTimer);
    if (panelAnim) { panelAnim.cancel(); panelAnim = null; }
    closingPanel = false;
    const wasHidden = inputPanel.classList.contains('hidden');
    inputPanel.classList.remove('hidden', 'closing');
    syncPanelHeight();
    keepAwake();
    if (wasHidden) {
      draft.value = '';
      livePullDraft = '';
      requestLivePull();
    }
  }
  function finishClosePanel() {
    clearTimeout(panelHideTimer);
    if (panelAnim) {
      panelAnim.onfinish = null;
      panelAnim.cancel();
      panelAnim = null;
    }
    inputPanel.classList.remove('closing');
    inputPanel.classList.add('hidden');
    attachNote.textContent = '';
    draft.value = '';
    closingPanel = false;
    const root = document.documentElement;
    root.style.setProperty('--kb-offset', '0px');
    root.style.setProperty('--vv-height', `${Math.round(window.innerHeight)}px`);
    document.body.classList.remove('keyboard-open');
    kbPeak = 0;
  }
  function closeInputPanel(animate = false) {
    if (inputPanel.classList.contains('hidden') || closingPanel) return;
    closingPanel = true;
    liveReady = false;
    livePullSeq += 1;
    flushLiveText();
    endLiveText();
    draft.blur();
    document.body.classList.remove('typing');
    clearTimeout(panelHideTimer);
    if (panelAnim) { panelAnim.cancel(); panelAnim = null; }
    if (!animate) {
      finishClosePanel();
      return;
    }
    const style = getComputedStyle(document.documentElement);
    const kbOffset = Math.max(0, parseFloat(style.getPropertyValue('--kb-offset')) || 0);
    const extraLift = document.body.classList.contains('keyboard-open') ? 64 : 0;
    const panelHeight = inputPanel.offsetHeight || 180;
    inputPanel.classList.add('closing');
    panelAnim = inputPanel.animate([
      { transform: 'translateY(0)', opacity: 1 },
      { transform: `translateY(${Math.round(kbOffset + extraLift + panelHeight + 24)}px)`, opacity: 0 },
    ], {
      duration: 280,
      easing: 'cubic-bezier(0.22, 0.8, 0.22, 1)',
      fill: 'forwards',
    });
    panelAnim.onfinish = finishClosePanel;
    panelHideTimer = setTimeout(finishClosePanel, 360);
  }
  $('btn-input').addEventListener('click', () => {
    if (inputPanel.classList.contains('hidden')) {
      openInputPanel();
      // Focus inside the click gesture so the browser raises the keyboard immediately.
      focusDraft();
      return;
    }
    // Panel auto-opened by Mac focus may not have the keyboard up yet.
    // This click is a real user gesture, so a blur+focus raises the keyboard.
    if (!document.body.classList.contains('keyboard-open')) {
      draft.blur();
      focusDraft();
      return;
    }
    closeInputPanel();
  });
  $('btn-close-input').addEventListener('click', () => closeInputPanel());

  draft.addEventListener('focus', () => {
    openInputPanel();
    document.body.classList.add('typing');
    syncPanelHeight();
    updateSendLabel();
  });
  draft.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== draft) document.body.classList.remove('typing');
    }, 150);
  });
  draft.addEventListener('input', (e) => {
    if (composingDraft || e.isComposing) return;
    if (!liveWatching && liveReady) startLiveWatch();
    queueLiveText();
  });
  draft.addEventListener('compositionstart', () => {
    composingDraft = true;
    clearTimeout(liveSyncTimer);
    liveSyncTimer = 0;
  });
  draft.addEventListener('compositionend', () => {
    composingDraft = false;
    if (!liveWatching && liveReady) startLiveWatch();
    queueLiveText(0);
  });
  draft.addEventListener('select', () => {
    if (composingDraft || suppressLiveSelection) return;
    queueLiveText(50);
  });
  document.addEventListener('selectionchange', () => {
    if (composingDraft || suppressLiveSelection) return;
    if (document.activeElement !== draft) return;
    queueLiveText(50);
  });
  draft.addEventListener('focusout', (e) => {
    if (closingPanel) return;
    if (fileBusy || pickPending || imageViewerOpen) return;
    const next = e.relatedTarget;
    if (next && inputPanel.contains(next)) return;
    requestAnimationFrame(() => {
      if (closingPanel || inputPanel.classList.contains('hidden')) return;
      if (performance.now() < panelButtonPressUntil) return;
      if (document.activeElement === draft) return;
      if (document.activeElement && inputPanel.contains(document.activeElement)) return;
      // iOS keyboard dismiss without blurring the textarea arrives late via visualViewport;
      // when focus does leave, mirror the keyboard's downward motion immediately.
      closeInputPanel(true);
    });
  });
  inputPanel.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) panelButtonPressUntil = performance.now() + 600;
  }, true);

  // Keep the textarea focused (and the keyboard up) when tapping buttons.
  for (const el of document.querySelectorAll('button')) {
    el.addEventListener('mousedown', (e) => e.preventDefault());
  }

  function focusDraft() {
    document.body.classList.add('typing');
    try { draft.focus({ preventScroll: true }); } catch (_) { draft.focus(); }
    syncPanelHeight();
  }

  function flashEl(el) {
    el.classList.remove('flash-anim');
    void el.offsetWidth;
    el.classList.add('flash-anim');
  }

  function updateSendLabel() {
    $('send-label').textContent = '发送';
    $('send-key').classList.toggle('hidden', !settings.enterAfterSend);
  }

  $('btn-send').addEventListener('click', () => {
    const text = draft.value.trim();
    if (!text) {
      flashEl(draft);
      focusDraft();
      return;
    }
    if (fileBusy) {
      attachNote.textContent = '附件还在上传中，请稍候再发送…';
      focusDraft();
      return;
    }
    clearTimeout(liveSyncTimer);
    liveSyncTimer = 0;
    lastLocalLiveAt = Date.now();
    if (liveReady) {
      send({ type: 'live_commit', text, enter: settings.enterAfterSend, ...liveSelection() });
      endLiveText();
    } else {
      // No live text mirror (e.g. the Mac field already holds an image
      // attachment): append the draft at the caret instead of replacing.
      send({ type: 'paste', text, enter: settings.enterAfterSend });
    }
    suppressLiveSelection = true;
    draft.value = '';
    // The previews belong to this compose session: once Send is tapped the
    // attachments have been submitted with the text, so clear the phone-side
    // list (local only; do not send a clear_attachments request to the Mac).
    if (sessionAttachments.length) clearAttachmentPreviews();
    flashEl($('btn-send'));
    focusDraft();
    setTimeout(() => { suppressLiveSelection = false; }, 300);
  });

  $('btn-clear').addEventListener('click', () => {
    clearTimeout(liveSyncTimer);
    liveSyncTimer = 0;
    suppressLiveSelection = true;
    draft.value = '';
    if (liveReady) send({ type: 'live_text', text: '', selStart: 0, selEnd: 0 });
    focusDraft();
    setTimeout(() => { suppressLiveSelection = false; }, 300);
  });

  function isImageFile(file) {
    const type = String((file && file.type) || '').toLowerCase();
    const name = String((file && file.name) || '');
    if (type === 'image/gif' || type === 'image/webp' || type === 'image/svg+xml') return false;
    if (type.startsWith('image/')) return true;
    return /\.(png|jpe?g|heic|heif|bmp|tiff?)$/i.test(name);
  }

  async function uploadFile(file) {
    const image = isImageFile(file);
    const url = image
      ? `/upload-image?t=${encodeURIComponent(token)}`
      : `/upload-file?t=${encodeURIComponent(token)}&name=${encodeURIComponent(file.name || 'file')}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': file.type || (image ? 'image/*' : 'application/octet-stream'),
      },
      body: file,
    });
    let result = null;
    try { result = await resp.json(); } catch (_) {}
    if (resp.status === 413) {
      throw new Error(image ? '图片过大（最大 32 MB）' : '文件过大（最大 100 MB）');
    }
    if (!resp.ok || !result || !result.ok) {
      throw new Error((result && result.error) || `HTTP ${resp.status}`);
    }
  }

  function startPicker(input) {
    pickPending = true;
    clearTimeout(pickerTimer);
    pickerTimer = setTimeout(() => { pickPending = false; }, 300000);
    input.value = '';
    input.click();
  }
  function finishPicker() {
    pickPending = false;
    clearTimeout(pickerTimer);
    attachNote.textContent = '';
    focusDraft();
  }
  function wirePicker(input) {
    input.addEventListener('cancel', finishPicker);
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      input.value = '';
      // iOS only lets the keyboard come back while we are still inside the
      // picker-close user gesture; do it before the async upload starts.
      finishPicker();
      if (files.length) sendFiles(files);
    });
  }
  wirePicker(fileInput);

  const ATTACH_PREVIEW_KEY = 'pocketpad_attach_previews_v1';
  const MAX_ATTACH_PREVIEWS = 24;
  let sessionAttachments = [];

  // Full-resolution original images are kept in IndexedDB (too large for
  // localStorage, which only holds the small strip thumbnails). Session cache
  // avoids waiting for IndexedDB right after an upload.
  const previewOriginalCache = new Map();
  let previewDbPromise = null;
  function previewDb() {
    if (!previewDbPromise) {
      previewDbPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) {
          reject(new Error('indexedDB unavailable'));
          return;
        }
        const req = indexedDB.open('pocketpad_attachments', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('previews')) db.createObjectStore('previews');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('indexedDB open failed'));
      });
    }
    return previewDbPromise;
  }
  function storeOriginalPreview(id, file) {
    if (!id || !file) return;
    previewOriginalCache.set(id, file);
    previewDb().then((db) => new Promise((resolve, reject) => {
      try {
        const tx = db.transaction('previews', 'readwrite');
        tx.objectStore('previews').put(file, id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('idb write failed'));
        tx.onabort = () => reject(tx.error || new Error('idb write aborted'));
      } catch (err) {
        reject(err);
      }
    })).catch(() => {});
  }
  function loadOriginalPreview(id) {
    if (!id) return Promise.resolve(null);
    const cached = previewOriginalCache.get(id);
    if (cached) return Promise.resolve(cached);
    return previewDb().then((db) => new Promise((resolve) => {
      try {
        const tx = db.transaction('previews', 'readonly');
        const req = tx.objectStore('previews').get(id);
        req.onsuccess = () => {
          const blob = req.result || null;
          if (blob) previewOriginalCache.set(id, blob);
          resolve(blob);
        };
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    })).catch(() => null);
  }
  function deleteOriginalPreviews(ids) {
    if (!ids || !ids.length) return;
    for (const id of ids) previewOriginalCache.delete(id);
    previewDb().then((db) => {
      try {
        const tx = db.transaction('previews', 'readwrite');
        const store = tx.objectStore('previews');
        for (const id of ids) store.delete(id);
      } catch (_) {}
    }).catch(() => {});
  }
  function clearOriginalPreviews() {
    previewOriginalCache.clear();
    previewDb().then((db) => {
      try {
        const tx = db.transaction('previews', 'readwrite');
        tx.objectStore('previews').clear();
      } catch (_) {}
    }).catch(() => {});
  }
  function persistAttachmentPreviews() {
    const done = sessionAttachments.filter((it) => it.status !== 'pending');
    for (let drop = 0; drop <= done.length; drop++) {
      const subset = done.slice(drop).map((it) => ({
        id: it.id,
        name: it.name,
        image: it.image,
        thumb: it.thumb,
        createdAt: it.createdAt,
      }));
      try {
        localStorage.setItem(ATTACH_PREVIEW_KEY, JSON.stringify(subset));
        if (drop > 0) {
          const dropped = done.slice(0, drop);
          const ids = new Set(dropped.map((it) => it.id));
          sessionAttachments = sessionAttachments.filter(
            (it) => it.status === 'pending' || !ids.has(it.id));
          deleteOriginalPreviews(dropped.map((it) => it.id));
          renderAttachmentPreviews();
        }
        return;
      } catch (_) {}
    }
  }
  function loadAttachmentPreviews() {
    try {
      const raw = localStorage.getItem(ATTACH_PREVIEW_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) return;
      sessionAttachments = parsed
        .filter((it) => it && typeof it === 'object' && typeof it.name === 'string')
        .slice(-MAX_ATTACH_PREVIEWS)
        .map((it, i) => ({
          id: String(it.id || `old-${i}`),
          name: it.name.slice(0, 200),
          image: !!it.image,
          thumb: typeof it.thumb === 'string' && it.thumb.startsWith('data:image/') ? it.thumb : '',
          status: 'done',
          createdAt: Number(it.createdAt) || Date.now(),
        }));
      renderAttachmentPreviews();
    } catch (_) {
      sessionAttachments = [];
    }
  }
  function makeAttachmentThumb(file) {
    return new Promise((resolve) => {
      let url = '';
      const done = (value) => {
        if (url) try { URL.revokeObjectURL(url); } catch (_) {}
        resolve(value || '');
      };
      try {
        url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
          try {
            const max = 640;
            const nw = img.naturalWidth || 1;
            const nh = img.naturalHeight || 1;
            const scale = Math.min(1, max / Math.max(nw, nh));
            const w = Math.max(1, Math.round(nw * scale));
            const h = Math.max(1, Math.round(nh * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) return done('');
            ctx.fillStyle = '#05060a';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            done(canvas.toDataURL('image/jpeg', 0.72));
          } catch (_) {
            done('');
          }
        };
        img.onerror = () => done('');
        img.src = url;
      } catch (_) {
        done('');
      }
    });
  }
  let viewerOriginalUrl = '';
  let viewerOpenSeq = 0;
  function releaseViewerOriginal() {
    if (viewerOriginalUrl) {
      try { URL.revokeObjectURL(viewerOriginalUrl); } catch (_) {}
      viewerOriginalUrl = '';
    }
  }
  function openImageViewer(src, name, id) {
    if (!src) return;
    const seq = ++viewerOpenSeq;
    releaseViewerOriginal();
    imageViewerOpen = true;
    imageViewerImg.onerror = null;
    imageViewerImg.src = src;
    imageViewerImg.alt = name || '图片预览';
    imageViewer.classList.remove('hidden');
    if (!id) return;
    // Show the thumbnail immediately, then swap in the original photo once
    // IndexedDB returns it (and once the browser confirms it can decode it).
    loadOriginalPreview(id).then((blob) => {
      if (!blob || !imageViewerOpen || seq !== viewerOpenSeq) return;
      const url = URL.createObjectURL(blob);
      const probe = new Image();
      probe.onload = () => {
        if (!imageViewerOpen || seq !== viewerOpenSeq) {
          try { URL.revokeObjectURL(url); } catch (_) {}
          return;
        }
        releaseViewerOriginal();
        viewerOriginalUrl = url;
        imageViewerImg.src = url;
      };
      probe.onerror = () => {
        try { URL.revokeObjectURL(url); } catch (_) {}
      };
      probe.src = url;
    }).catch(() => {});
  }
  function closeImageViewer() {
    if (!imageViewerOpen) return;
    imageViewerOpen = false;
    viewerOpenSeq += 1;
    releaseViewerOriginal();
    imageViewer.classList.add('hidden');
    imageViewerImg.onerror = null;
    imageViewerImg.removeAttribute('src');
    // Tapping the thumbnail can let iOS dismiss the keyboard while the viewer
    // was open; that dismissal was hidden from syncViewport by the
    // imageViewerOpen freeze. Clear the stale "keyboard was open" bookkeeping
    // before unfreezing so syncViewport does not mistake it for the user
    // closing the keyboard and collapse the whole input panel.
    kbPeak = 0;
    document.body.classList.remove('keyboard-open');
    if (!inputPanel.classList.contains('hidden')) {
      focusDraft();
      syncViewport();
    }
  }
  imageViewer.addEventListener('click', (e) => {
    if (e.target === imageViewer || e.target === imageViewerImg || e.target.closest('#image-viewer-close')) {
      closeImageViewer();
    }
  });
  imageViewer.addEventListener('mousedown', (e) => {
    e.preventDefault();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeImageViewer();
  });
  function renderAttachmentPreviews() {
    attachPreview.textContent = '';
    if (!sessionAttachments.length) {
      attachPreview.classList.add('hidden');
      return;
    }
    attachPreview.classList.remove('hidden');
    for (const item of sessionAttachments) {
      const pending = item.status === 'pending';
      const chip = document.createElement('div');
      chip.className = 'attach-chip' + (pending ? ' pending' : '');
      chip.title = pending ? `${item.name} · 传输中…` : `${item.name} · 已贴到电脑`;
      const previewSrc = item.thumb || (pending ? item.localUrl : '');
      if (previewSrc) {
        chip.classList.add('has-thumb');
        const img = document.createElement('img');
        img.src = previewSrc;
        img.alt = item.name || '已贴到电脑的图片';
        if (!pending) {
          img.addEventListener('pointerdown', (e) => e.preventDefault());
          img.addEventListener('mousedown', (e) => e.preventDefault());
          img.addEventListener('click', () => openImageViewer(item.thumb, item.name, item.id));
        }
        chip.appendChild(img);
      } else {
        const icon = document.createElement('span');
        icon.className = 'attach-file-icon';
        icon.textContent = item.image ? '图片' : '文件';
        chip.appendChild(icon);
      }
      if (pending) {
        const spinner = document.createElement('span');
        spinner.className = 'attach-spinner';
        spinner.setAttribute('aria-label', '传输中');
        chip.appendChild(spinner);
      } else {
        const badge = document.createElement('span');
        badge.className = 'attach-chip-badge';
        badge.textContent = '已贴';
        chip.appendChild(badge);
      }
      const name = document.createElement('span');
      name.className = 'attach-chip-name';
      name.textContent = pending ? '传输中…' : (item.name || '未命名');
      chip.appendChild(name);
      attachPreview.appendChild(chip);
    }
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'attach-clear-btn';
    clear.id = 'attach-preview-clear';
    clear.setAttribute('aria-label', '清空附件（同时删除电脑输入框里的图片和文件）');
    clear.title = '清空手机预览，并删除电脑输入框里的附件（保留文字）';
    clear.textContent = '清空附件';
    let clearing = false;
    clear.addEventListener('click', async () => {
      if (clearing) return;
      clearing = true;
      clear.disabled = true;
      attachNote.textContent = '';
      const result = await requestClearMacAttachments();
      clearing = false;
      if (!result.ok) {
        clear.disabled = false;
        attachNote.textContent = result.error || '清除电脑附件失败，请再试一次';
        syncPanelHeight();
        return;
      }
      clearAttachmentPreviews();
      if (!inputPanel.classList.contains('hidden')) requestLivePull();
      focusDraft();
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'attach-add-btn';
    add.id = 'attach-preview-add';
    add.setAttribute('aria-label', '继续添加附件');
    add.title = '继续添加图片或文件';
    add.textContent = '+';
    add.addEventListener('click', () => {
      if (fileBusy || pickPending) return;
      attachNote.textContent = '';
      startPicker(fileInput);
    });
    attachPreview.appendChild(add);
    attachPreview.appendChild(clear);
  }
  function trimAttachmentPreviews() {
    if (sessionAttachments.length <= MAX_ATTACH_PREVIEWS) return;
    const dropped = sessionAttachments.slice(0, sessionAttachments.length - MAX_ATTACH_PREVIEWS);
    sessionAttachments = sessionAttachments.slice(-MAX_ATTACH_PREVIEWS);
    for (const it of dropped) {
      if (it.status === 'pending' && it.localUrl) {
        try { URL.revokeObjectURL(it.localUrl); } catch (_) {}
      }
    }
    deleteOriginalPreviews(dropped.filter((it) => it.status !== 'pending').map((it) => it.id));
  }
  function releasePreviewUrl(item) {
    if (item && item.localUrl) {
      try { URL.revokeObjectURL(item.localUrl); } catch (_) {}
      item.localUrl = '';
    }
  }
  function addPendingAttachment(file, image) {
    const item = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name: (file && file.name) || (image ? '图片' : '文件'),
      image: !!image,
      thumb: '',
      localUrl: '',
      status: 'pending',
      createdAt: Date.now(),
    };
    if (image) {
      try { item.localUrl = URL.createObjectURL(file); } catch (_) {}
    }
    sessionAttachments.push(item);
    trimAttachmentPreviews();
    renderAttachmentPreviews();
    syncPanelHeight();
    return item;
  }
  async function finishPendingAttachment(item, file, image) {
    if (!item) return;
    if (!sessionAttachments.includes(item)) {
      releasePreviewUrl(item);
      return;
    }
    if (image) {
      item.thumb = await makeAttachmentThumb(file);
      storeOriginalPreview(item.id, file);
    }
    if (!sessionAttachments.includes(item)) {
      releasePreviewUrl(item);
      return;
    }
    item.status = 'done';
    releasePreviewUrl(item);
    renderAttachmentPreviews();
    persistAttachmentPreviews();
    syncPanelHeight();
  }
  function failPendingAttachment(item, message) {
    if (!item) return;
    const idx = sessionAttachments.indexOf(item);
    if (idx >= 0) sessionAttachments.splice(idx, 1);
    releasePreviewUrl(item);
    renderAttachmentPreviews();
    persistAttachmentPreviews();
    if (message) attachNote.textContent = message;
    syncPanelHeight();
  }
  function clearAttachmentPreviews() {
    for (const it of sessionAttachments) releasePreviewUrl(it);
    sessionAttachments = [];
    clearOriginalPreviews();
    try { localStorage.removeItem(ATTACH_PREVIEW_KEY); } catch (_) {}
    renderAttachmentPreviews();
    syncPanelHeight();
  }
  loadAttachmentPreviews();

  btnFile.addEventListener('click', () => {
    if (fileBusy || pickPending) return;
    attachNote.textContent = '';
    startPicker(fileInput);
  });

  async function sendFiles(files) {
    if (fileBusy || !files.length) return;
    if (liveReady) flushLiveText();
    fileBusy = true;
    btnFile.disabled = true;
    clearTimeout(fileLabelTimer);
    let ok = 0;
    let lastErr = '';
    const allImages = files.every(isImageFile);
    // Show a local preview with a loading state immediately, before the first
    // byte goes over the network, so it is obvious what is being transferred.
    const pendingItems = files.map((file) => addPendingAttachment(file, isImageFile(file)));
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const image = isImageFile(file);
      fileLabel.textContent = files.length > 1 ? `${i + 1}/${files.length}` : '发送中';
      try {
        await uploadFile(file);
        ok++;
        await finishPendingAttachment(pendingItems[i], file, image);
      } catch (err) {
        lastErr = (err && err.message) || '失败';
        failPendingAttachment(pendingItems[i], lastErr);
      }
    }
    fileBusy = false;
    btnFile.disabled = false;
    btnFile.title = lastErr || '';
    if (lastErr) console.warn('file upload:', lastErr);
    if (ok > 0) {
      // Attachments now live in the Mac field. Refresh the live baseline so the
      // phone mirrors the editable text after them instead of disabling sync.
      if (!inputPanel.classList.contains('hidden')) requestLivePull();
      flashEl(btnFile);
      fileLabel.textContent = allImages && ok === files.length ? `已贴${ok}张` : `已传${ok}个`;
    } else {
      fileLabel.textContent = '失败';
      flashEl(btnFile);
    }
    fileLabelTimer = setTimeout(() => {
      fileLabel.textContent = '附件';
      btnFile.title = '';
    }, ok > 0 ? 2200 : 1800);
    focusDraft();
  }

  draft.addEventListener('paste', (e) => {
    const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
    const files = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (!files.length) return;
    e.preventDefault();
    sendFiles(files);
  });

  // ----------------------------------------------------------------- settings
  const sheet = $('settings-sheet');

  function syncRangeFill(el) {
    const min = parseFloat(el.min), max = parseFloat(el.max), v = parseFloat(el.value);
    el.style.setProperty('--fill', `${((v - min) / (max - min)) * 100}%`);
  }

  function syncSettingsUI() {
    $('set-touch-sens').value = settings.touchSens;
    $('out-touch-sens').textContent = Number(settings.touchSens).toFixed(1);
    syncRangeFill($('set-touch-sens'));
    $('set-scroll-sens').value = settings.scrollSens;
    $('out-scroll-sens').textContent = Number(settings.scrollSens).toFixed(1);
    syncRangeFill($('set-scroll-sens'));
    $('set-scroll-invert').checked = !!settings.scrollInvert;
    $('set-enter').checked = !!settings.enterAfterSend;
    $('set-auto-input').checked = !!settings.autoOpenInput;
    $('set-show-shortcuts').checked = settings.showShortcuts !== false;
    updateSendLabel();
    renderShortcutBar();
    renderShortcutSettings();
  }

  $('btn-settings').addEventListener('click', () => {
    syncSettingsUI();
    sheet.classList.remove('hidden');
  });
  $('settings-close').addEventListener('click', () => {
    blurEditable();
    sheet.classList.add('hidden');
  });
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) {
      blurEditable();
      sheet.classList.add('hidden');
    }
  });

  $('set-touch-sens').addEventListener('input', (e) => {
    settings.touchSens = parseFloat(e.target.value);
    $('out-touch-sens').textContent = settings.touchSens.toFixed(1);
    syncRangeFill(e.target);
    saveSettings();
  });
  $('set-scroll-sens').addEventListener('input', (e) => {
    settings.scrollSens = parseFloat(e.target.value);
    $('out-scroll-sens').textContent = settings.scrollSens.toFixed(1);
    syncRangeFill(e.target);
    saveSettings();
  });
  $('set-scroll-invert').addEventListener('change', (e) => {
    settings.scrollInvert = e.target.checked;
    saveSettings();
  });
  $('set-enter').addEventListener('change', (e) => {
    settings.enterAfterSend = e.target.checked;
    saveSettings();
    updateSendLabel();
  });
  $('set-auto-input').addEventListener('change', (e) => {
    settings.autoOpenInput = e.target.checked;
    saveSettings();
  });
  $('set-show-shortcuts').addEventListener('change', (e) => {
    settings.showShortcuts = e.target.checked;
    saveSettings();
    renderShortcutBar();
  });

  // ---------------------------------------------------------------- shortcuts
  const MODS = [
    { id: 'ctrl', sym: '⌃', label: 'Control' },
    { id: 'alt', sym: '⌥', label: 'Option' },
    { id: 'shift', sym: '⇧', label: 'Shift' },
    { id: 'cmd', sym: '⌘', label: 'Command' },
  ];
  const KEY_OPTIONS = [
    ['return', '↩ 回车 Enter'],
    ['space', 'Space 空格'],
    ['tab', '⇥ Tab'],
    ['escape', 'Esc'],
    ['delete', '⌫ 删除'],
    ['forwarddelete', '⌦ 向前删除'],
    ['left', '← 左'],
    ['right', '→ 右'],
    ['up', '↑ 上'],
    ['down', '↓ 下'],
    ['home', 'Home'],
    ['end', 'End'],
    ['pageup', 'Page Up'],
    ['pagedown', 'Page Down'],
    ...Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `F${i + 1}`]),
    ...'abcdefghijklmnopqrstuvwxyz'.split('').map((k) => [k, k.toUpperCase()]),
    ...'0123456789'.split('').map((k) => [k, k]),
    ['-', '-'], ['=', '= / +（加 Shift）'], ['[', '['], [']', ']'],
    ['\\', '\\'], [';', ';'], ["'", "'"], [',', ','], ['.', '.'], ['/', '/'],
    ['`', '`'],
  ];
  const KEY_LABELS = new Map(KEY_OPTIONS);
  const KEY_CAP_LABELS = {
    return: '↩', space: '空格', tab: 'Tab', escape: 'Esc', delete: '⌫', forwarddelete: '⌦',
    left: '←', right: '→', up: '↑', down: '↓', home: 'Home', end: 'End',
    pageup: 'PgUp', pagedown: 'PgDn',
  };
  const KB_MAIN_ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    'qwertyuiop'.split(''),
    [...'asdfghjkl', 'delete'],
    [...'zxcvbnm', ',', '.', '/'],
  ];
  const KB_SPECIAL_ROW = [
    ['escape', 2], ['tab', 2], ['space', 4], ['return', 2],
  ];
  const KB_EXTRA_SYMBOL_ROW = ['-', '=', '[', ']', '\\', ';', "'", '`'];
  const KB_EXTRA_FN_ROW = Array.from({ length: 12 }, (_, i) => `f${i + 1}`);
  const KB_EXTRA_NAV_ROW = ['home', 'end', 'pageup', 'pagedown', 'forwarddelete'];
  const KB_EXTRA_KEYS = new Set([...KB_EXTRA_SYMBOL_ROW, ...KB_EXTRA_FN_ROW, ...KB_EXTRA_NAV_ROW]);
  const shortcutBar = $('shortcut-bar');
  const shortcutSheet = $('shortcut-sheet');
  const shortcutList = $('shortcut-list');
  let editingShortcutId = null;
  let newShortcutId = null;
  let editorFromSettings = false;
  let pickedKey = '';
  let extraOpen = false;

  function keyCap(key) {
    return KEY_CAP_LABELS[key] || (key.length === 1 ? key.toUpperCase() : key.toUpperCase());
  }

  function keyAriaLabel(key) {
    return KEY_LABELS.get(key) || keyCap(key);
  }

  function makeKeyboardKey(key, opts = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sc-key${opts.className ? ` ${opts.className}` : ''}`;
    btn.dataset.key = key;
    btn.textContent = keyCap(key);
    btn.title = keyAriaLabel(key);
    btn.setAttribute('aria-label', keyAriaLabel(key));
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', () => selectMainKey(key));
    return btn;
  }

  function setExtraOpen(open) {
    extraOpen = !!open;
    $('sc-kb-extra').classList.toggle('hidden', !extraOpen);
    const more = $('sc-kb-more');
    more.setAttribute('aria-expanded', extraOpen ? 'true' : 'false');
    more.classList.toggle('open', extraOpen);
    $('sc-kb-more-label').textContent = extraOpen ? '收起' : 'F1–F12、符号、翻页键';
  }

  function buildKeyboard() {
    const rows = $('sc-kb-rows');
    for (const keys of KB_MAIN_ROWS) {
      const row = document.createElement('div');
      row.className = 'sc-kb-row';
      for (const key of keys) row.appendChild(makeKeyboardKey(key));
      rows.appendChild(row);
    }
    const special = document.createElement('div');
    special.className = 'sc-kb-row';
    for (const [key, span] of KB_SPECIAL_ROW) {
      special.appendChild(makeKeyboardKey(key, { className: `span-${span}` }));
    }
    rows.appendChild(special);

    const nav = document.createElement('div');
    nav.className = 'sc-kb-nav';
    for (const key of ['left', 'up', 'down', 'right']) {
      nav.appendChild(makeKeyboardKey(key));
    }
    rows.appendChild(nav);

    const extra = $('sc-kb-extra');
    const addExtra = (labelText, keys, rowClass) => {
      const label = document.createElement('div');
      label.className = 'sc-kb-extra-label';
      label.textContent = labelText;
      const row = document.createElement('div');
      row.className = `sc-kb-extra-row${rowClass ? ` ${rowClass}` : ''}`;
      for (const key of keys) {
        row.appendChild(makeKeyboardKey(key, {
          className: /^f\d+$/.test(key) ? 'sc-key-fn' : '',
        }));
      }
      extra.append(label, row);
    };
    addExtra('符号', KB_EXTRA_SYMBOL_ROW, 'symbols');
    addExtra('功能键', KB_EXTRA_FN_ROW, 'fn');
    addExtra('翻页 / 前删', KB_EXTRA_NAV_ROW, 'nav');
  }

  function parseShortcutCombo(combo) {
    const parts = String(combo || '').split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return { mods: [], key: '' };
    const key = parts.pop();
    const mods = [];
    for (const raw of parts) {
      const mod = raw === 'command' ? 'cmd' : raw === 'option' ? 'alt' : raw === 'control' ? 'ctrl' : raw;
      if (MODS.some((m) => m.id === mod) && !mods.includes(mod)) mods.push(mod);
    }
    return { mods, key };
  }

  function canonicalCombo(mods, key) {
    const ordered = ['ctrl', 'alt', 'shift', 'cmd'].filter((m) => mods.includes(m));
    return [...ordered, key].filter(Boolean).join('+');
  }

  function keyLabel(key) {
    return KEY_LABELS.get(key) || (key ? key.toUpperCase() : '未设置');
  }

  function formatCombo(combo) {
    const { mods, key } = parseShortcutCombo(combo);
    if (!key) return '未设置';
    const modSyms = mods
      .slice()
      .sort((a, b) => ['ctrl', 'alt', 'shift', 'cmd'].indexOf(a) - ['ctrl', 'alt', 'shift', 'cmd'].indexOf(b))
      .map((m) => MODS.find((x) => x.id === m)?.sym || m)
      .join('');
    return `${modSyms}${keyLabel(key)}`;
  }

  function shortcutSummary(sc) {
    if (!sc || !sc.combo) return '未设置';
    const base = formatCombo(sc.combo);
    return sc.double ? `${base} ×2` : base;
  }

  function selectedShortcutMods() {
    return [...document.querySelectorAll('#sc-mods .sc-mod.on')].map((el) => el.dataset.mod);
  }

  function updateKeyboardSelection() {
    for (const btn of document.querySelectorAll('#sc-keyboard .sc-key')) {
      const on = btn.dataset.key === pickedKey;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const picked = $('sc-kb-picked');
    const mods = ['ctrl', 'alt', 'shift', 'cmd']
      .filter((m) => selectedShortcutMods().includes(m))
      .map((m) => MODS.find((x) => x.id === m)?.sym || '')
      .join('');
    picked.textContent = pickedKey ? `${mods}${keyCap(pickedKey)}` : '未选择';
    picked.classList.toggle('ready', !!pickedKey);
  }

  function updateShortcutPreview() {
    updateKeyboardSelection();
    const combo = pickedKey ? canonicalCombo(selectedShortcutMods(), pickedKey) : '';
    const preview = $('sc-preview');
    if (!combo) {
      preview.textContent = '在下面的虚拟键盘上选一个主按键（可搭配 ⌃ ⌥ ⇧ ⌘）';
      preview.classList.remove('ready');
      return;
    }
    const double = $('sc-double').checked;
    preview.textContent = `${formatCombo(combo)}${double ? '  ×2（连按两次）' : ''}`;
    preview.classList.add('ready');
  }

  function selectMainKey(key) {
    pickedKey = pickedKey === key ? '' : key;
    updateShortcutPreview();
    if (navigator.vibrate) {
      try { navigator.vibrate(6); } catch (_) {}
    }
  }

  buildKeyboard();
  $('sc-kb-more').addEventListener('click', () => setExtraOpen(!extraOpen));
  $('sc-kb-clear').addEventListener('click', () => {
    pickedKey = '';
    updateShortcutPreview();
  });

  function triggerShortcut(sc) {
    if (!sc || !sc.combo) return;
    send({ type: 'key', combo: sc.combo, count: sc.double ? 2 : 1 });
    if (navigator.vibrate) {
      try { navigator.vibrate(10); } catch (_) {}
    }
  }

  const holdBtn = $('btn-hold');
  function setMouseHeld(next, opts = {}) {
    const want = !!next;
    if (mouseHeld === want) return;
    mouseHeld = want;
    if (!opts.silent) send({ type: want ? 'down' : 'up', button: 'left' });
    holdBtn.classList.toggle('active', want);
    holdBtn.textContent = want ? '松开' : '按住';
    holdBtn.setAttribute('aria-pressed', want ? 'true' : 'false');
    if (want && !opts.silent) {
      try { navigator.vibrate && navigator.vibrate(8); } catch (_) {}
    }
  }
  holdBtn.addEventListener('click', () => {
    keepAwake();
    setMouseHeld(!mouseHeld);
  });

  // Tapping shortcuts while the input panel is open should keep the textarea
  // focused (and the phone keyboard up).
  shortcutBar.addEventListener('pointerdown', (e) => {
    if (!inputPanel.classList.contains('hidden')) {
      panelButtonPressUntil = performance.now() + 1200;
    }
  }, true);
  shortcutBar.addEventListener('mousedown', (e) => e.preventDefault());

  function openShortcutEditor(id) {
    const sc = settings.shortcuts.find((item) => item.id === id) || settings.shortcuts[0];
    if (!sc) return;
    editingShortcutId = sc.id;
    const { mods, key } = parseShortcutCombo(sc.combo);
    $('sc-name').value = sc.label;
    pickedKey = key || '';
    setExtraOpen(KB_EXTRA_KEYS.has(pickedKey));
    $('sc-double').checked = !!sc.double;
    for (const chip of document.querySelectorAll('#sc-mods .sc-mod')) {
      const on = mods.includes(chip.dataset.mod);
      chip.classList.toggle('on', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const isNew = newShortcutId === sc.id;
    $('sc-sheet-title').textContent = isNew ? '新增快捷键' : `编辑 · ${sc.label}`;
    $('sc-delete').classList.toggle('hidden', isNew || settings.shortcuts.length <= 1);
    updateShortcutPreview();
    editorFromSettings = !sheet.classList.contains('hidden');
    sheet.classList.add('hidden');
    shortcutSheet.classList.remove('hidden');
    const inner = shortcutSheet.querySelector('.sheet-inner');
    if (inner) inner.scrollTop = 0;
  }

  function closeShortcutEditor() {
    if (newShortcutId && editingShortcutId === newShortcutId) {
      const idx = settings.shortcuts.findIndex((item) => item.id === newShortcutId);
      if (idx >= 0) {
        settings.shortcuts.splice(idx, 1);
        saveSettings();
        renderShortcutBar();
        renderShortcutSettings();
      }
    }
    newShortcutId = null;
    // Blur while the sheet is still visible so iOS resets any auto-zoom
    // instead of hiding the focused input first and keeping the zoomed view.
    blurEditable();
    shortcutSheet.classList.add('hidden');
    editingShortcutId = null;
    if (editorFromSettings) {
      editorFromSettings = false;
      sheet.classList.remove('hidden');
    }
  }

  function addShortcut() {
    if (settings.shortcuts.length >= MAX_SHORTCUTS) return;
    const num = settings.shortcuts.length + 1;
    const sc = {
      id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      label: `快捷键${num}`,
      combo: '',
      double: false,
    };
    settings.shortcuts.push(sc);
    newShortcutId = sc.id;
    saveSettings();
    renderShortcutBar();
    renderShortcutSettings();
    openShortcutEditor(sc.id);
  }

  function renderShortcutBar() {
    shortcutBar.textContent = '';
    const show = settings.showShortcuts !== false;
    shortcutBar.classList.toggle('hidden', !show);
    if (!show) return;
    const scroll = document.createElement('div');
    scroll.className = 'shortcut-scroll';
    shortcutBar.appendChild(scroll);
    for (const sc of settings.shortcuts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sc-quick' + (sc.combo ? '' : ' unset');
      btn.dataset.id = sc.id;
      const label = document.createElement('span');
      label.className = 'sc-quick-label';
      label.textContent = sc.label;
      const hint = document.createElement('span');
      hint.className = 'sc-quick-key';
      hint.textContent = shortcutSummary(sc);
      btn.append(label, hint);

      let timer = 0;
      let startX = 0;
      let startY = 0;
      let longFired = false;
      btn.addEventListener('pointerdown', (e) => {
        longFired = false;
        startX = e.clientX;
        startY = e.clientY;
        clearTimeout(timer);
        timer = setTimeout(() => {
          longFired = true;
          if (navigator.vibrate) {
            try { navigator.vibrate(15); } catch (_) {}
          }
          openShortcutEditor(sc.id);
        }, 550);
      });
      btn.addEventListener('pointermove', (e) => {
        if (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10) {
          clearTimeout(timer);
        }
      });
      const cancelPress = () => clearTimeout(timer);
      btn.addEventListener('pointerup', cancelPress);
      btn.addEventListener('pointercancel', cancelPress);
      btn.addEventListener('pointerleave', cancelPress);
      btn.addEventListener('click', (e) => {
        if (longFired) {
          longFired = false;
          e.preventDefault();
          return;
        }
        if (!sc.combo) {
          openShortcutEditor(sc.id);
          return;
        }
        triggerShortcut(sc);
        flashEl(btn);
        if (!inputPanel.classList.contains('hidden') && document.activeElement !== draft) {
          focusDraft();
        }
      });
      scroll.appendChild(btn);
    }
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'sc-plus-btn';
    add.setAttribute('aria-label', '添加快捷键');
    add.textContent = '＋';
    add.classList.toggle('hidden', settings.shortcuts.length >= MAX_SHORTCUTS);
    add.addEventListener('click', addShortcut);
    scroll.appendChild(add);
  }

  function deleteShortcut(id) {
    if (settings.shortcuts.length <= 1) return;
    const idx = settings.shortcuts.findIndex((item) => item.id === id);
    if (idx < 0) return;
    settings.shortcuts.splice(idx, 1);
    if (newShortcutId === id) newShortcutId = null;
    saveSettings();
    renderShortcutBar();
    renderShortcutSettings();
    if (editingShortcutId === id) closeShortcutEditor();
  }

  function renderShortcutSettings() {
    shortcutList.textContent = '';
    for (const sc of settings.shortcuts) {
      const row = document.createElement('div');
      row.className = 'row sc-setting-row';
      const info = document.createElement('button');
      info.type = 'button';
      info.className = 'sc-setting-info';
      info.setAttribute('aria-label', `编辑 ${sc.label}`);
      const label = document.createElement('span');
      label.className = 'sc-setting-label';
      label.textContent = sc.label;
      const combo = document.createElement('span');
      combo.className = 'sc-setting-combo';
      combo.textContent = shortcutSummary(sc);
      info.append(label, combo);
      info.addEventListener('click', () => openShortcutEditor(sc.id));
      const actions = document.createElement('div');
      actions.className = 'sc-setting-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'sc-setting-btn';
      edit.textContent = '编辑';
      edit.addEventListener('click', () => openShortcutEditor(sc.id));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'sc-setting-btn danger';
      del.textContent = '删除';
      del.disabled = settings.shortcuts.length <= 1;
      del.title = del.disabled ? '至少保留一个快捷键' : `删除 ${sc.label}`;
      del.addEventListener('click', () => deleteShortcut(sc.id));
      actions.append(edit, del);
      row.append(info, actions);
      shortcutList.appendChild(row);
    }
    $('btn-add-shortcut').classList.toggle('hidden', settings.shortcuts.length >= MAX_SHORTCUTS);
  }

  for (const chip of document.querySelectorAll('#sc-mods .sc-mod')) {
    chip.addEventListener('click', () => {
      chip.classList.toggle('on');
      chip.setAttribute('aria-pressed', chip.classList.contains('on') ? 'true' : 'false');
      updateShortcutPreview();
    });
  }
  $('sc-double').addEventListener('change', updateShortcutPreview);
  $('sc-name').addEventListener('input', () => {
    const sc = settings.shortcuts.find((item) => item.id === editingShortcutId);
    if (sc) $('sc-sheet-title').textContent = `编辑 · ${($('sc-name').value || '').trim() || sc.label}`;
  });
  $('sc-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('sc-save').click();
    }
  });
  $('sc-save').addEventListener('click', () => {
    const sc = settings.shortcuts.find((item) => item.id === editingShortcutId);
    if (!sc) return;
    const key = pickedKey;
    if (!key) {
      flashEl($('sc-keyboard'));
      updateShortcutPreview();
      return;
    }
    const name = $('sc-name').value.trim().slice(0, 12);
    sc.label = name || sc.label || '快捷键';
    sc.combo = canonicalCombo(selectedShortcutMods(), key);
    sc.double = $('sc-double').checked;
    newShortcutId = null;
    saveSettings();
    renderShortcutBar();
    renderShortcutSettings();
    closeShortcutEditor();
  });
  $('sc-cancel').addEventListener('click', closeShortcutEditor);
  $('sc-close').addEventListener('click', closeShortcutEditor);
  shortcutSheet.addEventListener('click', (e) => {
    if (e.target === shortcutSheet) closeShortcutEditor();
  });
  $('sc-delete').addEventListener('click', () => {
    if (editingShortcutId) deleteShortcut(editingShortcutId);
    closeShortcutEditor();
  });
  $('btn-add-shortcut').addEventListener('click', addShortcut);

  // -------------------------------------------------------------------- start
  syncSettingsUI();
  connect();
  keepAwake();
})();
