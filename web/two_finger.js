/* Two-finger gesture classifier.
 *
 * Scroll and pinch zoom both start with two fingers on the touchpad, and the
 * first few frames are noisy (fingers rarely land or start moving at the same
 * instant). Decide from a short sliding window of motion instead of the first
 * frame, and require an unambiguous ratio between centroid travel (scroll)
 * and finger-spread change (pinch). The decision is locked for the rest of the
 * gesture so a scroll never flips into zoom mid-swipe, or vice versa.
 */
(function (root) {
  'use strict';

  const CFG = {
    sampleWindowMs: 110,
    minElapsedMs: 60,
    minWindowSpanMs: 32,
    minScrollTravel: 8,
    minZoomSpread: 11,
    scrollRatio: 1.25,
    zoomRatio: 1.35,
    zoomFingerMin: 2.5,
    anchoredZoomMs: 140,
    anchoredFingerMin: 10,
    fallbackMs: 240,
    fallbackMin: 12,
    fallbackRatio: 1.15,
  };

  function centroid(points) {
    let x = 0, y = 0;
    for (let i = 0; i < points.length; i++) {
      x += points[i].x;
      y += points[i].y;
    }
    const n = points.length || 1;
    return { x: x / n, y: y / n };
  }

  function spread(points) {
    if (points.length < 2) return 0;
    return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
  }

  function snapshot(points, now) {
    const copy = [];
    for (let i = 0; i < points.length; i++) {
      copy.push({ x: points[i].x, y: points[i].y });
    }
    const c = centroid(copy);
    return { t: now, points: copy, x: c.x, y: c.y, sp: spread(copy) };
  }

  function createTwoFinger(points, now) {
    const first = snapshot(points, now);
    return {
      startTime: now,
      startX: first.x,
      startY: first.y,
      startSpread: first.sp,
      samples: [first],
      gesture: null,
    };
  }

  function updateTwoFinger(state, points, now) {
    if (!state) return null;
    if (state.gesture) return state.gesture;
    if (!points || points.length !== 2) return null;

    const cur = snapshot(points, now);
    state.samples.push(cur);
    // Keep one sample just older than the window as the reference point.
    while (state.samples.length > 2 && now - state.samples[1].t > CFG.sampleWindowMs) {
      state.samples.shift();
    }
    if (state.samples.length > 80) state.samples.splice(1, state.samples.length - 80);

    const elapsed = now - state.startTime;
    if (elapsed < CFG.minElapsedMs) return null;

    const ref = state.samples[0];
    if (now - ref.t < CFG.minWindowSpanMs) return null;

    const transX = cur.x - ref.x;
    const transY = cur.y - ref.y;
    const trans = Math.hypot(transX, transY);
    const scaleSigned = cur.sp - ref.sp;
    const scale = Math.abs(scaleSigned);

    let decision = null;

    // Pinch zoom: finger spacing changes much faster than the midpoint
    // travels. Require the fingers to move apart/together along the finger
    // axis so one lagging finger early in a scroll cannot be mistaken for a
    // pinch; a deliberately anchored one-finger pinch qualifies after 140 ms.
    if (scale >= CFG.minZoomSpread && scale >= trans * CFG.zoomRatio) {
      const p0 = ref.points[0], p1 = ref.points[1];
      const q0 = cur.points[0], q1 = cur.points[1];
      const ax = p1.x - p0.x, ay = p1.y - p0.y;
      const len = Math.hypot(ax, ay);
      if (len > 1e-6) {
        const ux = ax / len, uy = ay / len;
        const d1 = (q0.x - p0.x) * ux + (q0.y - p0.y) * uy;
        const d2 = (q1.x - p1.x) * ux + (q1.y - p1.y) * uy;
        const expanding = (d2 - d1) * scaleSigned > 0;
        const bothApart =
          d1 * d2 < 0 &&
          Math.abs(d1) >= CFG.zoomFingerMin &&
          Math.abs(d2) >= CFG.zoomFingerMin;
        const oneAnchored =
          (Math.abs(d1) >= CFG.anchoredFingerMin && Math.abs(d2) <= CFG.zoomFingerMin) ||
          (Math.abs(d2) >= CFG.anchoredFingerMin && Math.abs(d1) <= CFG.zoomFingerMin);
        if (expanding && (bothApart || (elapsed >= CFG.anchoredZoomMs && oneAnchored))) {
          decision = 'zoom';
        }
      }
    }

    // Scroll: the midpoint travels clearly more than the spacing changes.
    if (!decision && trans >= CFG.minScrollTravel && trans >= scale * CFG.scrollRatio) {
      decision = 'scroll';
    }

    // If the motion stayed ambiguous (e.g. a pinch with centroid drift), fall
    // back to the dominant component of the whole gesture after a short wait.
    if (!decision && elapsed >= CFG.fallbackMs) {
      const fullTrans = Math.hypot(cur.x - state.startX, cur.y - state.startY);
      const fullScale = Math.abs(cur.sp - state.startSpread);
      if (Math.max(fullTrans, fullScale) >= CFG.fallbackMin) {
        if (fullScale >= fullTrans * CFG.fallbackRatio) decision = 'zoom';
        else if (fullTrans >= fullScale * CFG.fallbackRatio) decision = 'scroll';
      }
    }

    if (decision) state.gesture = decision;
    return decision;
  }

  root.PocketPadGestures = {
    createTwoFinger,
    updateTwoFinger,
    _config: CFG,
  };
})(typeof window !== 'undefined' ? window : globalThis);
