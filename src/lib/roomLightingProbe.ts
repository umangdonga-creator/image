import type { LightingParams, RoomAnalysis } from "../types/studio";

export interface ProbedRoomLighting {
  wallMeanLum: number;
  wallWarmth: number;
  measuredLightAngleDeg: number;
  gradientConfidence: number;
  blendedLighting: LightingParams;
}

/**
 * Probes the actual interior room pixels across the wall region to measure
 * directional light gradients, wall luminance, and color temperature, then
 * fuses them with Gemini Vision's semantic lighting analysis.
 */
export function probeRoomLighting(
  roomImg: HTMLImageElement,
  analysis: RoomAnalysis
): ProbedRoomLighting {
  const w = 160;
  const h = Math.max(60, Math.round((roomImg.naturalHeight / roomImg.naturalWidth) * w));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  if (!ctx) {
    return {
      wallMeanLum: 195,
      wallWarmth: analysis.lighting.warmth,
      measuredLightAngleDeg: analysis.lighting.lightSourceAngleDeg,
      gradientConfidence: 0,
      blendedLighting: { ...analysis.lighting },
    };
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.drawImage(roomImg, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;

  // Sample wall region around targetCenter and wallSeedPoints (skipping any existing frame box)
  const box = analysis.existingFrameBox;
  const isInsideOldFrame = (px: number, py: number): boolean => {
    if (!box) return false;
    const nx = (px / w) * 1000;
    const ny = (py / h) * 1000;
    return nx >= box.xmin - 20 && nx <= box.xmax + 20 && ny >= box.ymin - 20 && ny <= box.ymax + 20;
  };

  // Focus on upper-to-mid wall span where wall paint lives
  const yMin = Math.round(h * 0.08);
  const yMax = Math.round(h * 0.62);
  const xMin = Math.round(w * 0.08);
  const xMax = Math.round(w * 0.92);

  let sumLum = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  // Weighted linear fit of luminance L(x, y) = c0 + gx * x + gy * y to measure directional light falloff
  let sx = 0,
    sy = 0,
    sxx = 0,
    syy = 0,
    sxy = 0,
    sL = 0,
    sxL = 0,
    syL = 0;

  // First compute median wall color near seed points so furniture/curtains don't skew gradient
  const seedCoords = [
    ...(analysis.wallSeedPoints ?? []),
    analysis.targetCenter,
  ].map((p) => ({
    x: Math.max(2, Math.min(w - 3, Math.round((p.x / 1000) * w))),
    y: Math.max(2, Math.min(h - 3, Math.round((p.y / 1000) * h))),
  }));

  let refR = 0,
    refG = 0,
    refB = 0,
    refN = 0;
  for (const s of seedCoords) {
    if (isInsideOldFrame(s.x, s.y)) continue;
    for (let oy = -2; oy <= 2; oy++) {
      for (let ox = -2; ox <= 2; ox++) {
        const px = Math.max(0, Math.min(w - 1, s.x + ox));
        const py = Math.max(0, Math.min(h - 1, s.y + oy));
        const idx = (py * w + px) * 4;
        refR += data[idx];
        refG += data[idx + 1];
        refB += data[idx + 2];
        refN++;
      }
    }
  }
  if (refN > 0) {
    refR /= refN;
    refG /= refN;
    refB /= refN;
  } else {
    refR = 200;
    refG = 198;
    refB = 192;
  }
  const refCb = -0.1687 * refR - 0.3313 * refG + 0.5 * refB;
  const refCr = 0.5 * refR - 0.4187 * refG - 0.0813 * refB;

  for (let py = yMin; py <= yMax; py++) {
    for (let px = xMin; px <= xMax; px++) {
      if (isInsideOldFrame(px, py)) continue;
      const idx = (py * w + px) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const cb = -0.1687 * r - 0.3313 * g + 0.5 * b;
      const cr = 0.5 * r - 0.4187 * g - 0.0813 * b;
      if (Math.hypot(cb - refCb, cr - refCr) > 16) continue;

      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const nx = (px - w * 0.5) / w;
      const ny = (py - h * 0.35) / h;

      sumLum += lum;
      sumR += r;
      sumG += g;
      sumB += b;
      count++;

      sx += nx;
      sy += ny;
      sxx += nx * nx;
      syy += ny * ny;
      sxy += nx * ny;
      sL += lum;
      sxL += nx * lum;
      syL += ny * lum;
    }
  }

  const wallMeanLum = count > 0 ? sumLum / count : 195;
  const meanR = count > 0 ? sumR / count : 200;
  const meanB = count > 0 ? sumB / count : 195;
  const pixelWarmth = Math.max(-0.85, Math.min(0.85, (meanR - meanB) / 48));

  // Solve 3x3 for luminance gradient (gx, gy) across the wall
  let gx = 0;
  let gy = -8;
  if (count > 25) {
    const det =
      count * (sxx * syy - sxy * sxy) -
      sx * (sx * syy - sy * sxy) +
      sy * (sx * sxy - sy * sxx);
    if (Math.abs(det) > 1e-6) {
      const numX =
        count * (sxL * syy - syL * sxy) -
        sL * (sx * syy - sy * sxy) +
        sy * (sx * syL - sy * sxL);
      const numY =
        count * (sxx * syL - sxy * sxL) -
        sx * (sx * syL - sy * sxL) +
        sL * (sx * sxy - sy * sxx);
      gx = numX / det;
      gy = numY / det;
    }
  }

  // Light source is in the direction of INCREASING wall brightness (+gx, +gy)
  // Angle convention: 0 = top (gy < 0), 90 = right (gx > 0), 180 = bottom (gy > 0), 270 = left (gx < 0)
  const gradMag = Math.hypot(gx, gy);
  const measuredLightAngleDeg =
    ((Math.atan2(gx, -gy) * 180) / Math.PI + 360) % 360;

  // Strong wall brightness gradient (> ~12 luminance units across wall) => high confidence
  const gradientConfidence = Math.max(0, Math.min(0.75, (gradMag - 5) / 38));

  // Circular blend between Gemini Vision semantic angle and pixel-measured gradient angle
  const aiRad = (analysis.lighting.lightSourceAngleDeg * Math.PI) / 180;
  const pxRad = (measuredLightAngleDeg * Math.PI) / 180;
  const wPx = gradientConfidence * 0.55;
  const wAi = 1 - wPx;
  const bx = Math.sin(aiRad) * wAi + Math.sin(pxRad) * wPx;
  const by = Math.cos(aiRad) * wAi + Math.cos(pxRad) * wPx;
  const blendedAngle = ((Math.atan2(bx, by) * 180) / Math.PI + 360) % 360;

  // Harmonize ambient brightness & warmth subtly with real room wall luminance
  const normWallLum = Math.max(0.68, Math.min(1.16, wallMeanLum / 205));
  const blendedBrightness =
    analysis.lighting.ambientBrightness * 0.65 + normWallLum * 0.35;
  const blendedWarmth =
    analysis.lighting.warmth * 0.65 + pixelWarmth * 0.35;

  // Ensure shadow intensity feels naturally grounded to the room's directional contrast
  const dirContrastBoost = Math.min(0.14, gradMag / 220);
  const blendedIntensity = Math.max(
    0.34,
    Math.min(0.82, analysis.lighting.shadowIntensity + dirContrastBoost)
  );

  return {
    wallMeanLum,
    wallWarmth: blendedWarmth,
    measuredLightAngleDeg,
    gradientConfidence,
    blendedLighting: {
      ...analysis.lighting,
      lightSourceAngleDeg: Math.round(blendedAngle),
      warmth: Math.max(-1, Math.min(1, blendedWarmth)),
      ambientBrightness: Math.max(0.62, Math.min(1.22, blendedBrightness)),
      shadowIntensity: blendedIntensity,
    },
  };
}
