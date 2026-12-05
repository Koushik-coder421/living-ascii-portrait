(() => {
  'use strict';

  // Region identifiers matching portrait-data.js
  const R_HAIR  = 1;
  const R_FACE  = 2;
  const R_EYE_L = 3;
  const R_EYE_R = 4;
  const R_BINDI = 5;
  const R_HAND  = 6;
  const R_BODY  = 7;

  const DEFAULT_RAMP = ' .,:;-~=+*!?#%@08&$';
  const FALL_GLYPHS = ['.', ':', ',', ';', '-', '~', '+', '*', '!', '?'];
  const LID_SKIN_RAMP = [4, 6, 7, 8, 9, 12, 13, 14, 15]; // smooth skin texture chars: ;-~=+*#%@0

  // Timeline constants (seconds)
  const PHASE1_END = 5.0;     // 0-5s: top-to-bottom portrait materialization
  const REVEAL_END = 7.0;     // 5-7s: 2-second full portrait reveal hold
  const ZOOM_END   = 10.4;    // 7-10.4s: smooth cinematic zoom toward face

  // Canvas setup
  const canvas = document.getElementById('wallpaper');
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

  // Offscreen lightweight bloom canvas (1/4 resolution) for subtle silver-white highlight glow
  const glowCanvas = document.createElement('canvas');
  const glowCtx = glowCanvas.getContext('2d', { alpha: true });

  // Monochrome / cool-silver & Neon-green (#39FF14) palette buckets (16 levels)
  const BUCKETS = 16;
  const PALETTE_WHITE = new Array(BUCKETS);
  const PALETTE_GREEN = new Array(BUCKETS);
  for (let i = 0; i < BUCKETS; i++) {
    const t = i / (BUCKETS - 1);
    const v = Math.round(32 + t * 223);
    const rW = Math.min(255, Math.round(v * (0.97 + 0.03 * t)));
    const gW = Math.min(255, Math.round(v * (0.985 + 0.015 * t)));
    const bW = Math.min(255, Math.round(v + (t > 0.65 ? (t - 0.65) * 10 : 0)));
    PALETTE_WHITE[i] = `rgb(${rW},${gW},${bW})`;

    const rG = Math.round(8 + t * 124);
    const gG = Math.round(52 + t * 203);
    const bG = Math.round(6 + t * 62);
    PALETTE_GREEN[i] = `rgb(${rG},${gG},${bG})`;
  }
  let activeTheme = 'white';

  function hash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function smootherstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  // =========================================================================
  // ACTIVE PORTRAIT STATE (Swappable via portrait-data.js or live photo upload)
  // =========================================================================
  let COLS = 220;
  let ROWS = 92;
  let SRC_W = 1024;
  let SRC_H = 576;
  let CELL_W = SRC_W / COLS;
  let CELL_H = SRC_H / ROWS;
  let RAMP = DEFAULT_RAMP;
  let RAMP_LEN = RAMP.length;

  let FACE_CX = SRC_W * 0.5;
  let FACE_CY = SRC_H * 0.4;
  let FACE_W = SRC_W * 0.22;
  let FACE_H = SRC_H * 0.28;
  let FACE_COUNT = 1;
  let EYE_MID_X = FACE_CX;
  let EYE_MID_Y = FACE_CY;
  let HAS_EYES = false;

  let SUBJ_MIN_X = 0;
  let SUBJ_MAX_X = SRC_W;
  let SUBJ_MIN_Y = 0;
  let SUBJ_MAX_Y = SRC_H;

  let N = 0;
  let baseX = new Float32Array(0);
  let baseY = new Float32Array(0);
  let baseIdx = new Uint8Array(0);
  let baseLum = new Uint8Array(0);
  let regionArr = new Uint8Array(0);
  let hairWeight = new Float32Array(0);
  let hairStrand = new Uint8Array(0);
  let hairZone = new Uint8Array(0);
  let eyeU = new Float32Array(0);
  let eyeV = new Float32Array(0);
  let isHairEdge = new Uint8Array(0);

  let seedA = new Float32Array(0);
  let seedB = new Float32Array(0);
  let seedC = new Float32Array(0);

  let spawnTime = new Float32Array(0);
  let lockTime = new Float32Array(0);
  let fallStartY = new Float32Array(0);
  let fallDriftX = new Float32Array(0);
  let floatHold = new Float32Array(0);

  let curOffX = new Float32Array(0);
  let curOffY = new Float32Array(0);
  let curVelX = new Float32Array(0);
  let curVelY = new Float32Array(0);

  let bucketChar = [];
  let bucketX = [];
  let bucketY = [];
  const bucketCnt = new Int32Array(BUCKETS);

  let glowChar = new Uint8Array(0);
  let glowX = new Float32Array(0);
  let glowY = new Float32Array(0);
  let glowAlpha = new Float32Array(0);
  let glowCnt = 0;

  const INTRO_PARTICLES = 135;
  let introP = [];
  let strayParticles = [];

  // =========================================================================
  // 1. VIEWPORT & CAMERA SYSTEM (Phase 2 Cinematic Face Zoom + Responsive Fit)
  // =========================================================================
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  const camera = {
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    baseScale: 1,
    baseOffsetX: 0,
    baseOffsetY: 0,
    zoomProgress: 0,

    resize() {
      const rect = canvas.getBoundingClientRect();
      vw = Math.max(1, Math.round(rect.width || (window.visualViewport ? window.visualViewport.width : window.innerWidth)));
      vh = Math.max(1, Math.round(rect.height || (window.visualViewport ? window.visualViewport.height : window.innerHeight)));
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);

      glowCanvas.width = Math.max(1, Math.round(vw * 0.28));
      glowCanvas.height = Math.max(1, Math.round(vh * 0.28));

      const activeW = Math.max(1, SUBJ_MAX_X - SUBJ_MIN_X);
      const activeH = Math.max(1, SUBJ_MAX_Y - SUBJ_MIN_Y);
      const isCompact = vw <= 768;
      const fillW = isCompact ? 0.99 : 0.94;
      const usableH = isCompact ? Math.max(1, vh - 68) : vh * 0.96;

      this.baseScale = Math.min(
        (vw * fillW) / activeW,
        usableH / activeH
      );
      const renderedH = activeH * this.baseScale;
      const anchorBottom = SUBJ_MAX_Y > SRC_H * 0.90 && renderedH >= vh * 0.82;

      this.baseOffsetX = vw * 0.5 - (SUBJ_MIN_X + SUBJ_MAX_X) * 0.5 * this.baseScale;
      this.baseOffsetY = anchorBottom
        ? vh - SRC_H * this.baseScale
        : (isCompact ? (vh - 54) * 0.5 : vh * 0.5) - (SUBJ_MIN_Y + SUBJ_MAX_Y) * 0.5 * this.baseScale;
    },

    update(elapsed) {
      const zp = smootherstep(REVEAL_END, ZOOM_END, elapsed);
      this.zoomProgress = zp;

      // Keep the entire photo framed with a gentle living breath (no cropping zoom)
      const targetScale = this.baseScale * 1.04;

      const postZoom = smoothstep(ZOOM_END, ZOOM_END + 2.5, elapsed);
      const breathZoom = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.34) * 0.015);
      const breathPanX = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.23) * 3.0);
      const breathPanY = postZoom * (Math.cos((elapsed - ZOOM_END) * 0.29) * 2.2);

      const curScale = this.baseScale + (targetScale - this.baseScale) * zp;
      const finalScale = curScale * (1 + breathZoom);

      const midX = (SUBJ_MIN_X + SUBJ_MAX_X) * 0.5;
      const midY = (SUBJ_MIN_Y + SUBJ_MAX_Y) * 0.5;
      const renderedH = Math.max(1, SUBJ_MAX_Y - SUBJ_MIN_Y) * finalScale;
      const anchorBottom = SUBJ_MAX_Y > SRC_H * 0.90 && renderedH >= vh * 0.82;
      const centerBaseY = vw <= 768 ? (vh - 54) * 0.5 : vh * 0.5;

      const targetOffsetX = vw * 0.5 - midX * finalScale + breathPanX;
      const targetOffsetY = (anchorBottom
        ? vh - SRC_H * finalScale
        : centerBaseY - midY * finalScale) + breathPanY;

      const startOX = this.baseOffsetX;
      const startOY = this.baseOffsetY;

      this.scale = finalScale;
      this.offsetX = startOX + (targetOffsetX - startOX) * zp;
      this.offsetY = startOY + (targetOffsetY - startOY) * zp;
    },

    screenToPortraitX(sx) {
      return (sx - this.offsetX) / this.scale;
    },

    screenToPortraitY(sy) {
      return (sy - this.offsetY) / this.scale;
    }
  };

  function computeWindState(t) {
    const gust = 0.72
      + 0.28 * Math.sin(t * 0.41)
      + 0.18 * Math.sin(t * 0.73 + 1.4)
      + 0.12 * Math.cos(t * 0.19 - 0.8);
    const crossDraft = Math.sin(t * 0.33 + 0.6) * 0.55 + Math.cos(t * 0.58) * 0.3;
    return { gust, crossDraft };
  }

  // =========================================================================
  // 2. REALISTIC ASCII EYES (BLINKING + GAZE TRACKING)
  // =========================================================================
  const eyeSystem = {
    blink: 0,
    blinkState: 'idle',
    blinkTimer: 0,
    nextBlinkIn: 6.25,
    doubleBlinkPending: false,
    forcedBlink: null,

    gazeX: 0,
    gazeY: 0,
    targetGazeX: 0,
    targetGazeY: 0,
    idleSaccadeTimer: 2.2,
    idleTargetX: 0,
    idleTargetY: 0,
    shimmerPulse: 0,

    reset() {
      this.blink = 0;
      this.blinkState = 'idle';
      this.blinkTimer = 0;
      this.nextBlinkIn = 6.25;
      this.doubleBlinkPending = false;
      this.gazeX = 0;
      this.gazeY = 0;
      this.targetGazeX = 0;
      this.targetGazeY = 0;
    },

    update(dt, elapsed, cursor) {
      if (!HAS_EYES) {
        this.blink = 0;
        this.shimmerPulse = 0;
        return;
      }

      // Eye blinking disabled so original eye appearance stays natural across all photos
      this.blink = 0;
      this.blinkState = 'idle';

      this.idleSaccadeTimer -= dt;
      if (this.idleSaccadeTimer <= 0) {
        this.idleSaccadeTimer = 2.2 + Math.random() * 3.6;
        this.idleTargetX = (Math.random() - 0.5) * 0.12;
        this.idleTargetY = (Math.random() - 0.5) * 0.07;
      }

      const cursorActiveWeight = cursor.active ? clamp(1 - cursor.idleTime / 4.5, 0, 1) : 0;
      if (cursorActiveWeight > 0.02 && elapsed > 4.2) {
        const dx = cursor.px - EYE_MID_X;
        const dy = cursor.py - EYE_MID_Y;
        const cx = Math.atan(dx / 155) * (2 / Math.PI) * 0.22;
        const cy = Math.atan(dy / 135) * (2 / Math.PI) * 0.14;
        this.targetGazeX = cx * cursorActiveWeight + this.idleTargetX * (1 - cursorActiveWeight);
        this.targetGazeY = cy * cursorActiveWeight + this.idleTargetY * (1 - cursorActiveWeight);
      } else {
        this.targetGazeX = this.idleTargetX;
        this.targetGazeY = this.idleTargetY;
      }

      const lerpRate = 1 - Math.exp(-dt * 5.8);
      this.gazeX += (this.targetGazeX - this.gazeX) * lerpRate;
      this.gazeY += (this.targetGazeY - this.gazeY) * lerpRate;

      this.shimmerPulse = 0.5 + 0.5 * Math.sin(elapsed * 2.15) * Math.cos(elapsed * 0.87 + 0.5);
    },

    evaluateEyeCell(i, origLum) {
      const u = eyeU[i];
      const v = eyeV[i];
      const b = this.blink;

      const lidTop = -1.06 + b * 1.76;
      const lidBot = 1.06 - b * 0.18;

      const dome = Math.cos(u * 1.25) * 34 + Math.sin((v + 0.55) * 1.25) * 24;
      const creaseShadow = smoothstep(-0.35, -1.0, v) * 36;
      const microTex = (seedA[i] - 0.5) * 14;
      const lidSkinLum = clamp(154 + dome - creaseShadow + microTex, 68, 212);

      if (v < lidTop - 0.19) {
        return { lum: lidSkinLum, shimmer: 0, isLidSkin: true };
      }

      if (b > 0.05 && v <= lidTop + 0.18) {
        const edgeDist = Math.abs(v - lidTop) / 0.185;
        const lashLum = 8 + edgeDist * edgeDist * 42;
        return { lum: lashLum, shimmer: 0, isLidSkin: false };
      }

      if (b > 0.18 && v > lidBot) {
        return { lum: clamp(lidSkinLum * 0.90, 58, 185), shimmer: 0, isLidSkin: true };
      }

      let lum = origLum;
      const gx = this.gazeX;
      const gy = this.gazeY;

      const restU = -0.05;
      const restV = -0.04;
      const irisRU = 0.42;
      const irisRV = 0.66;

      const dRest = Math.hypot((u - restU) / irisRU, (v - restV) / irisRV);
      const dNew = Math.hypot((u - (restU + gx)) / irisRU, (v - (restV + gy)) / irisRV);

      const mRest = 1 - smoothstep(0.55, 1.15, dRest);
      const mNew = 1 - smoothstep(0.55, 1.15, dNew);

      const deltaIris = mNew - mRest;
      lum -= deltaIris * 96;

      if (deltaIris < -0.08) {
        lum = Math.max(lum, 138 + (-deltaIris) * 50);
      }

      const catchU = restU + gx + 0.18;
      const catchV = restV + gy - 0.22;
      const dCatch = Math.hypot((u - catchU) / 0.25, (v - catchV) / 0.36);
      const catchAmt = (1 - smoothstep(0.0, 1.0, dCatch)) * (1 - b);

      const shimmerStrength = catchAmt * (0.72 + 0.28 * this.shimmerPulse);
      lum += catchAmt * (52 + 24 * this.shimmerPulse);

      if (b > 0.05) {
        const shadowNearLid = 1 - smoothstep(0.18, 0.56, v - lidTop);
        lum *= (1 - shadowNearLid * 0.35 * b);
      }

      return { lum: clamp(lum, 0, 255), shimmer: shimmerStrength, isLidSkin: false };
    }
  };

  // =========================================================================
  // 3. INTERACTIVE CURSOR + RIPPLE WAVES
  // =========================================================================
  const MAX_RIPPLES = 8;
  const ripples = [];

  const cursor = {
    sx: -9999,
    sy: -9999,
    px: -9999,
    py: -9999,
    prevPx: -9999,
    prevPy: -9999,
    vx: 0,
    vy: 0,
    speed: 0,
    active: false,
    idleTime: 10,
    rippleCooldown: 0,

    onMove(clientX, clientY) {
      this.sx = clientX;
      this.sy = clientY;
      this.active = true;
      this.idleTime = 0;
    },

    onLeave() {
      this.active = false;
      this.vx = 0;
      this.vy = 0;
      this.speed = 0;
    },

    update(dt) {
      this.idleTime += dt;
      this.rippleCooldown = Math.max(0, this.rippleCooldown - dt);

      if (this.active) {
        const newPx = camera.screenToPortraitX(this.sx);
        const newPy = camera.screenToPortraitY(this.sy);
        if (this.prevPx < -5000) {
          this.prevPx = newPx;
          this.prevPy = newPy;
        }
        const rawVx = (newPx - this.prevPx) / Math.max(dt, 0.008);
        const rawVy = (newPy - this.prevPy) / Math.max(dt, 0.008);
        const damp = 1 - Math.exp(-dt * 12);
        this.vx += (clamp(rawVx, -900, 900) - this.vx) * damp;
        this.vy += (clamp(rawVy, -900, 900) - this.vy) * damp;
        this.speed = Math.hypot(this.vx, this.vy);
        this.px = newPx;
        this.py = newPy;
        this.prevPx = newPx;
        this.prevPy = newPy;

        if (this.speed > 55 && this.rippleCooldown <= 0) {
          if (ripples.length >= MAX_RIPPLES) ripples.shift();
          ripples.push({
            x: newPx,
            y: newPy,
            radius: 10,
            maxRadius: 95 + Math.min(85, this.speed * 0.14),
            strength: Math.min(1.0, 0.35 + this.speed / 480),
            age: 0,
            life: 0.95,
          });
          this.rippleCooldown = 0.11;
        }
      } else {
        const decay = Math.exp(-dt * 7);
        this.vx *= decay;
        this.vy *= decay;
        this.speed *= decay;
        this.prevPx = -9999;
        this.prevPy = -9999;
      }

      for (let r = ripples.length - 1; r >= 0; r--) {
        const rp = ripples[r];
        rp.age += dt;
        const p = rp.age / rp.life;
        if (p >= 1) {
          ripples.splice(r, 1);
        } else {
          rp.radius = 10 + (rp.maxRadius - 10) * (1 - (1 - p) * (1 - p));
        }
      }
    }
  };

  window.addEventListener('pointermove', (e) => {
    if (!isPortraitActive) return;
    cursor.onMove(e.clientX, e.clientY);
  }, { passive: true });
  window.addEventListener('pointerdown', (e) => {
    if (!isPortraitActive) return;
    if (e.target && (e.target.closest('#photo-controls') || e.target.closest('#landing'))) return;
    cursor.onMove(e.clientX, e.clientY);
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({
      x: camera.screenToPortraitX(e.clientX),
      y: camera.screenToPortraitY(e.clientY),
      radius: 8,
      maxRadius: 155,
      strength: 1.0,
      age: 0,
      life: 1.1,
    });
  }, { passive: true });
  window.addEventListener('pointerleave', () => cursor.onLeave(), { passive: true });
  window.addEventListener('blur', () => cursor.onLeave(), { passive: true });

  // =========================================================================
  // 4. PORTRAIT LOADER (Initializes cell buffers & resets animation)
  // =========================================================================
  let startTime = performance.now();
  let lastTime = startTime;
  let manualElapsed = null;
  let isPortraitActive = false;

  function loadPortraitData(data) {
    if (!data || !data.cells) return;

    COLS = data.cols;
    ROWS = data.rows;
    SRC_W = data.srcW;
    SRC_H = data.srcH;
    CELL_W = SRC_W / COLS;
    CELL_H = SRC_H / ROWS;
    RAMP = data.ramp || DEFAULT_RAMP;
    RAMP_LEN = RAMP.length;

    FACE_CX = (data.faceCenter ? data.faceCenter[0] : 0.5) * SRC_W;
    FACE_CY = (data.faceCenter ? data.faceCenter[1] : 0.4) * SRC_H;
    FACE_W = (data.faceSize ? data.faceSize[0] : 0.22) * SRC_W;
    FACE_H = (data.faceSize ? data.faceSize[1] : 0.28) * SRC_H;
    FACE_COUNT = typeof data.faceCount === 'number' ? data.faceCount : 1;

    const leftEye = data.eyes && data.eyes.left;
    const rightEye = data.eyes && data.eyes.right;
    HAS_EYES = Boolean(leftEye && rightEye && leftEye.rx > 0.001 && rightEye.rx > 0.001);
    EYE_MID_X = HAS_EYES ? ((leftEye.cx + rightEye.cx) * 0.5) * SRC_W : FACE_CX;
    EYE_MID_Y = HAS_EYES ? ((leftEye.cy + rightEye.cy) * 0.5) * SRC_H : FACE_CY;

    const rawCells = data.cells;
    N = rawCells.length;

    baseX = new Float32Array(N);
    baseY = new Float32Array(N);
    baseIdx = new Uint8Array(N);
    baseLum = new Uint8Array(N);
    regionArr = new Uint8Array(N);
    hairWeight = new Float32Array(N);
    hairStrand = new Uint8Array(N);
    hairZone = new Uint8Array(N);
    eyeU = new Float32Array(N);
    eyeV = new Float32Array(N);
    isHairEdge = new Uint8Array(N);

    seedA = new Float32Array(N);
    seedB = new Float32Array(N);
    seedC = new Float32Array(N);

    spawnTime = new Float32Array(N);
    lockTime = new Float32Array(N);
    fallStartY = new Float32Array(N);
    fallDriftX = new Float32Array(N);
    floatHold = new Float32Array(N);

    curOffX = new Float32Array(N);
    curOffY = new Float32Array(N);
    curVelX = new Float32Array(N);
    curVelY = new Float32Array(N);

    const hairEdgeIndices = [];
    let minX = SRC_W;
    let maxX = 0;
    let minY = SRC_H;
    let maxY = 0;

    for (let i = 0; i < N; i++) {
      const cell = rawCells[i];
      const col = cell[0];
      const row = cell[1];
      const idx = cell[2];
      const lum = cell[3];
      const reg = cell[4];
      const hw = cell[5] / 100;
      const hs = cell[6];
      const hz = cell[7];
      const uOrEdge = cell[8];
      const vInt = cell[9];

      const x = (col + 0.5) * CELL_W;
      const y = (row + 0.5) * CELL_H;
      baseX[i] = x;
      baseY[i] = y;
      baseIdx[i] = idx;
      baseLum[i] = lum;
      regionArr[i] = reg;
      hairWeight[i] = hw;
      hairStrand[i] = hs;
      hairZone[i] = hz;

      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      if (reg === R_EYE_L || reg === R_EYE_R) {
        eyeU[i] = uOrEdge / 100;
        eyeV[i] = vInt / 100;
      } else if (reg === R_HAIR && uOrEdge === 1) {
        isHairEdge[i] = 1;
        hairEdgeIndices.push(i);
      }

      const r1 = hash01(i * 1.13 + row * 7.3 + col * 3.1);
      const r2 = hash01(i * 2.71 + col * 11.9 + row * 1.7);
      const r3 = hash01(i * 4.37 + row * 5.9 + col * 13.3);
      seedA[i] = r1;
      seedB[i] = r2;
      seedC[i] = r3;

      const rowFrac = row / Math.max(1, ROWS - 1);
      const colWave = Math.sin(col * 0.075 + row * 0.04) * 0.14 + (r1 - 0.5) * 0.24;
      const targetT = 0.58 + rowFrac * 4.05 + colWave;
      const fallDur = 0.58 + r2 * 0.68;

      lockTime[i] = clamp(targetT, 0.35, PHASE1_END - 0.06);
      spawnTime[i] = Math.max(0.02, lockTime[i] - fallDur);
      fallStartY[i] = -(115 + r3 * 225 + (1 - rowFrac) * 55);
      fallDriftX[i] = (r1 - 0.5) * 56;
      floatHold[i] = r3 > 0.76 ? (0.14 + (r3 - 0.76) * 0.72) : 0;
    }

    if (N === 0) {
      minX = 0; maxX = SRC_W; minY = 0; maxY = SRC_H;
    }
    SUBJ_MIN_X = Math.max(0, minX - CELL_W);
    SUBJ_MAX_X = Math.min(SRC_W, maxX + CELL_W);
    SUBJ_MIN_Y = Math.max(0, minY - CELL_H);
    SUBJ_MAX_Y = Math.min(SRC_H, maxY + CELL_H);

    bucketChar = Array.from({ length: BUCKETS }, () => new Uint8Array(N));
    bucketX = Array.from({ length: BUCKETS }, () => new Float32Array(N));
    bucketY = Array.from({ length: BUCKETS }, () => new Float32Array(N));

    glowChar = new Uint8Array(N);
    glowX = new Float32Array(N);
    glowY = new Float32Array(N);
    glowAlpha = new Float32Array(N);

    const spanX = Math.max(1, SUBJ_MAX_X - SUBJ_MIN_X);
    introP = Array.from({ length: INTRO_PARTICLES }, (_, k) => ({
      x: SUBJ_MIN_X + hash01(k * 9.1) * spanX,
      y: -hash01(k * 5.7) * (SRC_H * 0.65),
      speed: 90 + hash01(k * 3.3) * 155,
      swayAmp: 3 + hash01(k * 7.9) * 8,
      swayFreq: 1.2 + hash01(k * 2.1) * 1.8,
      phase: hash01(k * 13.7) * Math.PI * 2,
      glyphIdx: 1 + Math.floor(hash01(k * 17.3) * 5),
      lum: 75 + Math.floor(hash01(k * 19.1) * 115),
    }));

    strayParticles = [];
    if (hairEdgeIndices.length > 0) {
      const STRAY_COUNT = 54;
      for (let k = 0; k < STRAY_COUNT; k++) {
        const homeIdx = hairEdgeIndices[Math.floor(hash01(k * 11.7 + 3.1) * hairEdgeIndices.length)];
        strayParticles.push({
          homeIdx,
          phase: hash01(k * 6.3 + 1.9) * 14.0,
          period: 4.8 + hash01(k * 8.9) * 4.4,
          driftX: (baseX[homeIdx] < FACE_CX ? -1 : 1) * (16 + hash01(k * 4.7) * 38),
          driftY: -8 + hash01(k * 15.1) * 34,
          curlFreq: 1.4 + hash01(k * 3.9) * 1.6,
          glyphIdx: 1 + Math.floor(hash01(k * 19.3) * 6),
        });
      }
    }

    ripples.length = 0;
    eyeSystem.reset();
    camera.resize();
    startTime = performance.now();
    lastTime = startTime;
  }

  // =========================================================================
  // 5. IN-BROWSER PHOTO -> LIVING ASCII PORTRAIT CONVERTER
  // =========================================================================
  function buildIntegral(src, rows, cols) {
    const stride = cols + 1;
    const ii = new Float32Array((rows + 1) * stride);
    for (let r = 0; r < rows; r++) {
      let rowSum = 0;
      const rOff = r * cols;
      const iPrev = r * stride;
      const iCurr = (r + 1) * stride;
      for (let c = 0; c < cols; c++) {
        rowSum += src[rOff + c];
        ii[iCurr + c + 1] = ii[iPrev + c + 1] + rowSum;
      }
    }
    return ii;
  }

  function boxMean(ii, rows, cols, y0, y1, x0, x1) {
    y0 = clamp(y0 | 0, 0, rows);
    y1 = clamp(y1 | 0, 0, rows);
    x0 = clamp(x0 | 0, 0, cols);
    x1 = clamp(x1 | 0, 0, cols);
    if (y1 <= y0 || x1 <= x0) return 0;
    const stride = cols + 1;
    const sum = ii[y1 * stride + x1] - ii[y0 * stride + x1] - ii[y1 * stride + x0] + ii[y0 * stride + x0];
    return sum / ((y1 - y0) * (x1 - x0));
  }

  function boxBlur2D(src, rows, cols, radius) {
    const tmp = new Float32Array(rows * cols);
    const dst = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r++) {
      const off = r * cols;
      for (let c = 0; c < cols; c++) {
        let sum = 0;
        let cnt = 0;
        const c0 = Math.max(0, c - radius);
        const c1 = Math.min(cols - 1, c + radius);
        for (let k = c0; k <= c1; k++) {
          sum += src[off + k];
          cnt++;
        }
        tmp[off + c] = sum / cnt;
      }
    }
    for (let r = 0; r < rows; r++) {
      const r0 = Math.max(0, r - radius);
      const r1 = Math.min(rows - 1, r + radius);
      for (let c = 0; c < cols; c++) {
        let sum = 0;
        let cnt = 0;
        for (let k = r0; k <= r1; k++) {
          sum += tmp[k * cols + c];
          cnt++;
        }
        dst[r * cols + c] = sum / cnt;
      }
    }
    return dst;
  }

  function sampleMinRgbDist(R, G, B, total, samples) {
    const out = new Float32Array(total);
    const kCount = samples.length / 3;
    if (kCount === 0) return out;
    for (let i = 0; i < total; i++) {
      const r = R[i];
      const g = G[i];
      const b = B[i];
      let best = 1e12;
      for (let k = 0; k < kCount; k++) {
        const idx = k * 3;
        const dr = r - samples[idx];
        const dg = g - samples[idx + 1];
        const db = b - samples[idx + 2];
        const d2 = dr * dr + dg * dg + db * db;
        if (d2 < best) best = d2;
      }
      out[i] = Math.sqrt(best) / 255.0;
    }
    return out;
  }

  function convertImageToPortraitData(img) {
    const imgW = img.width;
    const imgH = img.height;
    const aspect = imgW / Math.max(1, imgH);
    const CHAR_ASPECT = 0.65;
    const TARGET_CELLS = 18500;

    const rows = clamp(Math.round(Math.sqrt(TARGET_CELLS * CHAR_ASPECT / aspect)), 68, 145);
    const cols = clamp(Math.round(rows * aspect / CHAR_ASPECT), 90, 260);
    const scale = 800 / Math.max(imgW, imgH);
    const srcW = Math.max(200, Math.round(imgW * scale));
    const srcH = Math.max(200, Math.round(imgH * scale));

    const off = document.createElement('canvas');
    off.width = cols;
    off.height = rows;
    const octx = off.getContext('2d', { willReadFrequently: true });
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(img, 0, 0, cols, rows);

    const rgba = octx.getImageData(0, 0, cols, rows).data;
    const total = rows * cols;
    const R = new Float32Array(total);
    const G = new Float32Array(total);
    const B = new Float32Array(total);
    const Y = new Float32Array(total);
    const skin = new Float32Array(total);
    const isSkinMask = new Uint8Array(total);

    let skinSum = 0;
    for (let i = 0; i < total; i++) {
      const p = i * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      R[i] = r;
      G[i] = g;
      B[i] = b;
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      Y[i] = y;
      const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (r > g && r > b && cr >= 132 && cb <= 130 && sat >= 12) {
        isSkinMask[i] = 1;
        if (cr <= 178 && cb >= 75 && cr - cb >= 10 && sat >= 14 && y >= 25) {
          skin[i] = 1;
          skinSum++;
        }
      }
    }

    const grad = new Float32Array(total);
    const gxRaw = new Float32Array(total);
    for (let r = 0; r < rows; r++) {
      const rOff = r * cols;
      for (let c = 0; c < cols; c++) {
        const idx = rOff + c;
        const gx = c > 0 ? Math.abs(Y[idx] - Y[idx - 1]) : 0;
        const gy = r > 0 ? Math.abs(Y[idx] - Y[idx - cols]) : 0;
        gxRaw[idx] = gx;
        grad[idx] = clamp((gx + gy) / 40.0, 0, 1);
      }
    }

    // Border samples for background distance
    const borderRgbList = [];
    const topRows = Math.max(2, Math.floor(rows / 25));
    const sideCols = Math.max(2, Math.floor(cols / 24));
    const maxSideRow = Math.floor(rows * 0.90);
    for (let r = 0; r < maxSideRow; r++) {
      for (let c = 0; c < cols; c++) {
        if (r < topRows || c < sideCols || c >= cols - sideCols) {
          const i = r * cols + c;
          borderRgbList.push(R[i], G[i], B[i]);
        }
      }
    }
    const bStep = Math.max(1, Math.floor((borderRgbList.length / 3) / 90));
    const bSamp = [];
    for (let k = 0; k < borderRgbList.length / 3; k += bStep) {
      const idx = k * 3;
      bSamp.push(borderRgbList[idx], borderRgbList[idx + 1], borderRgbList[idx + 2]);
    }
    const minBdist = sampleMinRgbDist(R, G, B, total, bSamp);
    const bdistClip = new Float32Array(total);
    const YNorm01 = new Float32Array(total);
    for (let i = 0; i < total; i++) {
      bdistClip[i] = clamp(minBdist[i] * 2.5, 0, 1);
      YNorm01[i] = Y[i] / 255.0;
    }

    const iiSkin = buildIntegral(skin, rows, cols);
    const iiGrad = buildIntegral(grad, rows, cols);
    const iiY = buildIntegral(YNorm01, rows, cols);
    const iiBdist = buildIntegral(bdistClip, rows, cols);

    const hasSkin = (skinSum / total) > 0.012;
    const minFh = Math.max(12, Math.floor(rows * 0.12));
    const maxFh = Math.max(minFh + 2, Math.floor(rows * 0.66));
    const stepFh = Math.max(2, Math.floor(rows * 0.03));

    const candidates = [];
    for (let hCand = minFh; hCand < maxFh; hCand += stepFh) {
      const wCand = Math.max(10, Math.floor(hCand * 0.80 / CHAR_ASPECT));
      if (wCand >= cols - 2) continue;
      const cyStart = Math.max(hCand >> 1, Math.floor(rows * 0.10));
      const cyEnd = Math.min(rows - (hCand >> 1), Math.floor(rows * 0.70));
      const cxStart = Math.max(wCand >> 1, Math.floor(cols * 0.08));
      const cxEnd = Math.min(cols - (wCand >> 1), Math.floor(cols * 0.92));

      for (let cy = cyStart; cy < cyEnd; cy += 2) {
        for (let cx = cxStart; cx < cxEnd; cx += 2) {
          const y0 = cy - (hCand >> 1);
          const y1 = cy + (hCand >> 1);
          const x0 = cx - (wCand >> 1);
          const x1 = cx + (wCand >> 1);

          const sGrad = boxMean(iiGrad, rows, cols, y0 + Math.floor(hCand / 6), y1 - Math.floor(hCand / 10), x0 + Math.floor(wCand / 8), x1 - Math.floor(wCand / 8));
          const sBdist = boxMean(iiBdist, rows, cols, y0, y1, x0, x1);
          const sCrown = 1.0 - boxMean(iiY, rows, cols, Math.max(0, y0 - (hCand >> 1)), y0 + Math.floor(hCand / 8), x0, x1);

          let feat;
          let sSkin = 0;
          if (hasSkin) {
            sSkin = boxMean(iiSkin, rows, cols, y0 + Math.floor(hCand / 6), y1, x0 + Math.floor(wCand / 10), x1 - Math.floor(wCand / 10));
            const sRing = boxMean(iiSkin, rows, cols, Math.max(0, y0 - Math.floor(hCand / 3)), Math.min(rows, y1 + Math.floor(hCand / 3)), Math.max(0, x0 - Math.floor(wCand / 3)), Math.min(cols, x1 + Math.floor(wCand / 3)));
            feat = sSkin * 1.5 + sGrad * 1.2 + sBdist * 0.5 + sCrown * 0.35 - Math.max(0, sRing - sSkin) * 0.8;
          } else {
            feat = sGrad * 1.6 + sBdist * 0.8 + sCrown * 0.3;
          }

          const dx = cx / cols - 0.5;
          const dy = cy / rows - 0.36;
          const prior = Math.max(0.55, 1.0 - (dx * dx * 0.55 + dy * dy * 1.1));
          const score = feat * prior * Math.pow(hCand / rows, 0.22);
          candidates.push({ score, cx, cy, fw: wCand, fh: hCand, sGrad, sBdist, sSkin });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const confThresh = hasSkin ? 0.42 : 0.35;

    let faces = [{
      cx: Math.floor(cols * 0.5),
      cy: Math.floor(rows * 0.34),
      fw: Math.max(14, Math.floor(cols * 0.22)),
      fh: Math.max(16, Math.floor(rows * 0.26)),
    }];
    let confidentFaces = false;

    if (candidates.length > 0) {
      const bestScore = candidates[0].score;
      confidentFaces = bestScore > confThresh;
      if (!confidentFaces) {
        const c0 = candidates[0];
        faces = [{ cx: c0.cx, cy: c0.cy, fw: c0.fw, fh: c0.fh }];
      } else {
        const kept = [];
        const bestFh = candidates[0].fh;
        for (let i = 0; i < candidates.length; i++) {
          const cand = candidates[i];
          if (cand.score < Math.max(confThresh, bestScore * 0.78)) break;
          if (cand.fh < bestFh * 0.62) continue;
          if (kept.length > 0 && (cand.sGrad < 0.25 || cand.sBdist < 0.14 || (hasSkin && cand.sSkin < 0.48))) continue;

          let overlaps = false;
          for (let k = 0; k < kept.length; k++) {
            const kc = kept[k];
            if (Math.abs(cand.cx - kc.cx) < 1.15 * Math.max(cand.fw, kc.fw)
              && Math.abs(cand.cy - kc.cy) < 1.15 * Math.max(cand.fh, kc.fh)) {
              overlaps = true;
              break;
            }
          }
          if (!overlaps) {
            kept.push(cand);
            if (kept.length >= 5) break;
          }
        }
        if (kept.length > 0) {
          faces = kept.map((k) => ({ cx: k.cx, cy: k.cy, fw: k.fw, fh: k.fh }));
        }
      }
    }

    // Eye detection per detected face
    const allEyes = [];
    if (confidentFaces) {
      for (let f = 0; f < faces.length; f++) {
        const face = faces[f];
        const yTop = Math.max(0, Math.floor(face.cy - face.fh * 0.24));
        const yBot = Math.min(rows, Math.floor(face.cy + face.fh * 0.08));
        const xL0 = Math.max(0, Math.floor(face.cx - face.fw * 0.44));
        const xL1 = Math.max(1, Math.floor(face.cx - face.fw * 0.04));
        const xR0 = Math.min(cols - 1, Math.floor(face.cx + face.fw * 0.04));
        const xR1 = Math.min(cols, Math.floor(face.cx + face.fw * 0.44));

        if (yBot > yTop + 1 && xL1 > xL0 + 1 && xR1 > xR0 + 1) {
          let lx = xL0; let ly = yTop; let ls = -1;
          let rxPos = xR0; let ryPos = yTop; let rs = -1;
          for (let r = yTop; r < yBot; r++) {
            const rOff = r * cols;
            for (let c = xL0; c < xL1; c++) {
              const s = (255 - Y[rOff + c]) * 0.55 + gxRaw[rOff + c] * 1.35;
              if (s > ls) { ls = s; lx = c; ly = r; }
            }
            for (let c = xR0; c < xR1; c++) {
              const s = (255 - Y[rOff + c]) * 0.55 + gxRaw[rOff + c] * 1.35;
              if (s > rs) { rs = s; rxPos = c; ryPos = r; }
            }
          }
          if (ls > 55 && rs > 55 && Math.abs(ly - ryPos) <= Math.max(2, face.fh * 0.20) && (rxPos - lx) >= Math.max(4, face.fw * 0.18)) {
            const erx = Math.max(2.2, face.fw * 0.14);
            const ery = Math.max(1.8, face.fh * 0.11);
            allEyes.push({
              left: { cx: lx, cy: ly, rx: erx, ry: ery },
              right: { cx: rxPos, cy: ryPos, rx: erx, ry: ery },
            });
          }
        }
      }
    }

    // Multi-person full-body / dress / hair foreground segmentation
    let fg = new Float32Array(total);
    const minHeadD = new Float32Array(total);
    minHeadD.fill(99);
    const nearestFaceIdx = new Uint8Array(total);
    const faceCoreAll = new Uint8Array(total);

    if (!confidentFaces) {
      const f0 = faces[0];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          fg[i] = clamp(0.35 + minBdist[i] * 1.4, 0, 1);
          minHeadD[i] = Math.hypot((c - f0.cx) / (f0.fw * 0.9), (r - f0.cy) / (f0.fh * 0.9));
        }
      }
      fg = boxBlur2D(fg, rows, cols, 1);
    } else {
      const subjAllow = new Uint8Array(total);
      const fgCoreAll = new Uint8Array(total);
      const spatialCore = new Float32Array(total);
      const fSamp = [];
      const perFaceBudget = Math.max(35, Math.floor(160 / faces.length));

      for (let f = 0; f < faces.length; f++) {
        const face = faces[f];
        const personSeedIndices = [];

        for (let r = 0; r < rows; r++) {
          const dyT = Math.max(0, r - (face.cy + face.fh * 0.35));
          const torsoAllowW = face.fw * 1.42 + dyT * 1.38;
          const torsoCoreW = Math.max(1.0, face.fw * 1.15 + dyT * 0.98);
          for (let c = 0; c < cols; c++) {
            const i = r * cols + c;
            const hd = Math.hypot((c - face.cx) / (face.fw * 1.02), (r - (face.cy - face.fh * 0.18)) / (face.fh * 1.02));
            if (hd < minHeadD[i]) {
              minHeadD[i] = hd;
              nearestFaceIdx[i] = f;
            }

            const inHeadOuter = hd < 1.32;
            const inTorsoOuter = r >= face.cy + face.fh * 0.32 && Math.abs(c - face.cx) < torsoAllowW;
            if (inHeadOuter || inTorsoOuter) subjAllow[i] = 1;

            const inFaceC = (Math.pow((c - face.cx) / (face.fw * 0.48), 2) + Math.pow((r - face.cy) / (face.fh * 0.46), 2)) < 1.0;
            const inCrownC = (Math.pow((c - face.cx) / (face.fw * 0.44), 2) + Math.pow((r - (face.cy - face.fh * 0.58)) / (face.fh * 0.32), 2)) < 1.0;
            const inTorsoC = r > face.cy + face.fh * 0.55 && r < face.cy + face.fh * 2.10 && Math.abs(c - face.cx) < face.fw * 0.62;
            const inLowerC = r >= face.cy + face.fh * 2.10 && Math.abs(c - face.cx) < face.fw * 0.70 && minBdist[i] > 0.16;

            if (inFaceC) faceCoreAll[i] = 1;
            if (inFaceC || inCrownC || inTorsoC) fgCoreAll[i] = 1;
            if (inFaceC || inCrownC || inTorsoC || inLowerC) personSeedIndices.push(i);

            const torsoD = r >= face.cy + face.fh * 0.28 ? Math.abs(c - face.cx) / torsoCoreW : 9.0;
            const pSpat = Math.max(clamp(1.25 - hd, 0, 1), clamp(1.20 - torsoD, 0, 1));
            if (pSpat > spatialCore[i]) spatialCore[i] = pSpat;
          }
        }

        if (personSeedIndices.length > 0) {
          const step = Math.max(1, Math.floor(personSeedIndices.length / perFaceBudget));
          for (let k = 0; k < personSeedIndices.length; k += step) {
            const idx = personSeedIndices[k];
            fSamp.push(R[idx], G[idx], B[idx]);
          }
        }
      }

      // Bridge adjacent people (arms/hands/shared dresses)
      if (faces.length >= 2) {
        const sortedF = faces.slice().sort((a, b) => a.cx - b.cx);
        for (let k = 0; k < sortedF.length - 1; k++) {
          const a = sortedF[k];
          const b = sortedF[k + 1];
          if (b.cx - a.cx < (a.fw + b.fw) * 3.2) {
            const bridgeTop = Math.max(a.cy + a.fh * 0.45, b.cy + b.fh * 0.45);
            const rStart = Math.max(0, Math.floor(bridgeTop));
            const cStart = Math.max(0, Math.floor(a.cx));
            const cEnd = Math.min(cols - 1, Math.ceil(b.cx));
            for (let r = rStart; r < rows; r++) {
              const rOff = r * cols;
              for (let c = cStart; c <= cEnd; c++) {
                subjAllow[rOff + c] = 1;
              }
            }
          }
        }
      }

      const bgSeedIndices = [];
      const topLim = Math.max(3, rows * 0.06);
      const sideLim = Math.max(4, cols * 0.05);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          if (fgCoreAll[i]) continue;
          const isOuter = r < topLim
            || (c < sideLim && r < rows * 0.90)
            || (c >= cols - sideLim && r < rows * 0.90)
            || (!subjAllow[i] && r < rows * 0.72);
          if (isOuter) bgSeedIndices.push(i);
        }
      }

      let bSamp2 = bSamp;
      const bgLumaList = [];
      if (bgSeedIndices.length >= 20) {
        bSamp2 = [];
        const bStep2 = Math.max(1, Math.floor(bgSeedIndices.length / 160));
        for (let k = 0; k < bgSeedIndices.length; k += bStep2) {
          const i = bgSeedIndices[k];
          bSamp2.push(R[i], G[i], B[i]);
          bgLumaList.push(Y[i]);
        }
      } else {
        for (let k = 0; k < bSamp.length; k += 3) {
          bgLumaList.push(0.299 * bSamp[k] + 0.587 * bSamp[k + 1] + 0.114 * bSamp[k + 2]);
        }
      }
      bgLumaList.sort((a, b) => a - b);
      const bgLuma = bgLumaList.length ? bgLumaList[bgLumaList.length >> 1] : 128;

      const minFdist = sampleMinRgbDist(R, G, B, total, fSamp);
      const minBdist2 = sampleMinRgbDist(R, G, B, total, bSamp2);

      const unary = new Float32Array(total);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          const colorLlr = (minBdist2[i] - minFdist[i]) * 3.8;
          let u = clamp(0.50 + colorLlr * 1.85 + (spatialCore[i] - 0.50) * 0.75, 0, 1);
          if (fgCoreAll[i]) u = 0.98;
          if (r < 2 || c < 2 || c >= cols - 2) u = 0.02;
          unary[i] = u;
        }
      }

      const wH = new Float32Array(total);
      const wV = new Float32Array(total);
      const inv2Sig2 = 1 / (2 * 22 * 22);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          if (c > 0) {
            const dr = R[i] - R[i - 1];
            const dg = G[i] - G[i - 1];
            const db = B[i] - B[i - 1];
            wH[i] = Math.exp(-(dr * dr + dg * dg + db * db) * inv2Sig2) * 1.2;
          }
          if (r > 0) {
            const dr = R[i] - R[i - cols];
            const dg = G[i] - G[i - cols];
            const db = B[i] - B[i - cols];
            wV[i] = Math.exp(-(dr * dr + dg * dg + db * db) * inv2Sig2) * 1.2;
          }
        }
      }

      let prob = new Float32Array(unary);
      let nextProb = new Float32Array(total);
      for (let iter = 0; iter < 28; iter++) {
        for (let r = 0; r < rows; r++) {
          const rOff = r * cols;
          for (let c = 0; c < cols; c++) {
            const i = rOff + c;
            let acc = unary[i] * 0.20;
            let wsum = 0.20;
            if (c > 0) { const w = wH[i]; acc += prob[i - 1] * w; wsum += w; }
            if (c + 1 < cols) { const w = wH[i + 1]; acc += prob[i + 1] * w; wsum += w; }
            if (r > 0) { const w = wV[i]; acc += prob[i - cols] * w; wsum += w; }
            if (r + 1 < rows) { const w = wV[i + cols]; acc += prob[i + cols] * w; wsum += w; }
            nextProb[i] = acc / wsum;
          }
        }
        const tmp = prob;
        prob = nextProb;
        nextProb = tmp;
      }

      for (let i = 0; i < total; i++) {
        let v = subjAllow[i] ? clamp((prob[i] - 0.40) / 0.24, 0, 1) : 0;
        if (bgLuma < 24 && subjAllow[i] && minBdist2[i] > 0.08) {
          v = Math.max(v, 0.85);
        }
        fg[i] = v;
      }
      fg = boxBlur2D(fg, rows, cols, 1);
    }

    // Tone mapping & detail enhancement
    const YBlur = boxBlur2D(Y, rows, cols, 4);
    const faceVals = [];
    for (let i = 0; i < total; i++) {
      if (faceCoreAll[i]) faceVals.push(Y[i]);
    }
    const sampleArr = faceVals.length ? faceVals : Array.from(Y);
    sampleArr.sort((a, b) => a - b);
    const faceMed = sampleArr[sampleArr.length >> 1] || 128;
    const gamma = clamp(Math.log(0.60) / Math.log(clamp(faceMed / 255.0, 0.15, 0.86)), 0.42, 1.32);

    const finalV = new Float32Array(total);
    const regionGrid = new Uint8Array(total);
    regionGrid.fill(R_BODY);
    const hairLumThresh = clamp(faceMed * 0.72, 65, 115);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const yDetail = Y[i] - YBlur[i];
        const yNorm = 255.0 * Math.pow(clamp(Y[i] / 255.0, 0, 1), gamma);
        let yEnh = clamp(yNorm + yDetail * 1.15, 0, 255);

        const isFaceArea = minHeadD[i] < 0.95;
        if (!isFaceArea && yEnh > 180) {
          yEnh = 180 + (yEnh - 180) * 0.42;
        }
        if (minHeadD[i] < 1.18 && Y[i] < 62 && fg[i] > 0.30) {
          const hairTex = clamp(44 + grad[i] * 130 + (Y[i] / 62) * 32, 0, 135);
          if (hairTex > yEnh) yEnh = hairTex;
        }
        if (!isFaceArea && Y[i] < 55 && fg[i] > 0.45) {
          const bodyTex = clamp(26 + grad[i] * 100, 0, 115);
          if (bodyTex > yEnh) yEnh = bodyTex;
        }
        const fgFull = clamp(0.26 + fg[i] * 0.74, 0.26, 1.0);
        finalV[i] = yEnh * fgFull;
      }
    }

    if (confidentFaces) {
      for (let f = 0; f < faces.length; f++) {
        const face = faces[f];
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const i = r * cols + c;
            const inFaceMask = (Math.pow((c - face.cx) / (face.fw * 0.62), 2) + Math.pow((r - (face.cy + face.fh * 0.02)) / (face.fh * 0.60), 2)) <= 1.0;
            if (inFaceMask) regionGrid[i] = R_FACE;

            const hdLocal = Math.hypot((c - face.cx) / (face.fw * 1.02), (r - (face.cy - face.fh * 0.18)) / (face.fh * 1.02));
            const isHairTone = Y[i] < hairLumThresh && isSkinMask[i] === 0;
            const crownHair = hdLocal < 1.24 && r < face.cy - face.fh * 0.12 && isSkinMask[i] === 0 && Y[i] < Math.max(125, faceMed * 0.92) && fg[i] > 0.35;
            const sideHair = hdLocal < 1.22 && r >= face.cy - face.fh * 0.12 && r < face.cy + face.fh * 0.30 && !inFaceMask && isHairTone && fg[i] > 0.35;
            const longHair = r >= face.cy + face.fh * 0.30
              && r < face.cy + face.fh * 1.45
              && Math.abs(c - face.cx) >= face.fw * 0.35
              && Math.abs(c - face.cx) < face.fw * 0.95
              && !inFaceMask
              && isHairTone
              && fg[i] > 0.55;
            if (crownHair || sideHair || longHair) regionGrid[i] = R_HAIR;
          }
        }
      }
    }

    const cells = [];
    const threshold = 14.0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const v = finalV[i];
        if (v < threshold) continue;

        const idx = clamp(Math.floor(Math.pow(v / 255.0, 0.90) * (DEFAULT_RAMP.length - 1)), 1, DEFAULT_RAMP.length - 1);
        const lum = Math.min(255, Math.floor(42 + v * 0.84));
        let reg = regionGrid[i];

        let hw = 0;
        let hs = 0;
        let hz = 0;
        let uInt = 0;
        let vInt = 0;

        for (let e = 0; e < allEyes.length; e++) {
          const ep = allEyes[e];
          const pairs = [[R_EYE_L, ep.left], [R_EYE_R, ep.right]];
          let matched = false;
          for (let p = 0; p < 2; p++) {
            const eyeReg = pairs[p][0];
            const eye = pairs[p][1];
            const eu = (c - eye.cx) / eye.rx;
            const ev = (r - eye.cy) / eye.ry;
            if (eu * eu + ev * ev <= 1.05) {
              reg = eyeReg;
              uInt = clamp(Math.round(eu * 100), -100, 100);
              vInt = clamp(Math.round(ev * 100), -100, 100);
              matched = true;
              break;
            }
          }
          if (matched) break;
        }

        if (reg === R_HAIR) {
          const face = faces[nearestFaceIdx[i]] || faces[0];
          const distScalp = Math.max(0, minHeadD[i] - 0.45);
          hw = clamp(Math.round(14 + distScalp * 36), 12, 52);
          hs = Math.floor((c + r * 0.35) % 16);
          if (r < face.cy - face.fh * 0.32) hz = 0;
          else if (r > face.cy + face.fh * 0.45) hz = c < face.cx ? 3 : 4;
          else if (c < face.cx) hz = 1;
          else hz = 2;

          const isEdge = r === 0 || c === 0 || c === cols - 1
            || finalV[i - cols] < threshold
            || finalV[i - 1] < threshold
            || finalV[i + 1] < threshold;
          uInt = isEdge ? 1 : 0;
        }

        cells.push([c, r, idx, lum, reg, hw, hs, hz, uInt, vInt]);
      }
    }

    let minFx = cols; let maxFx = 0;
    let minFy = rows; let maxFy = 0;
    for (let f = 0; f < faces.length; f++) {
      const face = faces[f];
      if (face.cx - face.fw * 0.55 < minFx) minFx = face.cx - face.fw * 0.55;
      if (face.cx + face.fw * 0.55 > maxFx) maxFx = face.cx + face.fw * 0.55;
      if (face.cy - face.fh * 0.55 < minFy) minFy = face.cy - face.fh * 0.55;
      if (face.cy + face.fh * 0.55 > maxFy) maxFy = face.cy + face.fh * 0.55;
    }
    const faceCenterX = (minFx + maxFx) * 0.5 / cols;
    const faceCenterY = (minFy + maxFy) * 0.5 / rows;
    const faceSizeW = (maxFx - minFx) / cols;
    const faceSizeH = (maxFy - minFy) / rows;

    let eyesPayload;
    if (allEyes.length > 0) {
      let lx = 0; let ly = 0; let lrx = 0; let lry = 0;
      let rx = 0; let ry = 0; let rrx = 0; let rry = 0;
      for (let e = 0; e < allEyes.length; e++) {
        lx += allEyes[e].left.cx; ly += allEyes[e].left.cy;
        lrx += allEyes[e].left.rx; lry += allEyes[e].left.ry;
        rx += allEyes[e].right.cx; ry += allEyes[e].right.cy;
        rrx += allEyes[e].right.rx; rry += allEyes[e].right.ry;
      }
      const nE = allEyes.length;
      eyesPayload = {
        left: { cx: lx / nE / cols, cy: ly / nE / rows, rx: lrx / nE / cols, ry: lry / nE / rows },
        right: { cx: rx / nE / cols, cy: ry / nE / rows, rx: rrx / nE / cols, ry: rry / nE / rows },
      };
    } else {
      eyesPayload = {
        left: { cx: faceCenterX, cy: faceCenterY, rx: 0, ry: 0 },
        right: { cx: faceCenterX, cy: faceCenterY, rx: 0, ry: 0 },
      };
    }

    return {
      cols,
      rows,
      srcW,
      srcH,
      ramp: DEFAULT_RAMP,
      faceCount: confidentFaces ? faces.length : 0,
      faceCenter: [faceCenterX, faceCenterY],
      faceSize: [faceSizeW, faceSizeH],
      eyes: eyesPayload,
      cells,
    };
  }

  // =========================================================================
  // 6. VIEW SWITCHING, PHOTO UPLOAD & DRAG-AND-DROP HANDLERS
  // =========================================================================
  const siteShellEl = document.getElementById('site-shell');
  const photoControlsEl = document.getElementById('photo-controls');
  const photoInput = document.getElementById('photo-input');
  const uploadBtn = document.getElementById('upload-btn');
  const createUploadBtn = document.getElementById('create-upload-btn');
  const createDropzone = document.getElementById('create-dropzone');
  const sampleBtn = document.getElementById('sample-btn');
  const gallerySampleBtn = document.getElementById('gallery-sample-btn');
  const themeBtn = document.getElementById('theme-btn');
  const backBtn = document.getElementById('back-btn');
  const dropOverlay = document.getElementById('drop-overlay');
  let wallpaperRafId = null;

  function setTheme(theme) {
    activeTheme = theme === 'green' ? 'green' : 'white';
    if (themeBtn) {
      themeBtn.textContent = activeTheme === 'green' ? 'Style: Neon Green' : 'Style: White';
      themeBtn.setAttribute('aria-pressed', activeTheme === 'green' ? 'true' : 'false');
    }
  }

  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      setTheme(activeTheme === 'white' ? 'green' : 'white');
    });
  }

  function enterPortraitMode() {
    isPortraitActive = true;
    if (window.__HERO_ASCII__ && window.__HERO_ASCII__.pause) {
      window.__HERO_ASCII__.pause();
    }
    if (document.body) document.body.classList.add('portrait-mode');
    if (siteShellEl) siteShellEl.classList.add('hidden');
    if (canvas) canvas.classList.remove('hidden');
    if (photoControlsEl) photoControlsEl.classList.remove('hidden');
    startTime = performance.now();
    lastTime = startTime;
    camera.resize();
    if (wallpaperRafId === null) {
      wallpaperRafId = requestAnimationFrame(renderFrame);
    }
  }

  function enterLandingMode() {
    isPortraitActive = false;
    cursor.onLeave();
    if (wallpaperRafId !== null) {
      cancelAnimationFrame(wallpaperRafId);
      wallpaperRafId = null;
    }
    if (document.body) document.body.classList.remove('portrait-mode');
    if (canvas) canvas.classList.add('hidden');
    if (photoControlsEl) photoControlsEl.classList.add('hidden');
    if (siteShellEl) siteShellEl.classList.remove('hidden');
    if (window.__HERO_ASCII__ && window.__HERO_ASCII__.resume) {
      window.__HERO_ASCII__.resume();
    }
  }

  async function handlePhotoFile(file) {
    if (!file) return;
    const isImage = (file.type && file.type.startsWith('image/'))
      || /\.(jpe?g|png|webp|gif|bmp|avif|svg|heic|heif|jfif)$/i.test(file.name || '');
    if (!isImage) return;
    try {
      let bitmapOrImg = null;
      if (typeof createImageBitmap === 'function') {
        try {
          bitmapOrImg = await createImageBitmap(file, { imageOrientation: 'from-image' });
        } catch (_) {
          bitmapOrImg = null;
        }
      }
      if (!bitmapOrImg) {
        bitmapOrImg = await new Promise((resolve, reject) => {
          const url = URL.createObjectURL(file);
          const im = new Image();
          im.onload = () => { URL.revokeObjectURL(url); resolve(im); };
          im.onerror = (err) => { URL.revokeObjectURL(url); reject(err); };
          im.src = url;
        });
      }
      const data = convertImageToPortraitData(bitmapOrImg);
      if (bitmapOrImg.close) bitmapOrImg.close();
      manualElapsed = null;
      loadPortraitData(data);
      enterPortraitMode();
    } catch (err) {
      console.error('Failed to process photo:', err);
    }
  }

  function openSamplePortrait() {
    manualElapsed = null;
    if (window.PORTRAIT_DATA && window.PORTRAIT_DATA.cells) {
      loadPortraitData(window.PORTRAIT_DATA);
    }
    enterPortraitMode();
  }

  if (uploadBtn && photoInput) {
    uploadBtn.addEventListener('click', () => photoInput.click());
  }
  if (createUploadBtn && photoInput) {
    createUploadBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      photoInput.click();
    });
  }
  if (createDropzone && photoInput) {
    createDropzone.addEventListener('click', (e) => {
      if (e.target && e.target.closest('button')) return;
      photoInput.click();
    });
    createDropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        photoInput.click();
      }
    });
  }
  if (photoInput) {
    photoInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) handlePhotoFile(file);
      photoInput.value = '';
    });
  }
  if (sampleBtn) sampleBtn.addEventListener('click', openSamplePortrait);
  if (gallerySampleBtn) gallerySampleBtn.addEventListener('click', openSamplePortrait);
  if (backBtn) backBtn.addEventListener('click', () => enterLandingMode());

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    if (dropOverlay) dropOverlay.classList.add('active');
  });
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && dropOverlay) dropOverlay.classList.remove('active');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    if (dropOverlay) dropOverlay.classList.remove('active');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handlePhotoFile(file);
  });

  // =========================================================================
  // 7. MAIN SIMULATION & RENDER LOOP (60 FPS)
  // =========================================================================
  if (window.PORTRAIT_DATA && window.PORTRAIT_DATA.cells) {
    loadPortraitData(window.PORTRAIT_DATA);
  } else {
    camera.resize();
  }
  window.addEventListener('resize', () => camera.resize());
  window.addEventListener('orientationchange', () => setTimeout(() => camera.resize(), 120));
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => camera.resize());
  }

  function renderFrame(now) {
    const rawDt = (now - lastTime) * 0.001;
    const dt = clamp(rawDt, 0.001, 0.05);
    lastTime = now;

    if (!isPortraitActive) {
      wallpaperRafId = null;
      return;
    }

    const elapsed = manualElapsed !== null ? manualElapsed : (now - startTime) * 0.001;

    camera.update(elapsed);
    cursor.update(dt);
    eyeSystem.update(dt, elapsed, cursor);

    const wind = computeWindState(elapsed);
    const hairFlowStrength = smoothstep(0.6, 5.4, elapsed);
    const liveRamp = smoothstep(3.8, 6.2, elapsed);
    const breathPhase = elapsed * 1.15;
    const bodyBreathY = Math.sin(breathPhase) * 0.72 * liveRamp;
    const handBreathY = Math.sin(breathPhase - 0.35) * 0.44 * liveRamp;
    const faceBreathY = Math.sin(breathPhase - 0.55) * 0.28 * liveRamp;
    const faceBreathX = Math.sin(elapsed * 0.42) * 0.16 * liveRamp;

    bucketCnt.fill(0);
    glowCnt = 0;

    const scale = camera.scale;
    const offX = camera.offsetX;
    const offY = camera.offsetY;
    const interactRamp = smoothstep(2.5, 5.2, elapsed);
    const curRadius = 96;
    const curRadiusSq = curRadius * curRadius;

    const springK = 28.0;
    const damping = Math.exp(-dt * 7.8);

    for (let i = 0; i < N; i++) {
      const tSpawn = spawnTime[i];
      if (elapsed < tSpawn) continue;

      const reg = regionArr[i];
      const bx = baseX[i];
      const by = baseY[i];
      const tLock = lockTime[i];

      let px = bx;
      let py = by;
      let lum = baseLum[i];
      let charIdx = baseIdx[i];
      let extraGlow = 0;

      // ---- PHASE 1: PORTRAIT MATERIALIZATION ----
      let matAlpha = 1.0;
      if (elapsed < tLock) {
        const dur = tLock - tSpawn;
        const p = clamp((elapsed - tSpawn) / dur, 0, 1);
        const hold = floatHold[i];

        if (hold > 0 && p > 1 - hold) {
          const hp = (p - (1 - hold)) / hold;
          const hoverEase = 1 - smootherstep(0, 1, hp);
          px += Math.sin(elapsed * 9.5 + seedA[i] * 20) * 3.8 * hoverEase;
          py += Math.cos(elapsed * 7.5 + seedB[i] * 20) * 3.2 * hoverEase - 5.5 * hoverEase;
          matAlpha = 0.72 + 0.28 * hp;
        } else {
          const fp = hold > 0 ? p / (1 - hold) : p;
          const inv = 1 - fp;
          const fallEase = inv * inv * inv;
          py += fallStartY[i] * fallEase;
          px += fallDriftX[i] * fallEase + Math.sin(fp * Math.PI * 2 + seedA[i] * 6.28) * 5.0 * inv;
          matAlpha = smoothstep(0.0, 0.22, fp) * (0.45 + 0.55 * fp);
        }

        if (p < 0.82) {
          const gStep = Math.floor(elapsed * 14 + seedB[i] * 10) % FALL_GLYPHS.length;
          charIdx = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(2, charIdx))));
        }
        lum = Math.max(lum, 150) * matAlpha;
      } else {
        const sinceLock = elapsed - tLock;
        if (sinceLock < 0.42) {
          const gleam = (1 - sinceLock / 0.42);
          const g2 = gleam * gleam;
          lum = Math.min(255, lum + g2 * 65);
          extraGlow += g2 * 0.45;
        }
      }

      // ---- LAYER 1: CONTINUOUS FLOWING HAIR ----
      if (reg === R_HAIR) {
        const hw = hairWeight[i] * hairFlowStrength;
        const hs = hairStrand[i];
        const hz = hairZone[i];
        const strandPhase = hs * 0.78 + seedA[i] * 0.35;

        let waveX = 0;
        let waveY = 0;
        let waveCrest = 0;

        if (hz === 0) {
          const w1 = Math.sin(by * 0.022 - elapsed * 1.45 + strandPhase);
          waveX = w1 * 3.6 * hw * wind.gust;
          waveY = Math.cos(by * 0.022 - elapsed * 1.45 + strandPhase) * 1.2 * hw;
          waveCrest = w1;
        } else if (hz === 1) {
          const w1 = Math.sin(by * 0.0175 - elapsed * 1.85 + strandPhase);
          const w2 = Math.sin(by * 0.036 - elapsed * 2.95 + strandPhase * 1.65);
          const w3 = Math.sin(by * 0.0105 - elapsed * 1.02 + hs * 0.42);
          waveX = (w1 * 9.8 + w2 * 3.6 + w3 * 5.8 * wind.gust + wind.crossDraft * 3.2) * hw;
          waveY = (Math.cos(by * 0.0175 - elapsed * 1.85 + strandPhase) * 2.5 + w2 * 1.1) * hw;
          waveCrest = 0.65 * w1 + 0.35 * w2;
        } else if (hz === 2) {
          const w1 = Math.sin(by * 0.0195 - elapsed * 1.62 + strandPhase + 1.9);
          const w2 = Math.sin(by * 0.039 - elapsed * 2.68 + strandPhase * 1.4);
          waveX = (w1 * 7.2 + w2 * 2.9 + wind.crossDraft * 2.4) * hw * wind.gust;
          waveY = Math.cos(by * 0.0195 - elapsed * 1.62 + strandPhase + 1.9) * 2.1 * hw;
          waveCrest = 0.65 * w1 + 0.35 * w2;
        } else {
          const dirSign = hz === 3 ? -1 : 1;
          const w1 = Math.sin(by * 0.027 - elapsed * 2.28 + strandPhase * 1.25 + dirSign * 0.9);
          const w2 = Math.cos(by * 0.048 - elapsed * 3.35 + seedB[i] * 6.28);
          waveX = (w1 * 6.6 + w2 * 2.6) * hw * wind.gust;
          waveY = (Math.cos(by * 0.027 - elapsed * 2.28 + strandPhase) * 2.4) * hw;
          waveCrest = 0.6 * w1 + 0.4 * w2;
        }

        px += waveX;
        py += waveY;

        if (elapsed >= tLock && charIdx > 0) {
          const lumRipple = waveCrest * 26 * hw;
          lum = clamp(lum + lumRipple, 28, 255);
          const idxShift = Math.round(waveCrest * 1.65 * hw);
          charIdx = clamp(charIdx + idxShift, 1, RAMP_LEN - 1);
          if (waveCrest > 0.62 && lum > 155) {
            extraGlow += (waveCrest - 0.62) * 0.45 * hw;
          }
        }

      // ---- LAYER 2: REALISTIC ASCII EYES ----
      } else if (reg === R_EYE_L || reg === R_EYE_R) {
        px += faceBreathX;
        py += faceBreathY;
        if (elapsed >= tLock && HAS_EYES) {
          const res = eyeSystem.evaluateEyeCell(i, lum);
          lum = res.lum;
          if (lum < 14) {
            charIdx = 0;
          } else if (res.isLidSkin) {
            const lidStep = clamp(Math.floor(((lum - 48) / 172) * (LID_SKIN_RAMP.length - 1)), 0, LID_SKIN_RAMP.length - 1);
            charIdx = LID_SKIN_RAMP[lidStep];
          } else {
            charIdx = clamp(Math.floor(Math.pow(lum / 255, 0.92) * (RAMP_LEN - 1)), 1, RAMP_LEN - 1);
          }
          extraGlow += res.shimmer * 0.78;
        }

      // ---- LAYER 3: SUBTLE LIVING FACE / HAND / BODY ----
      } else if (reg === R_FACE || reg === R_BINDI) {
        px += faceBreathX;
        py += faceBreathY;
      } else if (reg === R_HAND) {
        px += faceBreathX * 0.55;
        py += handBreathY;
      } else if (reg === R_BODY) {
        py += bodyBreathY;
      }

      // ---- LAYER 4: GENTLE ASCII FLICKER & HIGHLIGHT SHIMMER ----
      if (elapsed >= tLock && charIdx > 0 && reg !== R_BINDI && reg !== R_EYE_L && reg !== R_EYE_R) {
        const flicker = Math.sin(elapsed * (1.8 + seedA[i] * 2.9) + seedB[i] * 62.8);
        const hiWeight = lum > 155 ? 1.0 : 0.42;
        lum = clamp(lum + flicker * 11 * hiWeight, 22, 255);
        if (seedC[i] > 0.86 && lum > 135 && flicker > 0.82) {
          charIdx = clamp(charIdx + (seedA[i] > 0.5 ? 1 : -1), 1, RAMP_LEN - 1);
        }
      }

      // ---- LAYER 5: INTERACTIVE CURSOR DISPLACEMENT & RIPPLES ----
      let forceX = 0;
      let forceY = 0;
      let rippleGlint = 0;

      if (interactRamp > 0.01 && elapsed >= tLock) {
        const resp = reg === R_HAIR ? 1.72
          : (reg === R_EYE_L || reg === R_EYE_R || reg === R_BINDI) ? 0.24
          : reg === R_FACE ? 0.42
          : 0.92;

        if (cursor.active) {
          const dx = px - cursor.px;
          const dy = py - cursor.py;
          const d2 = dx * dx + dy * dy;
          if (d2 < curRadiusSq && d2 > 0.001) {
            const dist = Math.sqrt(d2);
            const falloff = 1 - dist / curRadius;
            const smoothF = falloff * falloff * (3 - 2 * falloff);
            const nx = dx / dist;
            const ny = dy / dist;

            const push = 310 * smoothF * resp * interactRamp;
            forceX += nx * push - ny * push * 0.16;
            forceY += ny * push + nx * push * 0.16;

            if (reg === R_HAIR && cursor.speed > 12) {
              const drag = smoothF * 0.52 * hairWeight[i] * interactRamp;
              forceX += cursor.vx * drag;
              forceY += cursor.vy * drag;
            }

            rippleGlint += smoothF * 28 * resp;
          }
        }

        for (let r = 0; r < ripples.length; r++) {
          const rp = ripples[r];
          const dx = px - rp.x;
          const dy = py - rp.y;
          const dist = Math.hypot(dx, dy);
          const band = Math.abs(dist - rp.radius);
          if (band < 26 && dist > 1) {
            const wave = Math.cos((band / 26) * Math.PI * 0.5);
            const env = (1 - rp.age / rp.life) * rp.strength * wave * wave;
            const nx = dx / dist;
            const ny = dy / dist;
            const rPush = 240 * env * resp * interactRamp;
            forceX += nx * rPush;
            forceY += ny * rPush;
            rippleGlint += env * 34;
          }
        }
      }

      let vx = (curVelX[i] + (forceX - curOffX[i] * springK) * dt) * damping;
      let vy = (curVelY[i] + (forceY - curOffY[i] * springK) * dt) * damping;
      let ox = curOffX[i] + vx * dt;
      let oy = curOffY[i] + vy * dt;

      const maxDisp = reg === R_HAIR ? 34 : (reg === R_FACE || reg === R_EYE_L || reg === R_EYE_R || reg === R_BINDI) ? 7.5 : 20;
      const dMag = Math.hypot(ox, oy);
      if (dMag > maxDisp) {
        const s = maxDisp / dMag;
        ox *= s;
        oy *= s;
      }

      curVelX[i] = vx;
      curVelY[i] = vy;
      curOffX[i] = ox;
      curOffY[i] = oy;

      px += ox;
      py += oy;

      if (rippleGlint > 0.5 && charIdx > 0) {
        lum = clamp(lum + rippleGlint, 0, 255);
        extraGlow += Math.min(0.45, rippleGlint / 90);
      }

      if (charIdx <= 0 || lum < 16) continue;

      const sx = offX + px * scale;
      const sy = offY + py * scale;
      if (sx < -24 || sx > vw + 24 || sy < -24 || sy > vh + 24) continue;

      const bIdx = clamp(Math.floor(((lum - 16) / 239) * (BUCKETS - 1)), 0, BUCKETS - 1);
      const pos = bucketCnt[bIdx]++;
      bucketChar[bIdx][pos] = charIdx;
      bucketX[bIdx][pos] = sx;
      bucketY[bIdx][pos] = sy;

      if (lum > 186 || extraGlow > 0.14) {
        const gStrength = clamp(((lum - 180) / 75) * 0.55 + extraGlow, 0.1, 1.0);
        glowChar[glowCnt] = charIdx;
        glowX[glowCnt] = sx;
        glowY[glowCnt] = sy;
        glowAlpha[glowCnt] = gStrength;
        glowCnt++;
      }
    }

    // ---- PHASE 1 AMBIENT FALLING DIGITAL PARTICLES ----
    if (elapsed < PHASE1_END + 0.35 && N > 0) {
      const dustFade = smoothstep(0.0, 0.45, elapsed) * (1 - smoothstep(PHASE1_END - 0.9, PHASE1_END + 0.2, elapsed));
      const frontierY = clamp((elapsed / (PHASE1_END - 0.25)) * SRC_H, 0, SRC_H);
      for (let k = 0; k < INTRO_PARTICLES; k++) {
        const p = introP[k];
        const py = ((p.y + elapsed * p.speed) % (SRC_H + 140)) - 70;
        const distAhead = py - frontierY;
        if (distAhead > 110 || py < -30) continue;
        const localFade = dustFade * (1 - smoothstep(15, 110, distAhead));
        const lum = p.lum * localFade;
        if (lum < 22) continue;

        const px = p.x + Math.sin(elapsed * p.swayFreq + p.phase) * p.swayAmp;
        const sx = offX + px * scale;
        const sy = offY + py * scale;
        if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

        const bIdx = clamp(Math.floor(((lum - 16) / 239) * (BUCKETS - 1)), 0, BUCKETS - 1);
        const pos = bucketCnt[bIdx]++;
        bucketChar[bIdx][pos] = p.glyphIdx;
        bucketX[bIdx][pos] = sx;
        bucketY[bIdx][pos] = sy;
      }
    }

    // ---- STRAY DRIFTING HAIR ASCII PARTICLES ----
    if (elapsed > 3.2 && strayParticles.length > 0) {
      const strayRamp = smoothstep(3.2, 6.2, elapsed);
      for (let k = 0; k < strayParticles.length; k++) {
        const sp = strayParticles[k];
        const hi = sp.homeIdx;
        if (elapsed < lockTime[hi]) continue;

        const cycle = ((elapsed + sp.phase) % sp.period) / sp.period;
        if (cycle > 0.68) continue;
        const p = cycle / 0.68;
        const arc = Math.sin(p * Math.PI);
        const arcSmooth = arc * arc;

        const px = baseX[hi] + sp.driftX * arcSmooth * wind.gust
          + Math.sin(p * Math.PI * 2 * sp.curlFreq + sp.phase) * 5.5 * arc;
        const py = baseY[hi] + sp.driftY * arcSmooth
          + Math.cos(p * Math.PI * 2 + sp.phase) * 4.5 * arc;

        const sx = offX + px * scale;
        const sy = offY + py * scale;
        if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

        const lum = (92 + 78 * arc) * strayRamp;
        if (lum < 22) continue;

        const bIdx = clamp(Math.floor(((lum - 16) / 239) * (BUCKETS - 1)), 0, BUCKETS - 1);
        const pos = bucketCnt[bIdx]++;
        bucketChar[bIdx][pos] = sp.glyphIdx;
        bucketX[bIdx][pos] = sx;
        bucketY[bIdx][pos] = sy;
      }
    }

    // =======================================================================
    // RENDER PASS 1: PURE #000000 BACKGROUND + CRISP RETINA ASCII CHARACTERS
    // =======================================================================
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, vw, vh);

    const fontSize = Math.max(5.5, CELL_H * scale * 1.13);
    ctx.font = `500 ${fontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", "Liberation Mono", "Courier New", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const activePalette = activeTheme === 'green' ? PALETTE_GREEN : PALETTE_WHITE;
    for (let b = 0; b < BUCKETS; b++) {
      const cnt = bucketCnt[b];
      if (cnt === 0) continue;
      ctx.fillStyle = activePalette[b];
      const chars = bucketChar[b];
      const xs = bucketX[b];
      const ys = bucketY[b];
      for (let j = 0; j < cnt; j++) {
        ctx.fillText(RAMP[chars[j]], xs[j], ys[j]);
      }
    }

    // =======================================================================
    // RENDER PASS 2: SUBTLE BLOOM ON BRIGHTEST CHARACTERS & EYES
    // =======================================================================
    if (glowCnt > 0) {
      const gw = glowCanvas.width;
      const gh = glowCanvas.height;
      const gsx = gw / vw;
      const gsy = gh / vh;

      glowCtx.clearRect(0, 0, gw, gh);
      const gFontSize = Math.max(2.5, fontSize * gsy * 1.18);
      glowCtx.font = `600 ${gFontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", monospace`;
      glowCtx.textAlign = 'center';
      glowCtx.textBaseline = 'middle';
      glowCtx.fillStyle = activeTheme === 'green'
        ? 'rgba(57, 255, 20, 0.85)'
        : 'rgba(236, 244, 255, 0.85)';

      for (let j = 0; j < glowCnt; j++) {
        if (glowAlpha[j] > 0.22) {
          glowCtx.fillText(RAMP[glowChar[j]], glowX[j] * gsx, glowY[j] * gsy);
        }
      }

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.28;
      if ('filter' in ctx) {
        ctx.filter = 'blur(3.5px)';
      }
      ctx.drawImage(glowCanvas, 0, 0, vw, vh);
      ctx.restore();
    }

    wallpaperRafId = isPortraitActive ? requestAnimationFrame(renderFrame) : null;
  }

  window.__WALLPAPER__ = {
    setElapsed(t) { manualElapsed = t; },
    clearElapsed() { manualElapsed = null; startTime = performance.now(); },
    setBlink(b) { eyeSystem.forcedBlink = b; },
    setCursor(x, y) { cursor.onMove(x, y); },
    clearCursor() { cursor.onLeave(); },
    loadImageFile(file) { return handlePhotoFile(file); },
    setTheme,
    enterPortraitMode,
    enterLandingMode,
    getStats() {
      return {
        active: isPortraitActive,
        theme: activeTheme,
        cells: N,
        scale: camera.scale,
        zoomProgress: camera.zoomProgress,
        blink: eyeSystem.blink,
        gazeX: eyeSystem.gazeX,
        gazeY: eyeSystem.gazeY,
        hasEyes: HAS_EYES,
      };
    }
  };

  const params = new URLSearchParams(window.location.search);
  if (params.has('_t')) {
    manualElapsed = parseFloat(params.get('_t')) || 0;
    enterPortraitMode();
  }
  if (params.has('_blink')) {
    eyeSystem.forcedBlink = clamp(parseFloat(params.get('_blink')) || 0, 0, 1);
  }
  if (params.has('_cx') && params.has('_cy')) {
    const cx = parseFloat(params.get('_cx')) * window.innerWidth;
    const cy = parseFloat(params.get('_cy')) * window.innerHeight;
    cursor.onMove(cx, cy);
  }
})();
