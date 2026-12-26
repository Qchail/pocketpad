/* PocketDeck phone client — touchpad, gyro air-mouse, dictation bridge. */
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

  // ---------------------------------------------------------------- settings
  const DEFAULTS = {
    touchSens: 1.7,
    gyroSens: 1.0,
    gyroInvertX: false,
    gyroInvertY: false,
    scrollSens: 1.0,
    scrollInvert: false,
    enterAfterSend: true,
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

  function setConnected(on) {
    wsReady = on;
    $('status-dot').classList.toggle('on', on);
    $('conn-label').textContent = on ? '已连接' : '未连接';
  }

  function showPairWarning() {
    $('pair-warning').classList.remove('hidden');
  }

  function connect() {
    if (!token) {
      showPairWarning();
      $('conn-label').textContent = '未配对';
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws?t=${encodeURIComponent(token)}`);
    ws.onopen = () => {
      retryMs = 400;
      failCount = 0;
      setConnected(true);
      $('pair-warning').classList.add('hidden');
      send({ type: 'ping', t: Date.now() });
    };
    ws.onclose = () => {
      setConnected(false);
      failCount += 1;
      if (failCount >= 4) showPairWarning();
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 1.6, 4000);
    };
    ws.onerror = () => {
      try { ws.close(); } catch (_) {}
    };
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'pong') lastPong = Date.now();
      } catch (_) {}
    };
  }
  let lastPong = 0;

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

  function frame(now) {
    gyroTick(now);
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
  document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });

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
  let twoState = null;
  let multiState = null;
  let lastTap = { time: 0, x: 0, y: 0 };

  const buzz = () => { try { navigator.vibrate && navigator.vibrate(8); } catch (_) {} };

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
  }

  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try { pad.setPointerCapture(e.pointerId); } catch (_) {}
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    keepAwake();
    stopMomentum();
    const now = performance.now();

    if (pointers.size === 1) {
      mode = 'single';
      singleStart = { x: e.clientX, y: e.clientY, time: now };
      singleMoved = 0;
      longPressFired = false;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(() => {
        if (mode === 'single' && pointers.size === 1 && !longPressFired && !dragActive && singleMoved < 14) {
          beginDrag();
        }
      }, 360);
    } else if (pointers.size === 2) {
      clearTimeout(longPressTimer);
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
      endDrag();
      mode = 'multi';
      const c = centroid();
      multiState = { sx: c.x, sy: c.y, startTime: now, fired: false };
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
      singleMoved += Math.hypot(dx, dy);
      if (dragActive) {
        queueMove(dx * settings.touchSens * 1.15, dy * settings.touchSens * 1.15);
      } else if (singleMoved > 10) {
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
      const mx = c.x - multiState.sx;
      const my = c.y - multiState.sy;
      if (!multiState.fired && Math.hypot(mx, my) > 55) {
        let dir;
        if (Math.abs(mx) > Math.abs(my)) dir = mx > 0 ? 'right' : 'left';
        else dir = my > 0 ? 'down' : 'up';
        send({ type: 'gesture', name: 'swipe', dir });
        multiState.fired = true;
        flashPad('left', e);
        buzz();
      }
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
      if (pointers.size === 0) {
        resetTouch();
      } else if (pointers.size < 3) {
        // Remaining fingers must not turn into scroll/right-click.
        mode = 'done';
        multiState = null;
      }
      return;
    }

    if (mode === 'two') {
      if (pointers.size > 0) return; // wait for all fingers to lift
      if (twoState) {
        if (!cancelled && now - twoState.startTime < 420 && twoState.moved < 10) {
          send({ type: 'click', button: 'right' });
          flashPad('right', e);
          buzz();
        } else if (!cancelled) {
          startMomentum(twoState);
        }
      }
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
      } else if (singleStart && singleMoved < 12 && !longPressFired && now - singleStart.time < 320) {
        const isDouble =
          now - lastTap.time < 300 &&
          Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40;
        if (isDouble) {
          send({ type: 'click', button: 'left', count: 2 });
          lastTap = { time: 0, x: 0, y: 0 };
        } else {
          send({ type: 'click', button: 'left' });
          lastTap = { time: now, x: e.clientX, y: e.clientY };
        }
        flashPad('left', e);
        buzz();
      }
      resetTouch();
      return;
    }
  }

  pad.addEventListener('pointerup', onPointerEnd);
  pad.addEventListener('pointercancel', onPointerEnd);
  pad.addEventListener('contextmenu', (e) => e.preventDefault());

  // --------------------------------------------------------------------- gyro
  let gyroActive = false;
  let gyroRate = null;
  let gyroLast = 0;
  const gyroSmooth = { x: 0, y: 0 };
  const GYRO_GAIN = 7.5; // px per degree of rotation
  const GYRO_DEADZONE = 1.2; // deg/s

  function setGyroUI(on, msg) {
    const btn = $('btn-gyro');
    btn.classList.toggle('on', on);
    btn.textContent = on ? '🕹 体感空鼠：开' : '🕹 体感空鼠：关';
    $('gyro-status').textContent = msg || (on ? '移动手机即可移动光标' : '未开启');
  }

  function onMotion(e) {
    const r = e.rotationRate;
    if (!r) return;
    gyroRate = { alpha: r.alpha || 0, beta: r.beta || 0, gamma: r.gamma || 0 };
  }

  function gyroTick(now) {
    if (!gyroActive || !gyroRate) return;
    const dt = Math.min(Math.max((now - gyroLast) / 1000, 0), 0.05);
    gyroLast = now;
    if (dt <= 0) return;

    let yaw = gyroRate.gamma;   // rotating phone left/right around its vertical axis
    let pitch = gyroRate.beta;  // tilting phone up/down
    if (Math.abs(yaw) < GYRO_DEADZONE) yaw = 0;
    if (Math.abs(pitch) < GYRO_DEADZONE) pitch = 0;

    gyroSmooth.x = gyroSmooth.x * 0.55 + yaw * 0.45;
    gyroSmooth.y = gyroSmooth.y * 0.55 + pitch * 0.45;

    const gain = GYRO_GAIN * settings.gyroSens * dt;
    let dx = gyroSmooth.x * gain;
    let dy = gyroSmooth.y * gain;
    if (settings.gyroInvertX) dx = -dx;
    if (settings.gyroInvertY) dy = -dy;
    if (dx || dy) queueMove(dx, dy);
  }

  async function enableGyro() {
    if (!window.isSecureContext) {
      setGyroUI(false, '需通过 HTTPS 打开才能读取陀螺仪');
      return false;
    }
    if (typeof DeviceMotionEvent === 'undefined') {
      setGyroUI(false, '此浏览器不支持陀螺仪');
      return false;
    }
    try {
      if (typeof DeviceMotionEvent.requestPermission === 'function') {
        const res = await DeviceMotionEvent.requestPermission();
        if (res !== 'granted') {
          setGyroUI(false, '陀螺仪权限被拒绝（可在 设置→Safari 里重置）');
          return false;
        }
      }
    } catch (err) {
      setGyroUI(false, '陀螺仪授权失败：' + (err && err.message ? err.message : err));
      return false;
    }
    window.addEventListener('devicemotion', onMotion, { passive: true });
    gyroActive = true;
    gyroLast = performance.now();
    gyroSmooth.x = 0;
    gyroSmooth.y = 0;
    setGyroUI(true);
    keepAwake();
    return true;
  }

  function disableGyro() {
    gyroActive = false;
    gyroRate = null;
    window.removeEventListener('devicemotion', onMotion);
    setGyroUI(false);
  }

  $('btn-gyro').addEventListener('click', async () => {
    if (gyroActive) {
      disableGyro();
      return;
    }
    $('gyro-status').textContent = '请求权限…';
    await enableGyro();
  });

  // ---------------------------------------------------------------- voice I/O
  const draft = $('draft');

  draft.addEventListener('focus', () => {
    document.body.classList.add('typing');
    updateSendLabel();
  });
  draft.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== draft) document.body.classList.remove('typing');
    }, 150);
  });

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

  $('btn-dictate').addEventListener('click', focusDraft);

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

  $('btn-paste-only').addEventListener('click', () => {
    const text = draft.value.trim();
    if (!text) {
      focusDraft();
      return;
    }
    send({ type: 'paste', text, enter: false });
    focusDraft();
  });

  $('btn-clear').addEventListener('click', () => {
    draft.value = '';
    focusDraft();
  });

  $('btn-hide-kb').addEventListener('click', () => draft.blur());

  for (const el of document.querySelectorAll('[data-key]')) {
    el.addEventListener('click', () => send({ type: 'key', combo: el.dataset.key }));
  }

  // ----------------------------------------------------------------- settings
  const sheet = $('settings-sheet');

  function syncSettingsUI() {
    $('set-touch-sens').value = settings.touchSens;
    $('out-touch-sens').textContent = Number(settings.touchSens).toFixed(1);
    $('set-scroll-sens').value = settings.scrollSens;
    $('out-scroll-sens').textContent = Number(settings.scrollSens).toFixed(1);
    $('set-gyro-sens').value = settings.gyroSens;
    $('out-gyro-sens').textContent = Number(settings.gyroSens).toFixed(1);
    $('set-gyro-invert-x').checked = !!settings.gyroInvertX;
    $('set-gyro-invert-y').checked = !!settings.gyroInvertY;
    $('set-scroll-invert').checked = !!settings.scrollInvert;
    $('set-enter').checked = !!settings.enterAfterSend;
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
  $('set-gyro-sens').addEventListener('input', (e) => {
    settings.gyroSens = parseFloat(e.target.value);
    $('out-gyro-sens').textContent = settings.gyroSens.toFixed(1);
    saveSettings();
  });
  $('set-gyro-invert-x').addEventListener('change', (e) => {
    settings.gyroInvertX = e.target.checked;
    saveSettings();
  });
  $('set-gyro-invert-y').addEventListener('change', (e) => {
    settings.gyroInvertY = e.target.checked;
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

  // -------------------------------------------------------------------- start
  syncSettingsUI();
  connect();
  keepAwake();
})();
