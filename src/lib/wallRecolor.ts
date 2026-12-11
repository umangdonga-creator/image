import type { RoomAnalysis, WallPaintAdjustment } from "../types/studio";

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return [r || 36, g || 36, b || 34];
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return [r, g, b];
    }
  }
  return [36, 36, 34];
}

function rgbToYCbCr(r: number, g: number, b: number): [number, number, number] {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
  return [y, cb, cr];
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

function pointInPoly(
  px: number,
  py: number,
  poly: Array<{ x: number; y: number }>
): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x,
      yi = poly[i].y;
    const xj = poly[j].x,
      yj = poly[j].y;
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function separableBoxBlur(
  src: Float32Array,
  w: number,
  h: number,
  radius: number
): Float32Array {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  const win = radius * 2 + 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const idx = Math.max(0, Math.min(w - 1, k));
      sum += src[row + idx];
    }
    tmp[row] = sum / win;
    for (let x = 1; x < w; x++) {
      const addIdx = Math.min(w - 1, x + radius);
      const remIdx = Math.max(0, x - radius - 1);
      sum += src[row + addIdx] - src[row + remIdx];
      tmp[row + x] = sum / win;
    }
  }

  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const row = Math.max(0, Math.min(h - 1, k)) * w;
      sum += tmp[row + x];
    }
    dst[x] = sum / win;
    for (let y = 1; y < h; y++) {
      const addRow = Math.min(h - 1, y + radius) * w;
      const remRow = Math.max(0, y - radius - 1) * w;
      sum += tmp[addRow + x] - tmp[remRow + x];
      dst[y * w + x] = sum / win;
    }
  }

  return dst;
}

/**
 * Fast typed-array min-heap for edge-stopped geodesic wall segmentation.
 */
class MinHeap {
  private keys: Float32Array;
  private vals: Int32Array;
  public size = 0;

  constructor(capacity: number) {
    this.keys = new Float32Array(capacity);
    this.vals = new Int32Array(capacity);
  }

  push(key: number, val: number): void {
    let i = this.size++;
    if (i >= this.keys.length) {
      const nextKeys = new Float32Array(this.keys.length * 2);
      const nextVals = new Int32Array(this.vals.length * 2);
      nextKeys.set(this.keys);
      nextVals.set(this.vals);
      this.keys = nextKeys;
      this.vals = nextVals;
    }
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= key) break;
      this.keys[i] = this.keys[p];
      this.vals[i] = this.vals[p];
      i = p;
    }
    this.keys[i] = key;
    this.vals[i] = val;
  }

  pop(): [number, number] {
    const topKey = this.keys[0];
    const topVal = this.vals[0];
    const lastIdx = --this.size;
    if (lastIdx > 0) {
      const k = this.keys[lastIdx];
      const v = this.vals[lastIdx];
      let i = 0;
      const half = lastIdx >> 1;
      while (i < half) {
        let c = (i << 1) + 1;
        const r = c + 1;
        if (r < lastIdx && this.keys[r] < this.keys[c]) c = r;
        if (k <= this.keys[c]) break;
        this.keys[i] = this.keys[c];
        this.vals[i] = this.vals[c];
        i = c;
      }
      this.keys[i] = k;
      this.vals[i] = v;
    }
    return [topKey, topVal];
  }
}

/**
 * Edge-locked, guided-filter wall segmentation + albedo-preserving wall recoloring.
 * Eliminates blurry boundary halos by snapping the wall matte directly to architectural
 * edges (curtains, ceiling trim, headboards, sofas) using a joint guided filter.
 */
export function recolorWallSurface(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  analysis: RoomAnalysis,
  wallPaint: WallPaintAdjustment
): void {
  const [rawTargetR, rawTargetG, rawTargetB] = parseHexRgb(wallPaint.targetHex);
  const bScale = Math.max(0.18, Math.min(1.35, wallPaint.brightnessScale));
  const targetR = rawTargetR * bScale;
  const targetG = rawTargetG * bScale;
  const targetB = rawTargetB * bScale;
  const strength = Math.max(0, Math.min(1, wallPaint.strength));
  if (strength <= 0.01) return;

  const fullImg = ctx.getImageData(0, 0, width, height);
  const fullData = fullImg.data;

  // Build gently expanded wallPolygon as a loose spatial prior (not a hard mask!)
  // so sunlit wall regions right up against curtains/windows are never prematurely clipped.
  const polyNorm =
    analysis.wallPolygon && analysis.wallPolygon.length >= 3
      ? analysis.wallPolygon
      : [
          { x: 20, y: 15 },
          { x: 980, y: 15 },
          { x: 980, y: 780 },
          { x: 20, y: 780 },
        ];

  let polyCx = 0,
    polyCy = 0;
  for (const p of polyNorm) {
    polyCx += p.x;
    polyCy += p.y;
  }
  polyCx /= polyNorm.length;
  polyCy /= polyNorm.length;

  const expandedPolyPx = polyNorm.map((p) => {
    const dx = p.x - polyCx;
    const dy = p.y - polyCy;
    return {
      x: Math.max(0, Math.min(width, ((polyCx + dx * 1.12) / 1000) * width)),
      y: Math.max(0, Math.min(height, ((polyCy + dy * 1.12) / 1000) * height)),
    };
  });

  // 1. Downsample to ~440px working grid for fast edge-stopped geodesic region growing
  const maxGrid = 440;
  const scale = Math.min(1, maxGrid / Math.max(width, height));
  const gw = Math.max(48, Math.round(width * scale));
  const gh = Math.max(48, Math.round(height * scale));

  const gR = new Float32Array(gw * gh);
  const gG = new Float32Array(gw * gh);
  const gB = new Float32Array(gw * gh);
  const gY = new Float32Array(gw * gh);
  const gCb = new Float32Array(gw * gh);
  const gCr = new Float32Array(gw * gh);
  const inExpandedPrior = new Uint8Array(gw * gh);

  const gridPoly = expandedPolyPx.map((p) => ({
    x: p.x * (gw / width),
    y: p.y * (gh / height),
  }));

  for (let gy = 0; gy < gh; gy++) {
    const sy = Math.min(height - 1, Math.round((gy + 0.5) * (height / gh)));
    const rowOff = gy * gw;
    for (let gx = 0; gx < gw; gx++) {
      const sx = Math.min(width - 1, Math.round((gx + 0.5) * (width / gw)));
      const idx = (sy * width + sx) * 4;
      const r = fullData[idx];
      const g = fullData[idx + 1];
      const b = fullData[idx + 2];
      const [y, cb, cr] = rgbToYCbCr(r, g, b);
      const gi = rowOff + gx;
      gR[gi] = r;
      gG[gi] = g;
      gB[gi] = b;
      gY[gi] = y;
      gCb[gi] = cb;
      gCr[gi] = cr;
      inExpandedPrior[gi] = pointInPoly(gx + 0.5, gy + 0.5, gridPoly) ? 1 : 0;
    }
  }

  // Compute Sobel edge magnitude on working grid to detect crisp ceiling/curtain/headboard boundaries
  const gEdge = new Float32Array(gw * gh);
  for (let gy = 1; gy < gh - 1; gy++) {
    for (let gx = 1; gx < gw - 1; gx++) {
      const i = gy * gw + gx;
      const dxR = gR[i + 1] - gR[i - 1];
      const dyR = gR[i + gw] - gR[i - gw];
      const dxG = gG[i + 1] - gG[i - 1];
      const dyG = gG[i + gw] - gG[i - gw];
      const dxB = gB[i + 1] - gB[i - 1];
      const dyB = gB[i + gw] - gB[i - gw];
      const mag =
        Math.hypot(dxR, dyR) * 0.3 +
        Math.hypot(dxG, dyG) * 0.5 +
        Math.hypot(dxB, dyB) * 0.2;
      gEdge[i] = mag * 0.5;
    }
  }

  // Sample bare wall seeds
  const rawSeeds = [
    ...(analysis.wallSeedPoints ?? []),
    analysis.targetCenter,
  ].map((s) => ({
    gx: Math.max(2, Math.min(gw - 3, Math.round((s.x / 1000) * gw))),
    gy: Math.max(2, Math.min(gh - 3, Math.round((s.y / 1000) * gh))),
  }));

  const seedYs: number[] = [];
  const seedCbs: number[] = [];
  const seedCrs: number[] = [];
  const validSeeds: number[] = [];

  for (const s of rawSeeds) {
    const centerIdx = s.gy * gw + s.gx;
    validSeeds.push(centerIdx);
    for (let oy = -2; oy <= 2; oy++) {
      for (let ox = -2; ox <= 2; ox++) {
        const si = (s.gy + oy) * gw + (s.gx + ox);
        if (gEdge[si] < 12) {
          seedYs.push(gY[si]);
          seedCbs.push(gCb[si]);
          seedCrs.push(gCr[si]);
        }
      }
    }
  }

  const medY = Math.max(28, median(seedYs.length > 0 ? seedYs : [190]));
  const medCb = median(seedCbs.length > 0 ? seedCbs : [0]);
  const medCr = median(seedCrs.length > 0 ? seedCrs : [0]);
  const madC = median(
    seedCbs.map((cb, idx) => Math.hypot(cb - medCb, seedCrs[idx] - medCr))
  );
  const chromaTol = Math.max(7.5, Math.min(18, madC * 3.2 + 4.5));

  // 2. Edge-Stopped Geodesic Dijkstra Flood Fill from wall seeds
  const dist = new Float32Array(gw * gh);
  dist.fill(1e9);
  const visited = new Uint8Array(gw * gh);
  const heap = new MinHeap(gw * 4);

  for (const idx of validSeeds) {
    dist[idx] = 0;
    heap.push(0, idx);
  }

  const maxCost = 52;
  const dirs = [-1, 1, -gw, gw, -gw - 1, -gw + 1, gw - 1, gw + 1];
  const dirStepLen = [1, 1, 1, 1, 1.414, 1.414, 1.414, 1.414];

  while (heap.size > 0) {
    const [d, u] = heap.pop();
    if (visited[u]) continue;
    visited[u] = 1;
    if (d > maxCost) break;

    const ux = u % gw;
    const uy = (u / gw) | 0;

    for (let k = 0; k < 8; k++) {
      const v = u + dirs[k];
      const vx = ux + (k === 0 || k === 4 || k === 6 ? -1 : k === 1 || k === 5 || k === 7 ? 1 : 0);
      const vy = uy + (k === 2 || k === 4 || k === 5 ? -1 : k === 3 || k === 6 || k === 7 ? 1 : 0);
      if (vx < 0 || vx >= gw || vy < 0 || vy >= gh) continue;
      if (visited[v]) continue;

      const stepColorDiff = Math.hypot(
        gR[v] - gR[u],
        gG[v] - gG[u],
        gB[v] - gB[u]
      );
      const chromaDiff = Math.hypot(gCb[v] - medCb, gCr[v] - medCr);
      const edgeBarrier = gEdge[v];

      // Strong penalty at crisp edges (curtains, headboards, ceilings) and outside expanded wall prior
      const edgePenalty = edgeBarrier > 7.5 ? (edgeBarrier - 7.5) * 2.4 : 0;
      const stepPenalty = stepColorDiff > 6 ? (stepColorDiff - 6) * 1.45 : stepColorDiff * 0.12;
      const chromaPenalty = chromaDiff > chromaTol ? (chromaDiff - chromaTol) * 1.35 : 0;
      const priorPenalty = inExpandedPrior[v] ? 0 : 6.5;

      const stepCost =
        (0.06 * dirStepLen[k]) +
        stepPenalty +
        edgePenalty +
        chromaPenalty +
        priorPenalty;

      const nd = d + stepCost;
      if (nd < dist[v] && nd <= maxCost) {
        dist[v] = nd;
        heap.push(nd, v);
      }
    }
  }

  // Convert geodesic distance into crisp working mask [0..1]
  const gMask = new Float32Array(gw * gh);
  for (let i = 0; i < gw * gh; i++) {
    const d = dist[i];
    if (d <= 28) {
      gMask[i] = 1.0;
    } else if (d < maxCost) {
      gMask[i] = 1.0 - (d - 28) / (maxCost - 28);
    } else {
      gMask[i] = 0.0;
    }
  }

  // Compute tight ROI from active mask pixels to speed up full-res Guided Filter
  let minGx = gw - 1,
    minGy = gh - 1,
    maxGx = 0,
    maxGy = 0;
  let anyActive = false;
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      if (gMask[gy * gw + gx] > 0.02) {
        anyActive = true;
        if (gx < minGx) minGx = gx;
        if (gy < minGy) minGy = gy;
        if (gx > maxGx) maxGx = gx;
        if (gy > maxGy) maxGy = gy;
      }
    }
  }
  if (!anyActive) return;

  const padPx = 20;
  const minX = Math.max(0, Math.floor((minGx / gw) * width) - padPx);
  const minY = Math.max(0, Math.floor((minGy / gh) * height) - padPx);
  const maxX = Math.min(width - 1, Math.ceil(((maxGx + 1) / gw) * width) + padPx);
  const maxY = Math.min(height - 1, Math.ceil(((maxGy + 1) / gh) * height) + padPx);
  const roiW = maxX - minX + 1;
  const roiH = maxY - minY + 1;

  // 3. Bilinearly upsample geodesic mask + extract full-res guidance luminance I on ROI
  const N = roiW * roiH;
  const pMask = new Float32Array(N);
  const guideI = new Float32Array(N);
  const I2 = new Float32Array(N);
  const Ip = new Float32Array(N);

  for (let ly = 0; ly < roiH; ly++) {
    const gyFull = minY + ly;
    const fgY = Math.max(0, Math.min(gh - 1.001, (gyFull / height) * gh));
    const y0 = fgY | 0;
    const y1 = Math.min(gh - 1, y0 + 1);
    const fy = fgY - y0;

    for (let lx = 0; lx < roiW; lx++) {
      const gxFull = minX + lx;
      const fgX = Math.max(0, Math.min(gw - 1.001, (gxFull / width) * gw));
      const x0 = fgX | 0;
      const x1 = Math.min(gw - 1, x0 + 1);
      const fx = fgX - x0;

      const m00 = gMask[y0 * gw + x0];
      const m10 = gMask[y0 * gw + x1];
      const m01 = gMask[y1 * gw + x0];
      const m11 = gMask[y1 * gw + x1];
      const p =
        m00 * (1 - fx) * (1 - fy) +
        m10 * fx * (1 - fy) +
        m01 * (1 - fx) * fy +
        m11 * fx * fy;

      const fIdx = (gyFull * width + gxFull) * 4;
      const lum =
        0.299 * fullData[fIdx] +
        0.587 * fullData[fIdx + 1] +
        0.114 * fullData[fIdx + 2];

      const idx = ly * roiW + lx;
      pMask[idx] = p;
      guideI[idx] = lum;
      I2[idx] = lum * lum;
      Ip[idx] = lum * p;
    }
  }

  // 4. Joint Guided Filter: snaps mask boundaries precisely to real edges in guideI (zero blurry halo!)
  const gfRadius = Math.max(5, Math.min(12, Math.round(Math.min(width, height) * 0.0075)));
  const eps = 160.0; // tuned for 0..255 luminance guidance

  const meanI = separableBoxBlur(guideI, roiW, roiH, gfRadius);
  const meanP = separableBoxBlur(pMask, roiW, roiH, gfRadius);
  const corrI = separableBoxBlur(I2, roiW, roiH, gfRadius);
  const corrIp = separableBoxBlur(Ip, roiW, roiH, gfRadius);

  const aBuf = new Float32Array(N);
  const bBuf = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const varI = Math.max(0, corrI[i] - meanI[i] * meanI[i]);
    const covIp = corrIp[i] - meanI[i] * meanP[i];
    const a = covIp / (varI + eps);
    aBuf[i] = a;
    bBuf[i] = meanP[i] - a * meanI[i];
  }

  const meanA = separableBoxBlur(aBuf, roiW, roiH, gfRadius);
  const meanB = separableBoxBlur(bBuf, roiW, roiH, gfRadius);

  // Smooth local luminance for plaster grain extraction
  const smoothLum = separableBoxBlur(guideI, roiW, roiH, 2);

  // 5. Recolor wall pixels preserving directional window light falloff and natural plaster grain
  const [targetLum] = rgbToYCbCr(targetR, targetG, targetB);
  const isDarkTarget = targetLum < 95;

  for (let ly = 0; ly < roiH; ly++) {
    const gyFull = minY + ly;
    for (let lx = 0; lx < roiW; lx++) {
      const gxFull = minX + lx;
      const i = ly * roiW + lx;

      let q = meanA[i] * guideI[i] + meanB[i];
      if (q <= 0.02) continue;
      if (q >= 0.98) q = 1.0;
      else {
        // Crisp anti-aliased edge transition without hazy fade
        q = Math.max(0, Math.min(1, (q - 0.12) / 0.76));
        q = q * q * (3 - 2 * q);
      }

      const alpha = q * strength;
      if (alpha <= 0.005) continue;

      const y = guideI[i];
      const localY = smoothLum[i];
      const grain = y - localY;

      // Preserve natural directional window lighting gradient across the wall
      const relLum = Math.max(0.32, Math.min(1.62, localY / medY));
      const effectiveRel = isDarkTarget ? Math.pow(relLum, 1.32) : relLum;
      const grainOffset = grain * (isDarkTarget ? 0.55 : 0.88);

      const newR = targetR * effectiveRel + grainOffset;
      const newG = targetG * effectiveRel + grainOffset;
      const newB = targetB * effectiveRel + grainOffset;

      const fIdx = (gyFull * width + gxFull) * 4;
      const invA = 1 - alpha;
      fullData[fIdx] = clampByte(alpha * newR + invA * fullData[fIdx]);
      fullData[fIdx + 1] = clampByte(alpha * newG + invA * fullData[fIdx + 1]);
      fullData[fIdx + 2] = clampByte(alpha * newB + invA * fullData[fIdx + 2]);
    }
  }

  ctx.putImageData(fullImg, 0, 0);
}
