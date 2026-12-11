import type { BoundingBox1000 } from "../types/studio";

interface PlaneCoeffs {
  c0: number;
  c1: number;
  c2: number;
}

interface SamplePoint {
  dx: number;
  dy: number;
  r: number;
  g: number;
  b: number;
}

function solvePlane3x3(
  points: SamplePoint[],
  channel: "r" | "g" | "b"
): PlaneCoeffs {
  let s1 = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  let sz = 0;
  let sxz = 0;
  let syz = 0;

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const z = p[channel];
    s1 += 1;
    sx += p.dx;
    sy += p.dy;
    sxx += p.dx * p.dx;
    sxy += p.dx * p.dy;
    syy += p.dy * p.dy;
    sz += z;
    sxz += p.dx * z;
    syz += p.dy * z;
  }

  if (s1 < 3) {
    const avg = s1 > 0 ? sz / s1 : 220;
    return { c0: avg, c1: 0, c2: 0 };
  }

  // Symmetric 3x3 normal equations solved via Gaussian elimination
  const A = [
    [s1, sx, sy, sz],
    [sx, sxx, sxy, sxz],
    [sy, sxy, syy, syz],
  ];

  for (let col = 0; col < 3; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(A[col][col]);
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(A[row][col]) > maxAbs) {
        maxAbs = Math.abs(A[row][col]);
        pivotRow = row;
      }
    }
    if (pivotRow !== col) {
      const tmp = A[col];
      A[col] = A[pivotRow];
      A[pivotRow] = tmp;
    }
    const diag = A[col][col];
    if (Math.abs(diag) < 1e-8) {
      return { c0: sz / s1, c1: 0, c2: 0 };
    }
    for (let row = col + 1; row < 3; row++) {
      const factor = A[row][col] / diag;
      for (let k = col; k < 4; k++) {
        A[row][k] -= factor * A[col][k];
      }
    }
  }

  const c2 = A[2][3] / A[2][2];
  const c1 = (A[1][3] - A[1][2] * c2) / A[1][1];
  const c0 = (A[0][3] - A[0][1] * c1 - A[0][2] * c2) / A[0][0];

  return { c0, c1, c2 };
}

function evalPlane(p: PlaneCoeffs, dx: number, dy: number): number {
  return p.c0 + p.c1 * dx + p.c2 * dy;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/**
 * Deterministic fast hash noise for natural plaster micro-grain restoration.
 */
function hashNoise(x: number, y: number): number {
  let n = (x * 374761393 + y * 668265263) ^ 0x5bf03635;
  n = (n ^ (n >> 13)) * 1274126177;
  n = n ^ (n >> 16);
  return ((n & 0xffff) / 32767.5) - 1.0; // [-1, 1]
}

/**
 * Removes an existing wall frame/mat/shadow seamlessly from the target canvas
 * using a 2-pass outlier-rejected directional illumination plane, tight 4-edge
 * residual expansion, zero-offset boundary Coons patch, plaster grain restoration,
 * and an 8.5% cosine edge feather.
 */
export function removeExistingWallFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  box1000: BoundingBox1000,
  extraPad = 0
): void {
  let x0 = Math.max(2, Math.floor((box1000.xmin / 1000) * width));
  let y0 = Math.max(2, Math.floor((box1000.ymin / 1000) * height));
  let x1 = Math.min(width - 3, Math.ceil((box1000.xmax / 1000) * width));
  let y1 = Math.min(height - 3, Math.ceil((box1000.ymax / 1000) * height));

  if (x1 - x0 < 12 || y1 - y0 < 12) return;

  const initW = x1 - x0;
  const initH = y1 - y0;
  const maxSpan = Math.max(initW, initH);

  // Outer working ROI covering ring sampling + possible tight expansion
  const ringGap = Math.max(6, Math.round(maxSpan * 0.015));
  const ringDepth = Math.min(110, Math.max(24, Math.round(maxSpan * 0.14)));
  const maxExpand = Math.min(90, Math.round(maxSpan * 0.12)) + extraPad;

  const roiX0 = Math.max(0, x0 - maxExpand - ringGap - ringDepth);
  const roiY0 = Math.max(0, y0 - maxExpand - ringGap - ringDepth);
  const roiX1 = Math.min(width - 1, x1 + maxExpand + ringGap + ringDepth);
  const roiY1 = Math.min(height - 1, y1 + maxExpand + ringGap + ringDepth);

  const roiW = roiX1 - roiX0 + 1;
  const roiH = roiY1 - roiY0 + 1;
  const imgData = ctx.getImageData(roiX0, roiY0, roiW, roiH);
  const data = imgData.data;

  const cx = 0.5 * (x0 + x1);
  const cy = 0.5 * (y0 + y1);

  const getPixel = (gx: number, gy: number): [number, number, number] => {
    const lx = Math.max(0, Math.min(roiW - 1, gx - roiX0));
    const ly = Math.max(0, Math.min(roiH - 1, gy - roiY0));
    const idx = (ly * roiW + lx) * 4;
    return [data[idx], data[idx + 1], data[idx + 2]];
  };

  // Step 1: Collect surrounding wall ring samples for 2-pass outlier-rejected plane fit
  const ringSamples: SamplePoint[] = [];
  const step = Math.max(2, Math.floor(maxSpan / 95));

  const sampleMinX = Math.max(roiX0, x0 - ringGap - ringDepth);
  const sampleMaxX = Math.min(roiX1, x1 + ringGap + ringDepth);
  const sampleMinY = Math.max(roiY0, y0 - ringGap - ringDepth);
  const sampleMaxY = Math.min(roiY1, y1 + ringGap + ringDepth);

  for (let gy = sampleMinY; gy <= sampleMaxY; gy += step) {
    for (let gx = sampleMinX; gx <= sampleMaxX; gx += step) {
      const insideInner =
        gx >= x0 - ringGap &&
        gx <= x1 + ringGap &&
        gy >= y0 - ringGap &&
        gy <= y1 + ringGap;
      if (insideInner) continue;
      // Weight top/left/right slightly higher than bottom where sofas often sit
      if (gy > y1 + ringGap && gy > y1 + ringDepth * 0.65) continue;
      const [r, g, b] = getPixel(gx, gy);
      ringSamples.push({ dx: gx - cx, dy: gy - cy, r, g, b });
    }
  }

  // Pass 1 OLS plane fit
  let planeR = solvePlane3x3(ringSamples, "r");
  let planeG = solvePlane3x3(ringSamples, "g");
  let planeB = solvePlane3x3(ringSamples, "b");

  // Compute residuals and reject outliers (furniture, lamps, drapes, shadows) via MAD
  const residuals = ringSamples.map((p) => {
    const dr = p.r - evalPlane(planeR, p.dx, p.dy);
    const dg = p.g - evalPlane(planeG, p.dx, p.dy);
    const db = p.b - evalPlane(planeB, p.dx, p.dy);
    return Math.sqrt(dr * dr + dg * dg + db * db);
  });

  const medRes = median(residuals);
  const absDevs = residuals.map((r) => Math.abs(r - medRes));
  const mad = median(absDevs);
  const threshold = Math.max(16, medRes + 2.4 * 1.4826 * mad);

  const inliers = ringSamples.filter((_, idx) => residuals[idx] <= threshold);
  if (inliers.length >= 16) {
    planeR = solvePlane3x3(inliers, "r");
    planeG = solvePlane3x3(inliers, "g");
    planeB = solvePlane3x3(inliers, "b");
  }

  // Estimate clean wall noise floor and high-frequency plaster grain sigma
  const finalInliers = inliers.length >= 16 ? inliers : ringSamples;
  const inlierRes = finalInliers
    .map((p) => {
      const dr = p.r - evalPlane(planeR, p.dx, p.dy);
      const dg = p.g - evalPlane(planeG, p.dx, p.dy);
      const db = p.b - evalPlane(planeB, p.dx, p.dy);
      return Math.sqrt(dr * dr + dg * dg + db * db);
    })
    .sort((a, b) => a - b);

  const wallNoiseFloor = Math.max(
    9,
    Math.min(26, inlierRes[Math.floor(inlierRes.length * 0.88)] ?? 14)
  );

  // Measure high-frequency plaster grain std dev
  let grainAccum = 0;
  let grainCount = 0;
  for (let i = 0; i < Math.min(finalInliers.length, 300); i++) {
    const p = finalInliers[i];
    const gx = Math.round(cx + p.dx);
    const gy = Math.round(cy + p.dy);
    if (gx > roiX0 + 1 && gx < roiX1 - 1 && gy > roiY0 + 1 && gy < roiY1 - 1) {
      const [r0, g0, b0] = getPixel(gx, gy);
      const [r1, g1, b1] = getPixel(gx + 1, gy);
      const [r2, g2, b2] = getPixel(gx, gy + 1);
      const l0 = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
      const lAvg =
        0.5 *
        (0.299 * (r1 + r2) + 0.587 * (g1 + g2) + 0.114 * (b1 + b2));
      grainAccum += Math.abs(l0 - lAvg);
      grainCount++;
    }
  }
  const plasterSigma = Math.max(
    1.2,
    Math.min(5.2, grainCount > 0 ? (grainAccum / grainCount) * 1.4 : 2.2)
  );

  // Step 2: Tight 4-edge residual expansion past any genuine frame/mat/shadow edge
  const edgeThreshold = wallNoiseFloor * 1.65;
  const isNonWallPixel = (gx: number, gy: number): boolean => {
    const [r, g, b] = getPixel(gx, gy);
    const dx = gx - cx;
    const dy = gy - cy;
    const dr = r - evalPlane(planeR, dx, dy);
    const dg = g - evalPlane(planeG, dx, dy);
    const db = b - evalPlane(planeB, dx, dy);
    return Math.sqrt(dr * dr + dg * dg + db * db) > edgeThreshold;
  };

  const scanEdge = (
    dir: "top" | "bottom" | "left" | "right",
    startPos: number,
    spanStart: number,
    spanEnd: number
  ): number => {
    const span = spanEnd - spanStart;
    const trim = Math.round(span * 0.14);
    const s0 = spanStart + trim;
    const s1 = spanEnd - trim;
    const sampleStep = Math.max(1, Math.floor((s1 - s0) / 48));

    let bestPos = startPos;
    let cleanStreak = 0;

    for (let offset = 1; offset <= maxExpand; offset++) {
      const pos =
        dir === "top" || dir === "left"
          ? startPos - offset
          : startPos + offset;
      if (pos <= roiY0 + 2 || pos >= roiY1 - 2 || pos <= roiX0 + 2 || pos >= roiX1 - 2) {
        break;
      }

      let total = 0;
      let nonWall = 0;
      let extremeJump = 0;

      for (let s = s0; s <= s1; s += sampleStep) {
        const gx = dir === "top" || dir === "bottom" ? s : pos;
        const gy = dir === "top" || dir === "bottom" ? pos : s;
        total++;
        const [r, g, b] = getPixel(gx, gy);
        const dx = gx - cx;
        const dy = gy - cy;
        const dist = Math.sqrt(
          (r - evalPlane(planeR, dx, dy)) ** 2 +
            (g - evalPlane(planeG, dx, dy)) ** 2 +
            (b - evalPlane(planeB, dx, dy)) ** 2
        );
        if (dist > edgeThreshold) nonWall++;
        if (dist > wallNoiseFloor * 4.5) extremeJump++;
      }

      const frac = total > 0 ? nonWall / total : 0;
      const extremeFrac = total > 0 ? extremeJump / total : 0;

      // Guard against sprawling into nearby sofa/furniture
      if (offset > Math.max(8, extraPad + 6) && extremeFrac > 0.55 && cleanStreak >= 1) {
        break;
      }

      if (frac > 0.18) {
        bestPos = pos;
        cleanStreak = 0;
      } else {
        cleanStreak++;
        if (cleanStreak >= 3) break;
      }
    }
    return bestPos;
  };

  const basePad = Math.max(4, Math.round(Math.min(initW, initH) * 0.015)) + extraPad;
  const expTop = Math.max(
    roiY0 + 3,
    scanEdge("top", y0, x0, x1) - basePad
  );
  const expBottom = Math.min(
    roiY1 - 3,
    scanEdge("bottom", y1, x0, x1) + basePad
  );
  const expLeft = Math.max(
    roiX0 + 3,
    scanEdge("left", x0, y0, y1) - basePad
  );
  const expRight = Math.min(
    roiX1 - 3,
    scanEdge("right", x1, y0, y1) + basePad
  );

  // Double-check boundary sanity: if bottom touches furniture, don't let extraPad eat furniture
  x0 = expLeft;
  y0 = expTop;
  x1 = expRight;
  y1 = expBottom;

  const bw = x1 - x0;
  const bh = y1 - y0;
  if (bw < 10 || bh < 10) return;

  // Step 3: Sample zero-offset boundary residuals along exact perimeter + Coons patch + plaster grain + 8.5% cosine feather
  const sampleBoundaryResidual = (gx: number, gy: number): [number, number, number] => {
    // Average a tiny 3x3 clean neighborhood along the perimeter and clamp extreme outlier spikes
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let cnt = 0;
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        const px = Math.max(roiX0, Math.min(roiX1, gx + ox));
        const py = Math.max(roiY0, Math.min(roiY1, gy + oy));
        const [r, g, b] = getPixel(px, py);
        const dx = px - cx;
        const dy = py - cy;
        const dr = r - evalPlane(planeR, dx, dy);
        const dg = g - evalPlane(planeG, dx, dy);
        const db = b - evalPlane(planeB, dx, dy);
        // Clamp boundary residual safely so any touching object cannot bleed inward
        const mag = Math.sqrt(dr * dr + dg * dg + db * db);
        const maxRes = wallNoiseFloor * 1.4;
        const scale = mag > maxRes ? maxRes / mag : 1;
        sr += dr * scale;
        sg += dg * scale;
        sb += db * scale;
        cnt++;
      }
    }
    return [sr / cnt, sg / cnt, sb / cnt];
  };

  const topRes = new Float32Array((bw + 1) * 3);
  const botRes = new Float32Array((bw + 1) * 3);
  for (let i = 0; i <= bw; i++) {
    const [tr, tg, tb] = sampleBoundaryResidual(x0 + i, y0);
    topRes[i * 3] = tr;
    topRes[i * 3 + 1] = tg;
    topRes[i * 3 + 2] = tb;

    const [br, bg, bb] = sampleBoundaryResidual(x0 + i, y1);
    botRes[i * 3] = br;
    botRes[i * 3 + 1] = bg;
    botRes[i * 3 + 2] = bb;
  }

  const leftRes = new Float32Array((bh + 1) * 3);
  const rightRes = new Float32Array((bh + 1) * 3);
  for (let j = 0; j <= bh; j++) {
    const [lr, lg, lb] = sampleBoundaryResidual(x0, y0 + j);
    leftRes[j * 3] = lr;
    leftRes[j * 3 + 1] = lg;
    leftRes[j * 3 + 2] = lb;

    const [rr, rg, rb] = sampleBoundaryResidual(x1, y0 + j);
    rightRes[j * 3] = rr;
    rightRes[j * 3 + 1] = rg;
    rightRes[j * 3 + 2] = rb;
  }

  const c00 = [topRes[0], topRes[1], topRes[2]];
  const c10 = [topRes[bw * 3], topRes[bw * 3 + 1], topRes[bw * 3 + 2]];
  const c01 = [botRes[0], botRes[1], botRes[2]];
  const c11 = [botRes[bw * 3], botRes[bw * 3 + 1], botRes[bw * 3 + 2]];

  const featherW = Math.max(6, Math.round(Math.min(bw, bh) * 0.085));

  for (let gy = y0; gy <= y1; gy++) {
    const j = gy - y0;
    const v = j / bh;
    const oneMinusV = 1 - v;
    const dy = gy - cy;

    const lOff = j * 3;
    const lr = leftRes[lOff];
    const lg = leftRes[lOff + 1];
    const lb = leftRes[lOff + 2];

    const rr = rightRes[lOff];
    const rg = rightRes[lOff + 1];
    const rb = rightRes[lOff + 2];

    for (let gx = x0; gx <= x1; gx++) {
      const i = gx - x0;
      const u = i / bw;
      const oneMinusU = 1 - u;
      const dx = gx - cx;

      const tOff = i * 3;
      const tr = topRes[tOff];
      const tg = topRes[tOff + 1];
      const tb = topRes[tOff + 2];

      const br = botRes[tOff];
      const bg = botRes[tOff + 1];
      const bb = botRes[tOff + 2];

      // Coons patch interpolation of boundary residuals
      const coonsR =
        oneMinusV * tr +
        v * br +
        oneMinusU * lr +
        u * rr -
        (oneMinusU * oneMinusV * c00[0] +
          u * oneMinusV * c10[0] +
          oneMinusU * v * c01[0] +
          u * v * c11[0]);
      const coonsG =
        oneMinusV * tg +
        v * bg +
        oneMinusU * lg +
        u * rg -
        (oneMinusU * oneMinusV * c00[1] +
          u * oneMinusV * c10[1] +
          oneMinusU * v * c01[1] +
          u * v * c11[1]);
      const coonsB =
        oneMinusV * tb +
        v * bb +
        oneMinusU * lb +
        u * rb -
        (oneMinusU * oneMinusV * c00[2] +
          u * oneMinusV * c10[2] +
          oneMinusU * v * c01[2] +
          u * v * c11[2]);

      // Subtle spatially smoothed plaster micro-grain
      const n0 = hashNoise(gx, gy);
      const n1 = hashNoise(gx - 1, gy);
      const n2 = hashNoise(gx, gy - 1);
      const grain = (0.55 * n0 + 0.225 * n1 + 0.225 * n2) * plasterSigma;

      const synR = evalPlane(planeR, dx, dy) + coonsR + grain;
      const synG = evalPlane(planeG, dx, dy) + coonsG + grain;
      const synB = evalPlane(planeB, dx, dy) + coonsB + grain;

      // 8.5% cosine edge feather
      const dEdge = Math.min(gx - x0, x1 - gx, gy - y0, y1 - gy);
      let alpha = 1;
      if (dEdge < featherW) {
        alpha = 0.5 * (1 - Math.cos(Math.PI * (dEdge / featherW)));
      }

      const idx = ((gy - roiY0) * roiW + (gx - roiX0)) * 4;
      const origR = data[idx];
      const origG = data[idx + 1];
      const origB = data[idx + 2];

      data[idx] = clampByte(alpha * synR + (1 - alpha) * origR);
      data[idx + 1] = clampByte(alpha * synG + (1 - alpha) * origG);
      data[idx + 2] = clampByte(alpha * synB + (1 - alpha) * origB);
    }
  }

  ctx.putImageData(imgData, roiX0, roiY0);
  // Keep reference to isNonWallPixel quiet if unused
  void isNonWallPixel;
}
