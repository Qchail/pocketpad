/* PocketDeck phone client — full-screen trackpad, dictation bridge. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'pocketdeck.token';
  const SETTINGS_KEY = 'pocketdeck.settings';

  // ------------------------------------------------------------ pairing token
  const url = new URL(location.href);
  const urlToken = url.searchParams.get('t');
  if (urlToken) {
    localStorage.setItem(TOKEN_KEY, urlToken);
    url.searchParams.delete('t');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  const token = localStorage.getItem(TOKEN_KEY) || '';

  // Track the visual viewport so the input panel stays above the iOS keyboard.
  const vv = window.visualViewport;
  let kbPeak = 0;
  let panelHideTimer = 0;
  let panelAnim = null;
  let closingPanel = false;
  let panelButtonPressUntil = 0;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const isStandalone = navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  document.documentElement.classList.toggle('ios-browser', isIOS && !isStandalone);

  function syncViewport() {
    const root = document.documentElement;
    if (!vv) {
      root.style.setProperty('--kb-offset', '0px');
      return;
    }
    // Keep geometry frozen while the panel's close animation plays.
    if (closingPanel) return;
    // Distance from the layout viewport bottom to the keyboard's top edge.
    const kbOffset = Math.max(0, window.innerHeight - (vv.offsetTop + vv.height));
    const kbOpen = kbOffset > 60;
    if (kbOpen) kbPeak = Math.max(kbPeak, kbOffset);
    const wasOpen = document.body.classList.contains('keyboard-open');
    // Close as soon as the keyboard starts retracting (or focus leaves the draft).
    const kbClosing = wasOpen && (!kbOpen || kbOffset < kbPeak - 24);
    if (kbClosing) {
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
  const DEFAULTS = {
    touchSens: 4.0,
    scrollSens: 1.0,
    scrollInvert: false,
    enterAfterSend: true,
    autoOpenInput: true,
  };
  const settings = { ...DEFAULTS };
  try {
    Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
  } catch (_) {}
  const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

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
    };
    sock.onclose = () => {
      if (sock !== ws) return;
      ws = null;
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
        if (m.type === 'focus_input' && settings.autoOpenInput) {
          if (inputPanel.classList.contains('hidden')) {
            openInputPanel();
            focusDraft();
          }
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
  const padFlash = $('pad-flash');
  const pointers = new Map();
  let mode = 'idle'; // idle | single | two | multi | done
  let dragActive = false;
  let longPressTimer = 0;
  let longPressFired = false;
  let singleStart = null;
  let singleMoved = 0;
  let tapCount = 1;
  let pendingDrag = false;
  let twoState = null;
  let multiState = null;
  let lastTap = { time: 0, x: 0, y: 0 };

  const buzz = () => { try { navigator.vibrate && navigator.vibrate(8); } catch (_) {} };

  // ------------------------------------------------------------------ touch trails
  const trailCanvas = $('pad-trail');
  const trailCtx = trailCanvas.getContext('2d');
  const TRAIL_HUES = [194, 268, 152, 332, 42];
  const TRAIL_LIFE = 460;
  const TRAIL_SPACING = 7;
  const trailSprites = new Map();
  const trailStrokes = [];
  const trailRipples = [];
  const trailActive = new Map();
  let trailRaf = 0;
  let trailW = 0;
  let trailH = 0;
  let trailDpr = 1;

  function makeTrailSprite(hue) {
    let sprite = trailSprites.get(hue);
    if (sprite) return sprite;
    sprite = document.createElement('canvas');
    sprite.width = sprite.height = 64;
    const g = sprite.getContext('2d');
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(255,255,255,.96)');
    grad.addColorStop(0.16, `hsla(${hue}, 100%, 84%, .96)`);
    grad.addColorStop(0.36, `hsla(${hue}, 100%, 68%, .62)`);
    grad.addColorStop(0.64, `hsla(${hue}, 100%, 62%, .2)`);
    grad.addColorStop(1, `hsla(${hue}, 100%, 60%, 0)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    trailSprites.set(hue, sprite);
    return sprite;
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

  function trailPoint(e) {
    const rect = pad.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function scheduleTrail() {
    if (!trailRaf) trailRaf = requestAnimationFrame(trailFrame);
  }

  function spawnRipple(x, y, hue, opts = {}) {
    trailRipples.push({
      x, y, hue,
      start: opts.start ?? performance.now(),
      life: opts.life ?? 480,
      r0: opts.r0 ?? 6,
      r1: opts.r1 ?? 48,
      width: opts.width ?? 2,
      alpha: opts.alpha ?? 0.8,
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
      if (stroke.active) used.add(stroke.hue);
    }
    let hue = TRAIL_HUES.find((h) => !used.has(h));
    if (hue === undefined) hue = TRAIL_HUES[trailStrokes.length % TRAIL_HUES.length];
    const stroke = {
      hue,
      points: [{ x, y, t: now, r: 2.1 }],
      active: true,
      x, y,
      lastX: x, lastY: y, lastT: now,
      downX: x, downY: y, downT: now,
      moved: false,
    };
    trailStrokes.push(stroke);
    trailActive.set(e.pointerId, stroke);
    // Soft press-in ring so even a quick touch immediately shows where it landed.
    spawnRipple(x, y, hue, { life: 320, r0: 4, r1: 28, width: 1.8, alpha: 0.48 });
  }

  function moveTrail(e) {
    const stroke = trailActive.get(e.pointerId);
    if (!stroke) return;
    const now = performance.now();
    const { x, y } = trailPoint(e);
    const downDx = x - stroke.downX;
    const downDy = y - stroke.downY;
    if (!stroke.moved && downDx * downDx + downDy * downDy > 144) stroke.moved = true;
    stroke.x = x;
    stroke.y = y;
    const dx = x - stroke.lastX;
    const dy = y - stroke.lastY;
    const dist = Math.hypot(dx, dy);
    if (dist >= TRAIL_SPACING) {
      const steps = Math.min(16, Math.max(1, Math.floor(dist / TRAIL_SPACING)));
      const dt = Math.max(1, now - stroke.lastT);
      const speed = dist / dt;
      const r = Math.min(4.1, 2.0 + Math.min(2.1, speed * 0.45));
      for (let i = 1; i <= steps; i++) {
        const f = i / steps;
        stroke.points.push({
          x: stroke.lastX + dx * f,
          y: stroke.lastY + dy * f,
          t: now - (1 - f) * Math.min(dt, 22),
          r,
        });
      }
      stroke.lastX = x;
      stroke.lastY = y;
      stroke.lastT = now;
    } else if (now - stroke.lastT >= 48) {
      stroke.points.push({ x, y, t: now, r: 2.1 });
      stroke.lastX = x;
      stroke.lastY = y;
      stroke.lastT = now;
    }
    scheduleTrail();
  }

  function endTrail(e, cancelled = false) {
    const stroke = trailActive.get(e.pointerId);
    if (!stroke) return;
    trailActive.delete(e.pointerId);
    stroke.active = false;
    const now = performance.now();
    if (!cancelled) {
      const { x, y } = trailPoint(e);
      stroke.x = x;
      stroke.y = y;
      if (!stroke.moved && now - stroke.downT < 550) {
        // Tap burst: a crisp ring + a delayed echo + a centered glow pop.
        spawnRipple(x, y, stroke.hue, {
          life: 560, r0: 8, r1: 66, width: 2.6, alpha: 0.95, flash: 46,
        });
        spawnRipple(x, y, stroke.hue, {
          start: now + 75, life: 560, r0: 6, r1: 44, width: 1.7, alpha: 0.52,
        });
      } else if (!stroke.moved) {
        spawnRipple(x, y, stroke.hue, { life: 420, r0: 6, r1: 44, width: 2, alpha: 0.7 });
      }
    }
    scheduleTrail();
  }

  function trailFrame(now) {
    trailRaf = 0;
    if (!trailW || !trailH) resizeTrailCanvas();
    trailCtx.setTransform(trailDpr, 0, 0, trailDpr, 0, 0);
    trailCtx.clearRect(0, 0, trailW, trailH);
    let alive = false;

    trailCtx.globalCompositeOperation = 'lighter';
    for (let i = trailStrokes.length - 1; i >= 0; i--) {
      const stroke = trailStrokes[i];
      let cut = 0;
      while (cut < stroke.points.length && now - stroke.points[cut].t > TRAIL_LIFE) cut++;
      if (cut) stroke.points.splice(0, cut);

      if (stroke.points.length) {
        alive = true;
        const sprite = makeTrailSprite(stroke.hue);
        for (const pt of stroke.points) {
          const k = 1 - (now - pt.t) / TRAIL_LIFE;
          if (k <= 0) continue;
          const size = pt.r * (0.65 + 0.55 * k) * 5.2;
          trailCtx.globalAlpha = k * k * 0.92;
          trailCtx.drawImage(sprite, pt.x - size / 2, pt.y - size / 2, size, size);
        }
      }
      if (stroke.active) {
        alive = true;
        const pulse = 0.5 + 0.5 * Math.sin(now / 105);
        const sprite = makeTrailSprite(stroke.hue);
        const size = (4.6 + pulse * 0.7) * 5.0;
        trailCtx.globalAlpha = 0.95;
        trailCtx.drawImage(sprite, stroke.x - size / 2, stroke.y - size / 2, size, size);
        trailCtx.globalAlpha = 0.9;
        trailCtx.fillStyle = 'rgba(255,255,255,.92)';
        trailCtx.beginPath();
        trailCtx.arc(stroke.x, stroke.y, 2.0 + pulse * 0.35, 0, Math.PI * 2);
        trailCtx.fill();
      }
      if (!stroke.active && !stroke.points.length) trailStrokes.splice(i, 1);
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
      const alpha = r.alpha * Math.pow(1 - k, 1.5);
      trailCtx.globalAlpha = 1;
      trailCtx.beginPath();
      trailCtx.arc(r.x, r.y, radius, 0, Math.PI * 2);
      trailCtx.strokeStyle = `hsla(${r.hue}, 100%, 66%, ${alpha * 0.22})`;
      trailCtx.lineWidth = r.width * 4 * (1 - k * 0.35);
      trailCtx.stroke();
      trailCtx.beginPath();
      trailCtx.arc(r.x, r.y, radius, 0, Math.PI * 2);
      trailCtx.strokeStyle = `hsla(${r.hue}, 100%, 78%, ${alpha})`;
      trailCtx.lineWidth = r.width * (1 - k * 0.45);
      trailCtx.stroke();
      if (r.flash) {
        const fs = r.flash * (0.65 + 0.75 * (1 - k));
        trailCtx.globalAlpha = alpha * Math.max(0, 1 - k * 2.2);
        const sprite = makeTrailSprite(r.hue);
        trailCtx.drawImage(sprite, r.x - fs / 2, r.y - fs / 2, fs, fs);
        trailCtx.globalAlpha = 1;
      }
    }

    trailCtx.globalAlpha = 1;
    trailCtx.globalCompositeOperation = 'source-over';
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

  function flashPad(kind, e) {
    padFlash.style.setProperty('--fx', '50%');
    padFlash.style.setProperty('--fy', '50%');
    padFlash.classList.toggle('on', kind !== 'none');
    setTimeout(() => padFlash.classList.remove('on'), 90);
  }

  function beginDrag() {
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
    send({ type: 'click', button: 'right' });
    flashPad('right', e);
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
        now - lastTap.time < 400 &&
        Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 48;
      tapCount = isSecondTap ? 2 : 1;
      pendingDrag = isSecondTap;
      clearTimeout(longPressTimer);
      if (!isSecondTap) {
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
      twoState = {
        startTime: now,
        lastX: c.x, lastY: c.y, lastT: now,
        moved: 0, zoomAcc: 0,
        lastSpread: spread(),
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
      if (pendingDrag && !dragActive && singleMoved > 5) {
        // second tap held and moved → drag
        pendingDrag = false;
        beginDrag();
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

      // Pinch: change in finger spread zooms (Cmd + wheel on the Mac).
      const sp = spread();
      const dSpread = sp - twoState.lastSpread;
      twoState.lastSpread = sp;
      if (Math.abs(dSpread) > 0.8 && Math.abs(dSpread) > moved * 0.9) {
        twoState.zoomAcc += dSpread;
        if (Math.abs(twoState.zoomAcc) >= 4) {
          const z = Math.round(twoState.zoomAcc);
          twoState.zoomAcc -= z;
          send({ type: 'zoom', dy: z * (settings.scrollInvert ? -1 : 1) });
        }
      }

      // Scroll: finger movement moves the content in the same direction.
      if (twoState.moved > 6 && moved > 0) {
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
            flashPad('left', e);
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
          flashPad('left', e);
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
          flashPad('left', e);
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
            // Still inside the pointerup user gesture: iOS will show the keyboard.
            openInputPanel();
            focusDraft();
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
      } else if (!longPressFired && singleStart && singleMoved < 18) {
        if (pendingDrag && tapCount === 2) {
          // second tap lifted without moving → double click
          sendTapClick('left', 2);
          lastTap = { time: 0, x: 0, y: 0 };
          flashPad('left', e);
          buzz();
        } else if (tapCount === 1) {
          sendTapClick('left', 1);
          lastTap = { time: now, x: e.clientX, y: e.clientY };
          flashPad('left', e);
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

  function openInputPanel() {
    clearTimeout(panelHideTimer);
    if (panelAnim) { panelAnim.cancel(); panelAnim = null; }
    closingPanel = false;
    inputPanel.classList.remove('hidden', 'closing');
    keepAwake();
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
      // Focus inside the click gesture so iOS raises the keyboard immediately.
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
    updateSendLabel();
  });
  draft.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== draft) document.body.classList.remove('typing');
    }, 150);
  });
  draft.addEventListener('focusout', (e) => {
    if (closingPanel) return;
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

  // Keep the textarea focused (and the iOS keyboard up) when tapping buttons.
  for (const el of document.querySelectorAll('button')) {
    el.addEventListener('mousedown', (e) => e.preventDefault());
  }

  function focusDraft() {
    document.body.classList.add('typing');
    try { draft.focus({ preventScroll: true }); } catch (_) { draft.focus(); }
  }

  function flashEl(el) {
    el.classList.remove('flash-anim');
    void el.offsetWidth;
    el.classList.add('flash-anim');
  }

  function updateSendLabel() {
    $('btn-send').textContent = settings.enterAfterSend ? '发送 ⏎' : '发送';
  }

  $('btn-send').addEventListener('click', () => {
    const text = draft.value.trim();
    if (!text) {
      flashEl(draft);
      focusDraft();
      return;
    }
    send({ type: 'paste', text, enter: settings.enterAfterSend });
    draft.value = '';
    flashEl($('btn-send'));
    focusDraft();
  });

  $('btn-clear').addEventListener('click', () => {
    draft.value = '';
    focusDraft();
  });

  // ----------------------------------------------------------------- settings
  const sheet = $('settings-sheet');

  function syncSettingsUI() {
    $('set-touch-sens').value = settings.touchSens;
    $('out-touch-sens').textContent = Number(settings.touchSens).toFixed(1);
    $('set-scroll-sens').value = settings.scrollSens;
    $('out-scroll-sens').textContent = Number(settings.scrollSens).toFixed(1);
    $('set-scroll-invert').checked = !!settings.scrollInvert;
    $('set-enter').checked = !!settings.enterAfterSend;
    $('set-auto-input').checked = !!settings.autoOpenInput;
    updateSendLabel();
  }

  $('btn-settings').addEventListener('click', () => {
    syncSettingsUI();
    sheet.classList.remove('hidden');
  });
  $('settings-close').addEventListener('click', () => sheet.classList.add('hidden'));
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) sheet.classList.add('hidden');
  });

  $('set-touch-sens').addEventListener('input', (e) => {
    settings.touchSens = parseFloat(e.target.value);
    $('out-touch-sens').textContent = settings.touchSens.toFixed(1);
    saveSettings();
  });
  $('set-scroll-sens').addEventListener('input', (e) => {
    settings.scrollSens = parseFloat(e.target.value);
    $('out-scroll-sens').textContent = settings.scrollSens.toFixed(1);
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

  // -------------------------------------------------------------------- start
  syncSettingsUI();
  connect();
  keepAwake();
})();
