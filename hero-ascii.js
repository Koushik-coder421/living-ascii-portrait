(() => {
  'use strict';

  const heroCanvas = document.getElementById('hero-canvas');
  if (!heroCanvas) return;

  const ctx = heroCanvas.getContext('2d', { alpha: false });
  const GLYPHS = ['@', '#', '%', '*', '+', '=', '-', ':', '.', '/', '\\', '|', '0', '1'];
  const RAIN_GLYPHS = ['0', '1', ':', '.', '|', '/', '\\', '*', '+', '#'];

  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Mobile nav toggle
  const navToggle = document.getElementById('nav-toggle');
  const navMenu = document.getElementById('nav-menu');
  if (navToggle && navMenu) {
    navToggle.addEventListener('click', () => {
      const open = navMenu.classList.toggle('open');
      navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    navMenu.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', () => {
        navMenu.classList.remove('open');
        navToggle.setAttribute('aria-expanded', 'false');
      });
    });
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function hash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  // Hero portrait dimensions (centered symmetrical robo.jpg)
  const SRC_W = 800;
  const SRC_H = 800;
  const COLS = 160;
  const ROWS = 104;
  const CELL_W = SRC_W / COLS;
  const CELL_H = SRC_H / ROWS;
  const FACE_CX = SRC_W * 0.5;
  const FACE_CY = SRC_H * 0.40;

  let N = 0;
  let baseX = new Float32Array(0);
  let baseY = new Float32Array(0);
  let glyphIdx = new Uint8Array(0);
  let baseLum = new Uint8Array(0);
  let seed = new Float32Array(0);
  let offX = new Float32Array(0);
  let offY = new Float32Array(0);
  let velX = new Float32Array(0);
  let velY = new Float32Array(0);

  const BUCKETS = 12;
  const GREEN_PALETTE = Array.from({ length: BUCKETS }, (_, b) => {
    const t = b / (BUCKETS - 1);
    const r = Math.round(12 + t * 110);
    const g = Math.round(95 + t * 160);
    const bl = Math.round(8 + t * 55);
    return `rgb(${r},${g},${bl})`;
  });
  let bucketChar = Array.from({ length: BUCKETS }, () => new Uint8Array(0));
  let bucketX = Array.from({ length: BUCKETS }, () => new Float32Array(0));
  let bucketY = Array.from({ length: BUCKETS }, () => new Float32Array(0));
  const bucketCnt = new Int32Array(BUCKETS);

  function buildAsciiFromImage(img) {
    const samp = document.createElement('canvas');
    samp.width = COLS;
    samp.height = ROWS;
    const sCtx = samp.getContext('2d', { willReadFrequently: true });
    sCtx.imageSmoothingEnabled = true;
    sCtx.imageSmoothingQuality = 'high';
    sCtx.drawImage(img, 0, 0, COLS, ROWS);

    const rgba = sCtx.getImageData(0, 0, COLS, ROWS).data;
    const total = COLS * ROWS;
    const lumArr = new Float32Array(total);
    const rArr = new Float32Array(total);
    const gArr = new Float32Array(total);
    const bArr = new Float32Array(total);

    for (let i = 0; i < total; i++) {
      const p = i * 4;
      rArr[i] = rgba[p];
      gArr[i] = rgba[p + 1];
      bArr[i] = rgba[p + 2];
      lumArr[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    }

    // Sample corner background color
    const bgR = (rArr[0] + rArr[COLS - 1]) * 0.5;
    const bgG = (gArr[0] + gArr[COLS - 1]) * 0.5;
    const bgB = (bArr[0] + bArr[COLS - 1]) * 0.5;

    const cells = [];
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const i = r * COLS + c;
        const gx = c > 0 ? Math.abs(lumArr[i] - lumArr[i - 1]) : 0;
        const gy = r > 0 ? Math.abs(lumArr[i] - lumArr[i - COLS]) : 0;
        const grad = gx + gy;

        const bgDist = Math.hypot(rArr[i] - bgR, gArr[i] - bgG, bArr[i] - bgB);
        if (bgDist < 22 && grad < 14) continue;

        const v = clamp(lumArr[i] * 0.88 + grad * 1.35, 0, 255);
        if (v < 24) continue;

        const t = clamp((v - 24) / 231, 0, 1);
        const gIdx = Math.min(GLYPHS.length - 1, Math.floor((1 - t * 0.85) * (GLYPHS.length - 1)));
        cells.push([c, r, gIdx, Math.round(v)]);
      }
    }

    N = cells.length;
    baseX = new Float32Array(N);
    baseY = new Float32Array(N);
    glyphIdx = new Uint8Array(N);
    baseLum = new Uint8Array(N);
    seed = new Float32Array(N);
    offX = new Float32Array(N);
    offY = new Float32Array(N);
    velX = new Float32Array(N);
    velY = new Float32Array(N);

    for (let i = 0; i < N; i++) {
      const cell = cells[i];
      baseX[i] = (cell[0] + 0.5) * CELL_W;
      baseY[i] = (cell[1] + 0.5) * CELL_H;
      glyphIdx[i] = cell[2];
      baseLum[i] = cell[3];
      seed[i] = hash01(i * 1.37 + cell[0] * 3.1 + cell[1] * 7.7);
    }

    bucketChar = Array.from({ length: BUCKETS }, () => new Uint8Array(N));
    bucketX = Array.from({ length: BUCKETS }, () => new Float32Array(N));
    bucketY = Array.from({ length: BUCKETS }, () => new Float32Array(N));
  }

  // Realistic left-half photo layer (softly vignetted into #050505)
  const photoImg = new Image();
  let photoReady = false;
  const photoLayer = document.createElement('canvas');
  photoLayer.width = SRC_W;
  photoLayer.height = SRC_H;
  const pCtx = photoLayer.getContext('2d');

  photoImg.onload = () => {
    buildAsciiFromImage(photoImg);

    pCtx.clearRect(0, 0, SRC_W, SRC_H);
    pCtx.drawImage(photoImg, 0, 0, SRC_W, SRC_H);

    // Subtle dark-slate fade around outer top/left edges so photo blends into #050505
    pCtx.globalCompositeOperation = 'destination-in';
    const grad = pCtx.createRadialGradient(
      FACE_CX,
      FACE_CY + SRC_H * 0.12,
      SRC_W * 0.16,
      FACE_CX,
      FACE_CY + SRC_H * 0.12,
      SRC_W * 0.54
    );
    grad.addColorStop(0.0, 'rgba(0,0,0,1)');
    grad.addColorStop(0.72, 'rgba(0,0,0,0.92)');
    grad.addColorStop(1.0, 'rgba(0,0,0,0)');
    pCtx.fillStyle = grad;
    pCtx.fillRect(0, 0, SRC_W, SRC_H);
    pCtx.globalCompositeOperation = 'source-over';
    photoReady = true;
  };
  photoImg.src = 'images/robo.jpg';

  // Subtle Matrix digital rain columns
  const RAIN_COUNT = 34;
  const rainDrops = Array.from({ length: RAIN_COUNT }, (_, k) => ({
    xFrac: hash01(k * 7.3 + 1.1),
    yFrac: hash01(k * 13.9 + 2.7),
    speed: 0.12 + hash01(k * 5.1) * 0.22,
    len: 6 + Math.floor(hash01(k * 9.7) * 9),
    phase: hash01(k * 17.3) * 100,
  }));

  let cw = 600;
  let ch = 560;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  let projScale = 1;
  let projOffX = 0;
  let projOffY = 0;

  function resizeHero() {
    const rect = heroCanvas.getBoundingClientRect();
    cw = Math.max(240, Math.round(rect.width));
    ch = Math.max(240, Math.round(rect.height));
    dpr = Math.min(window.devicePixelRatio || 1, 2);

    heroCanvas.width = Math.round(cw * dpr);
    heroCanvas.height = Math.round(ch * dpr);

    projScale = Math.min((cw * 0.96) / SRC_W, (ch * 0.96) / SRC_H);
    projOffX = (cw - SRC_W * projScale) * 0.5;
    projOffY = ch - SRC_H * projScale;
  }

  resizeHero();
  window.addEventListener('resize', resizeHero);
  window.addEventListener('orientationchange', () => setTimeout(resizeHero, 120));
  if (typeof ResizeObserver === 'function') {
    const heroRo = new ResizeObserver(() => resizeHero());
    heroRo.observe(heroCanvas);
  }

  // Interactive cursor / touch state
  const ripples = [];
  const pointer = {
    sx: -9999,
    sy: -9999,
    px: -9999,
    py: -9999,
    normX: 0,
    normY: 0,
    active: false,
    cooldown: 0,
  };

  function updatePointerPos(clientX, clientY) {
    const rect = heroCanvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    pointer.sx = sx;
    pointer.sy = sy;
    pointer.px = (sx - projOffX) / projScale;
    pointer.py = (sy - projOffY) / projScale;
    pointer.normX = clamp((sx / cw - 0.5) * 2, -1, 1);
    pointer.normY = clamp((sy / ch - 0.5) * 2, -1, 1);
    pointer.active = true;

    if (!reducedMotion && pointer.cooldown <= 0) {
      if (ripples.length >= 6) ripples.shift();
      ripples.push({
        x: pointer.px,
        y: pointer.py,
        r: 6,
        maxR: 92,
        age: 0,
        life: 0.85,
      });
      pointer.cooldown = 0.12;
    }
  }

  function onPointerMove(e) {
    updatePointerPos(e.clientX, e.clientY);
  }

  function onPointerDown(e) {
    updatePointerPos(e.clientX, e.clientY);
    if (!reducedMotion) {
      if (ripples.length >= 6) ripples.shift();
      ripples.push({
        x: pointer.px,
        y: pointer.py,
        r: 8,
        maxR: 135,
        age: 0,
        life: 0.95,
      });
    }
  }

  function onPointerLeave() {
    pointer.active = false;
    pointer.normX = 0;
    pointer.normY = 0;
  }

  heroCanvas.addEventListener('pointermove', onPointerMove, { passive: true });
  heroCanvas.addEventListener('pointerdown', onPointerDown, { passive: true });
  heroCanvas.addEventListener('pointerleave', onPointerLeave, { passive: true });
  heroCanvas.addEventListener('pointercancel', onPointerLeave, { passive: true });

  // Animation loop state
  let rafId = null;
  let running = true;
  let lastTime = performance.now();
  let startTime = lastTime;
  let nextGlitchAt = 3.8;
  let glitchUntil = 0;
  let glitchBandY = 0.35;
  let glitchShift = 0;

  function renderHero(now) {
    if (!running) return;

    const dt = clamp((now - lastTime) * 0.001, 0.001, 0.05);
    lastTime = now;
    const elapsed = (now - startTime) * 0.001;
    pointer.cooldown = Math.max(0, pointer.cooldown - dt);

    for (let r = ripples.length - 1; r >= 0; r--) {
      const rp = ripples[r];
      rp.age += dt;
      const p = rp.age / rp.life;
      if (p >= 1) {
        ripples.splice(r, 1);
      } else {
        rp.r = 6 + (rp.maxR - 6) * (1 - (1 - p) * (1 - p));
      }
    }

    if (!reducedMotion && elapsed > nextGlitchAt) {
      glitchUntil = elapsed + 0.095;
      glitchBandY = 0.18 + hash01(elapsed * 13.7) * 0.58;
      glitchShift = (hash01(elapsed * 29.1) - 0.5) * 18;
      nextGlitchAt = elapsed + 3.6 + hash01(elapsed * 7.3) * 3.8;
    }
    const isGlitching = !reducedMotion && elapsed < glitchUntil;

    const breathY = reducedMotion ? 0 : Math.sin(elapsed * 1.25) * 1.8;
    const parallaxX = reducedMotion ? 0 : -pointer.normX * 5.5;
    const parallaxY = reducedMotion ? 0 : -pointer.normY * 4.0;
    const drawOffX = projOffX + parallaxX;
    const drawOffY = projOffY + parallaxY + breathY;
    const splitScreenX = drawOffX + FACE_CX * projScale;

    // 1. Clear background (#050505)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#050505';
    ctx.fillRect(0, 0, cw, ch);

    // 2. Subtle digital rain in background
    ctx.font = `500 12px "JetBrains Mono", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let k = 0; k < RAIN_COUNT; k++) {
      const d = rainDrops[k];
      const rx = d.xFrac * cw;
      const headY = ((d.yFrac + (reducedMotion ? 0 : elapsed * d.speed)) % 1.25) * ch - ch * 0.1;
      for (let s = 0; s < d.len; s++) {
        const gy = headY - s * 15;
        if (gy < -12 || gy > ch + 12) continue;
        const fade = (1 - s / d.len) * 0.28;
        ctx.fillStyle = s === 0 ? `rgba(170, 255, 160, ${fade * 1.4})` : `rgba(57, 255, 20, ${fade})`;
        const chIdx = Math.floor(d.phase + s * 3 + (reducedMotion ? 0 : elapsed * 4)) % RAIN_GLYPHS.length;
        ctx.fillText(RAIN_GLYPHS[chIdx], rx, gy);
      }
    }

    // 3. Left Half: Realistic robot portrait (clipped cleanly to left of split seam)
    if (photoReady) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitScreenX + 12, ch);
      ctx.clip();
      ctx.drawImage(photoLayer, drawOffX, drawOffY, SRC_W * projScale, SRC_H * projScale);

      const fadeGrad = ctx.createLinearGradient(splitScreenX - 24, 0, splitScreenX + 12, 0);
      fadeGrad.addColorStop(0, 'rgba(5, 5, 5, 0)');
      fadeGrad.addColorStop(1, 'rgba(5, 5, 5, 1)');
      ctx.fillStyle = fadeGrad;
      ctx.fillRect(splitScreenX - 24, 0, 38, ch);
      ctx.restore();
    }

    // 4. Right Half: Interactive Neon-Green ASCII Reconstruction
    bucketCnt.fill(0);
    const springK = 26.0;
    const damping = Math.exp(-dt * 8.0);
    const curRadius = 76;
    const curRadiusSq = curRadius * curRadius;

    for (let i = 0; i < N; i++) {
      const bx = baseX[i];
      const by = baseY[i];

      const seamAlpha = clamp((bx - (FACE_CX - 18)) / 28, 0, 1);
      if (seamAlpha <= 0.02) continue;

      let fx = 0;
      let fy = 0;
      let distort = 0;

      if (!reducedMotion && pointer.active) {
        const dx = bx + offX[i] - pointer.px;
        const dy = by + offY[i] - pointer.py;
        const d2 = dx * dx + dy * dy;
        if (d2 < curRadiusSq && d2 > 0.001) {
          const dist = Math.sqrt(d2);
          const fall = 1 - dist / curRadius;
          const sf = fall * fall * (3 - 2 * fall);
          const push = 320 * sf;
          fx += (dx / dist) * push;
          fy += (dy / dist) * push;
          distort = sf;
        }
      }

      if (!reducedMotion) {
        for (let r = 0; r < ripples.length; r++) {
          const rp = ripples[r];
          const dx = bx - rp.x;
          const dy = by - rp.y;
          const dist = Math.hypot(dx, dy);
          const band = Math.abs(dist - rp.r);
          if (band < 20 && dist > 1) {
            const w = Math.cos((band / 20) * Math.PI * 0.5);
            const env = (1 - rp.age / rp.life) * w * w;
            fx += (dx / dist) * 220 * env;
            fy += (dy / dist) * 220 * env;
            distort = Math.max(distort, env * 0.8);
          }
        }
      }

      const vx = (velX[i] + (fx - offX[i] * springK) * dt) * damping;
      const vy = (velY[i] + (fy - offY[i] * springK) * dt) * damping;
      let ox = offX[i] + vx * dt;
      let oy = offY[i] + vy * dt;
      const dMag = Math.hypot(ox, oy);
      if (dMag > 30) {
        ox *= 30 / dMag;
        oy *= 30 / dMag;
      }
      velX[i] = vx;
      velY[i] = vy;
      offX[i] = ox;
      offY[i] = oy;

      let sx = drawOffX + (bx + ox) * projScale;
      const sy = drawOffY + (by + oy) * projScale;
      if (sx < -14 || sx > cw + 14 || sy < -14 || sy > ch + 14) continue;

      if (isGlitching && Math.abs(sy / ch - glitchBandY) < 0.045) {
        sx += glitchShift;
      }

      const flicker = reducedMotion ? 0 : Math.sin(elapsed * (2.4 + seed[i] * 3.1) + seed[i] * 50) * 14;
      const lum = clamp((baseLum[i] + flicker + distort * 65) * seamAlpha, 0, 255);
      if (lum < 18) continue;

      let g = glyphIdx[i];
      if (distort > 0.25) {
        g = Math.floor(elapsed * 22 + seed[i] * 14) % GLYPHS.length;
      }

      const bIdx = clamp(Math.floor((lum / 255) * (BUCKETS - 1)), 0, BUCKETS - 1);
      const pos = bucketCnt[bIdx]++;
      bucketChar[bIdx][pos] = g;
      bucketX[bIdx][pos] = sx;
      bucketY[bIdx][pos] = sy;
    }

    const fontSize = Math.max(5.5, CELL_H * projScale * 1.12);
    ctx.font = `600 ${fontSize.toFixed(2)}px "JetBrains Mono", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let b = 0; b < BUCKETS; b++) {
      const cnt = bucketCnt[b];
      if (cnt === 0) continue;
      ctx.fillStyle = GREEN_PALETTE[b];
      const chars = bucketChar[b];
      const xs = bucketX[b];
      const ys = bucketY[b];
      for (let j = 0; j < cnt; j++) {
        ctx.fillText(GLYPHS[chars[j]], xs[j], ys[j]);
      }
    }

    // Subtle glowing split scan-line
    ctx.fillStyle = 'rgba(57, 255, 20, 0.22)';
    ctx.fillRect(splitScreenX - 0.5, Math.max(0, drawOffY + SRC_H * projScale * 0.08), 1, SRC_H * projScale * 0.84);

    rafId = requestAnimationFrame(renderHero);
  }

  function startLoop() {
    if (rafId !== null) return;
    resizeHero();
    running = true;
    lastTime = performance.now();
    rafId = requestAnimationFrame(renderHero);
  }

  function stopLoop() {
    running = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  window.__HERO_ASCII__ = {
    pause: stopLoop,
    resume: startLoop,
    destroy() {
      stopLoop();
      window.removeEventListener('resize', resizeHero);
      heroCanvas.removeEventListener('pointermove', onPointerMove);
      heroCanvas.removeEventListener('pointerdown', onPointerDown);
      heroCanvas.removeEventListener('pointerleave', onPointerLeave);
      heroCanvas.removeEventListener('pointercancel', onPointerLeave);
    },
    getStats() {
      return { running, cells: N, width: cw, height: ch, photoReady };
    }
  };

  startLoop();
})();
