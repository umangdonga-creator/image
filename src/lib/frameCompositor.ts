import {
  LANDSCAPE_PRESETS,
  PORTRAIT_PRESETS,
  type FrameSettings,
  type RoomAnalysis,
} from "../types/studio";
import { removeExistingWallFrame } from "./wallInpaint";

export interface Point2D {
  x: number;
  y: number;
}

export interface FramePlacementResult {
  frontCorners: [Point2D, Point2D, Point2D, Point2D]; // TL, TR, BR, BL
  backCorners: [Point2D, Point2D, Point2D, Point2D];
  center: Point2D;
  frameWidthPx: number;
  frameHeightPx: number;
}

/**
 * Computes full-HD / native target canvas dimensions:
 * - Preserves 100% native resolution up to 8192px
 * - Guarantees at least 2400px on the long edge for smaller room uploads
 */
export function getTargetDimensions(
  naturalWidth: number,
  naturalHeight: number,
  maxPreviewLongEdge?: number
): { width: number; height: number } {
  const longEdge = Math.max(naturalWidth, naturalHeight);
  let targetLongEdge = longEdge;

  if (maxPreviewLongEdge) {
    targetLongEdge = Math.min(longEdge, maxPreviewLongEdge);
    if (targetLongEdge < 1200 && longEdge >= 1200) {
      targetLongEdge = 1200;
    }
  } else {
    if (longEdge < 2400) {
      targetLongEdge = 2400;
    } else if (longEdge > 8192) {
      targetLongEdge = 8192;
    }
  }

  const scale = targetLongEdge / longEdge;
  return {
    width: Math.round(naturalWidth * scale),
    height: Math.round(naturalHeight * scale),
  };
}

/**
 * Prepares an inpainted base room canvas (cached for smooth interactive dragging).
 */
export function prepareBaseRoomCanvas(
  roomImg: HTMLImageElement,
  analysis: RoomAnalysis,
  inpaintPadExpand: number,
  maxPreviewLongEdge?: number
): HTMLCanvasElement {
  const { width, height } = getTargetDimensions(
    roomImg.naturalWidth,
    roomImg.naturalHeight,
    maxPreviewLongEdge
  );
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return canvas;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(roomImg, 0, 0, width, height);

  if (analysis.scenario === "existing-frame" && analysis.existingFrameBox) {
    removeExistingWallFrame(
      ctx,
      width,
      height,
      analysis.existingFrameBox,
      inpaintPadExpand
    );
  }

  return canvas;
}

function project3DPoint(
  lx: number,
  ly: number,
  lz: number,
  yawRad: number,
  pitchRad: number,
  rollRad: number,
  focal: number,
  cx: number,
  cy: number
): Point2D {
  // Rotate around Y (yaw)
  const cosY = Math.cos(yawRad);
  const sinY = Math.sin(yawRad);
  const x1 = lx * cosY + lz * sinY;
  const z1 = -lx * sinY + lz * cosY;

  // Rotate around X (pitch)
  const cosX = Math.cos(pitchRad);
  const sinX = Math.sin(pitchRad);
  const y2 = ly * cosX - z1 * sinX;
  const z2 = ly * sinX + z1 * cosX;

  // Perspective projection
  const denom = Math.max(focal * 0.25, focal + z2);
  const pScale = focal / denom;
  const px = x1 * pScale;
  const py = y2 * pScale;

  // In-plane roll
  const cosR = Math.cos(rollRad);
  const sinR = Math.sin(rollRad);
  return {
    x: cx + px * cosR - py * sinR,
    y: cy + px * sinR + py * cosR,
  };
}

export function computeFramePlacement(
  canvasWidth: number,
  canvasHeight: number,
  analysis: RoomAnalysis,
  settings: FrameSettings
): FramePlacementResult {
  const presets =
    settings.ratio === "3:4" ? PORTRAIT_PRESETS : LANDSCAPE_PRESETS;
  const preset = presets[settings.sizeIndex] ?? presets[2];
  const physicalWidthInches =
    preset.widthInches * (settings.zoomPercent / 100);
  const physicalHeightInches =
    preset.heightInches * (settings.zoomPercent / 100);

  const pxPerInch = canvasWidth / analysis.wallWidthInches;
  const frameWidthPx = physicalWidthInches * pxPerInch;
  const frameHeightPx = physicalHeightInches * pxPerInch;

  const cx =
    (analysis.targetCenter.x / 1000 + settings.offsetX) * canvasWidth;
  const cy =
    (analysis.targetCenter.y / 1000 + settings.offsetY) * canvasHeight;

  const hw = frameWidthPx * 0.5;
  const hh = frameHeightPx * 0.5;

  // Depth of molding/stretcher bar off the wall (~1.35 inches)
  const depthInches =
    settings.frameThicknessInches === 0
      ? 1.35
      : Math.max(0.95, Math.min(2.1, 0.9 + settings.frameThicknessInches * 0.45));
  const depthPx = depthInches * pxPerInch;

  // Sign convention matches server prompt: +yaw means right side recedes (z > 0)
  const yawRad = (-settings.perspectiveYaw * Math.PI) / 180;
  const pitchRad = (settings.perspectivePitch * Math.PI) / 180;
  const rollRad = (settings.rotationDeg * Math.PI) / 180;
  const focal = Math.max(canvasWidth, canvasHeight) * 1.45;

  const backCorners: [Point2D, Point2D, Point2D, Point2D] = [
    project3DPoint(-hw, -hh, 0, yawRad, pitchRad, rollRad, focal, cx, cy),
    project3DPoint(hw, -hh, 0, yawRad, pitchRad, rollRad, focal, cx, cy),
    project3DPoint(hw, hh, 0, yawRad, pitchRad, rollRad, focal, cx, cy),
    project3DPoint(-hw, hh, 0, yawRad, pitchRad, rollRad, focal, cx, cy),
  ];

  // Front face protrudes toward camera (-z in local wall normal)
  const frontCorners: [Point2D, Point2D, Point2D, Point2D] = [
    project3DPoint(-hw, -hh, -depthPx, yawRad, pitchRad, rollRad, focal, cx, cy),
    project3DPoint(hw, -hh, -depthPx, yawRad, pitchRad, rollRad, focal, cx, cy),
    project3DPoint(hw, hh, -depthPx, yawRad, pitchRad, rollRad, focal, cx, cy),
    project3DPoint(-hw, hh, -depthPx, yawRad, pitchRad, rollRad, focal, cx, cy),
  ];

  return {
    frontCorners,
    backCorners,
    center: { x: cx, y: cy },
    frameWidthPx,
    frameHeightPx,
  };
}

/**
 * Renders the 2x supersampled (up to 3600px) offscreen artwork + frame assembly.
 */
function buildSupersampledFrameCanvas(
  artImg: HTMLImageElement,
  analysis: RoomAnalysis,
  settings: FrameSettings,
  targetFrameWidthPx: number
): HTMLCanvasElement {
  const aspect = settings.ratio === "3:4" ? 3 / 4 : 4 / 3;
  const presets =
    settings.ratio === "3:4" ? PORTRAIT_PRESETS : LANDSCAPE_PRESETS;
  const preset = presets[settings.sizeIndex] ?? presets[2];

  const renderW = Math.min(
    3600,
    Math.max(800, Math.round(targetFrameWidthPx * 2))
  );
  const renderH = Math.round(renderW / aspect);

  const canvas = document.createElement("canvas");
  canvas.width = renderW;
  canvas.height = renderH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const borderFraction = settings.frameThicknessInches / preset.widthInches;
  const borderPx =
    settings.frameThicknessInches <= 0.01
      ? 0
      : Math.max(4, Math.round(renderW * borderFraction));

  const innerX = borderPx;
  const innerY = borderPx;
  const innerW = renderW - borderPx * 2;
  const innerH = renderH - borderPx * 2;

  // 1. Center-crop artwork cleanly (never stretch/distort)
  const srcW = artImg.naturalWidth;
  const srcH = artImg.naturalHeight;
  const srcAspect = srcW / srcH;
  const dstAspect = innerW / innerH;

  let cropX = 0;
  let cropY = 0;
  let cropW = srcW;
  let cropH = srcH;

  if (srcAspect > dstAspect) {
    cropW = srcH * dstAspect;
    cropX = (srcW - cropW) * 0.5;
  } else {
    cropH = srcW / dstAspect;
    cropY = (srcH - cropH) * 0.5;
  }

  // Draw artwork with ambient brightness & contrast matching
  ctx.save();
  ctx.beginPath();
  ctx.rect(innerX, innerY, innerW, innerH);
  ctx.clip();

  const b = settings.lighting.ambientBrightness;
  const c = settings.lighting.ambientContrast;
  ctx.filter = `brightness(${b.toFixed(3)}) contrast(${c.toFixed(3)})`;
  ctx.drawImage(
    artImg,
    cropX,
    cropY,
    cropW,
    cropH,
    innerX,
    innerY,
    innerW,
    innerH
  );
  ctx.filter = "none";

  // Color temperature matching (subtle warm amber or cool daylight glaze)
  const warmth = settings.lighting.warmth;
  if (Math.abs(warmth) > 0.02) {
    ctx.globalCompositeOperation = warmth > 0 ? "soft-light" : "color";
    ctx.fillStyle =
      warmth > 0
        ? `rgba(255, 206, 145, ${Math.min(0.28, warmth * 0.22)})`
        : `rgba(175, 212, 255, ${Math.min(0.24, -warmth * 0.2)})`;
    ctx.fillRect(innerX, innerY, innerW, innerH);
    ctx.globalCompositeOperation = "source-over";
  }

  const lightRad = (settings.lighting.lightSourceAngleDeg * Math.PI) / 180;
  const lightX = Math.sin(lightRad); // +1 = from right, -1 = from left
  const lightY = -Math.cos(lightRad); // +1 = from bottom, -1 = from top

  if (borderPx === 0) {
    // Frameless Canvas Wrap subtle gallery-wrap edge shading
    const edgeGradW = Math.max(4, Math.round(renderW * 0.008));
    const leftHighlight = lightX < 0 ? 0.14 : 0.03;
    const rightHighlight = lightX > 0 ? 0.14 : 0.03;
    const topHighlight = lightY < 0 ? 0.16 : 0.04;

    const tg = ctx.createLinearGradient(0, 0, 0, edgeGradW * 2);
    tg.addColorStop(0, `rgba(255,255,255,${topHighlight})`);
    tg.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = tg;
    ctx.fillRect(0, 0, renderW, edgeGradW * 2);

    const bg = ctx.createLinearGradient(0, renderH - edgeGradW * 2, 0, renderH);
    bg.addColorStop(0, "rgba(0,0,0,0)");
    bg.addColorStop(1, "rgba(0,0,0,0.22)");
    ctx.fillStyle = bg;
    ctx.fillRect(0, renderH - edgeGradW * 2, renderW, edgeGradW * 2);

    const lg = ctx.createLinearGradient(0, 0, edgeGradW * 1.5, 0);
    lg.addColorStop(0, `rgba(255,255,255,${leftHighlight})`);
    lg.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = lg;
    ctx.fillRect(0, 0, edgeGradW * 1.5, renderH);

    const rg = ctx.createLinearGradient(renderW - edgeGradW * 1.5, 0, renderW, 0);
    rg.addColorStop(0, "rgba(0,0,0,0)");
    rg.addColorStop(1, `rgba(0,0,0,${0.18 - rightHighlight * 0.5})`);
    ctx.fillStyle = rg;
    ctx.fillRect(renderW - edgeGradW * 1.5, 0, edgeGradW * 1.5, renderH);

    ctx.restore();
    return canvas;
  }

  // 2. Inner rabbet shadow cast by frame lip onto recessed artwork
  const rabbetDepth = Math.max(8, Math.round(borderPx * 0.42));
  const shadowAlphaTop = Math.max(0.1, 0.34 - lightY * 0.16);
  const shadowAlphaLeft = Math.max(0.1, 0.34 - lightX * 0.16);
  const shadowAlphaRight = Math.max(0.1, 0.34 + lightX * 0.16);
  const shadowAlphaBottom = Math.max(0.08, 0.24 + lightY * 0.14);

  const rTop = ctx.createLinearGradient(0, innerY, 0, innerY + rabbetDepth);
  rTop.addColorStop(0, `rgba(0,0,0,${shadowAlphaTop})`);
  rTop.addColorStop(0.35, `rgba(0,0,0,${shadowAlphaTop * 0.4})`);
  rTop.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = rTop;
  ctx.fillRect(innerX, innerY, innerW, rabbetDepth);

  const rLeft = ctx.createLinearGradient(innerX, 0, innerX + rabbetDepth, 0);
  rLeft.addColorStop(0, `rgba(0,0,0,${shadowAlphaLeft})`);
  rLeft.addColorStop(0.35, `rgba(0,0,0,${shadowAlphaLeft * 0.4})`);
  rLeft.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = rLeft;
  ctx.fillRect(innerX, innerY, rabbetDepth, innerH);

  const rRight = ctx.createLinearGradient(
    innerX + innerW - rabbetDepth,
    0,
    innerX + innerW,
    0
  );
  rRight.addColorStop(0, "rgba(0,0,0,0)");
  rRight.addColorStop(0.65, `rgba(0,0,0,${shadowAlphaRight * 0.4})`);
  rRight.addColorStop(1, `rgba(0,0,0,${shadowAlphaRight})`);
  ctx.fillStyle = rRight;
  ctx.fillRect(innerX + innerW - rabbetDepth, innerY, rabbetDepth, innerH);

  const rBot = ctx.createLinearGradient(
    0,
    innerY + innerH - rabbetDepth * 0.8,
    0,
    innerY + innerH
  );
  rBot.addColorStop(0, "rgba(0,0,0,0)");
  rBot.addColorStop(1, `rgba(0,0,0,${shadowAlphaBottom})`);
  ctx.fillStyle = rBot;
  ctx.fillRect(innerX, innerY + innerH - rabbetDepth * 0.8, innerW, rabbetDepth * 0.8);

  // 3. Protective glass specular reflection
  const glass = settings.lighting.glassReflection;
  if (glass > 0.01) {
    const gx0 = lightX >= 0 ? innerX + innerW : innerX;
    const gx1 = lightX >= 0 ? innerX : innerX + innerW;
    const sheen = ctx.createLinearGradient(gx0, innerY, gx1, innerY + innerH);
    sheen.addColorStop(0, `rgba(255,255,255,${glass * 0.42})`);
    sheen.addColorStop(0.28, `rgba(255,255,255,${glass * 0.16})`);
    sheen.addColorStop(0.55, "rgba(255,255,255,0)");
    sheen.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = sheen;
    ctx.fillRect(innerX, innerY, innerW, innerH);
  }
  ctx.restore();

  // 4. 45-degree mitered matte black wooden molding
  const baseBlack = Math.round(18 + Math.max(0, b - 0.85) * 16);
  const showGrain =
    analysis.cameraDistance === "close-up" || settings.zoomPercent >= 130;

  const drawRail = (
    poly: [Point2D, Point2D, Point2D, Point2D],
    normalDotLight: number,
    isHorizontal: boolean
  ) => {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(poly[i].x, poly[i].y);
    ctx.closePath();
    ctx.clip();

    // Rail luminance responds subtly to directional room light
    const toneLift = Math.round(normalDotLight * 11);
    const v = Math.max(12, Math.min(44, baseBlack + toneLift));
    ctx.fillStyle = `rgb(${v}, ${v}, ${Math.max(11, v - 1)})`;
    ctx.fillRect(0, 0, renderW, renderH);

    // Subtle matte satin sheen across the molding profile
    const sheenGrad = isHorizontal
      ? ctx.createLinearGradient(
          0,
          Math.min(poly[0].y, poly[3].y),
          0,
          Math.max(poly[1].y, poly[2].y)
        )
      : ctx.createLinearGradient(
          Math.min(poly[0].x, poly[3].x),
          0,
          Math.max(poly[1].x, poly[2].x),
          0
        );
    sheenGrad.addColorStop(0, "rgba(255,255,255,0.06)");
    sheenGrad.addColorStop(0.25, "rgba(255,255,255,0.02)");
    sheenGrad.addColorStop(0.75, "rgba(0,0,0,0.08)");
    sheenGrad.addColorStop(1, "rgba(0,0,0,0.18)");
    ctx.fillStyle = sheenGrad;
    ctx.fillRect(0, 0, renderW, renderH);

    // Subtle matte wood grain on close-ups or high zoom
    if (showGrain) {
      ctx.strokeStyle = "rgba(255,255,255,0.035)";
      ctx.lineWidth = Math.max(1, borderPx * 0.045);
      const grainSpacing = Math.max(3, Math.round(borderPx * 0.14));
      if (isHorizontal) {
        const yMin = Math.min(poly[0].y, poly[3].y);
        const yMax = Math.max(poly[1].y, poly[2].y);
        for (let y = yMin; y <= yMax; y += grainSpacing) {
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(renderW, y);
          ctx.stroke();
        }
      } else {
        const xMin = Math.min(poly[0].x, poly[3].x);
        const xMax = Math.max(poly[1].x, poly[2].x);
        for (let x = xMin; x <= xMax; x += grainSpacing) {
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, renderH);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  };

  // Top rail
  drawRail(
    [
      { x: 0, y: 0 },
      { x: renderW, y: 0 },
      { x: innerX + innerW, y: innerY },
      { x: innerX, y: innerY },
    ],
    -lightY,
    true
  );
  // Bottom rail
  drawRail(
    [
      { x: innerX, y: innerY + innerH },
      { x: innerX + innerW, y: innerY + innerH },
      { x: renderW, y: renderH },
      { x: 0, y: renderH },
    ],
    lightY,
    true
  );
  // Left rail
  drawRail(
    [
      { x: 0, y: 0 },
      { x: innerX, y: innerY },
      { x: innerX, y: innerY + innerH },
      { x: 0, y: renderH },
    ],
    -lightX,
    false
  );
  // Right rail
  drawRail(
    [
      { x: innerX + innerW, y: innerY },
      { x: renderW, y: 0 },
      { x: renderW, y: renderH },
      { x: innerX + innerW, y: innerY + innerH },
    ],
    lightX,
    false
  );

  // Subtle 45-degree miter corner hairlines + crisp inner/outer bevel highlight
  ctx.strokeStyle = "rgba(0,0,0,0.45)";
  ctx.lineWidth = Math.max(1, borderPx * 0.025);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(innerX, innerY);
  ctx.moveTo(renderW, 0);
  ctx.lineTo(innerX + innerW, innerY);
  ctx.moveTo(renderW, renderH);
  ctx.lineTo(innerX + innerW, innerY + innerH);
  ctx.moveTo(0, renderH);
  ctx.lineTo(innerX, innerY + innerH);
  ctx.stroke();

  // Inner rabbet lip hairline
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.lineWidth = Math.max(1, borderPx * 0.03);
  ctx.strokeRect(innerX, innerY, innerW, innerH);

  return canvas;
}

/**
 * Solves 3x3 homography mapping destination (x,y) -> source (u,v)
 * given 4 destination corners and source width/height.
 */
function computeInverseHomography(
  dst: [Point2D, Point2D, Point2D, Point2D],
  srcW: number,
  srcH: number
): Float64Array {
  const src: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0, y: 0 },
    { x: srcW, y: 0 },
    { x: srcW, y: srcH },
    { x: 0, y: srcH },
  ];

  // Solve 8x8 linear system for h0..h7 (h8 = 1) mapping dst -> src
  const M: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const x = dst[i].x;
    const y = dst[i].y;
    const u = src[i].x;
    const v = src[i].y;
    M.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    M.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }

  for (let col = 0; col < 8; col++) {
    let pivot = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < 8; r++) {
      if (Math.abs(M[r][col]) > maxVal) {
        maxVal = Math.abs(M[r][col]);
        pivot = r;
      }
    }
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    if (Math.abs(diag) < 1e-12) continue;
    for (let r = col + 1; r < 8; r++) {
      const factor = M[r][col] / diag;
      for (let k = col; k < 9; k++) {
        M[r][k] -= factor * M[col][k];
      }
    }
  }

  const h = new Float64Array(9);
  h[8] = 1;
  for (let i = 7; i >= 0; i--) {
    let sum = M[i][8];
    for (let k = i + 1; k < 8; k++) {
      sum -= M[i][k] * h[k];
    }
    h[i] = sum / M[i][i];
  }
  return h;
}

function drawPolygonPath(
  ctx: CanvasRenderingContext2D,
  pts: Point2D[],
  offsetX = 0,
  offsetY = 0
): void {
  ctx.beginPath();
  ctx.moveTo(pts[0].x + offsetX, pts[0].y + offsetY);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i].x + offsetX, pts[i].y + offsetY);
  }
  ctx.closePath();
}

function signedArea(pts: Point2D[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    area += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
  }
  return area * 0.5;
}

/**
 * Composites shadows, 3D side return edge, and the supersampled framed artwork
 * onto the destination canvas.
 * Uses direct drawImage fast-path for straight-on walls and 2x2 supersampled
 * inverse-homography warp for angled perspective walls.
 */
export function compositeFrameOntoRoom(
  dstCtx: CanvasRenderingContext2D,
  baseRoomCanvas: HTMLCanvasElement,
  artImg: HTMLImageElement,
  analysis: RoomAnalysis,
  settings: FrameSettings
): FramePlacementResult {
  const W = baseRoomCanvas.width;
  const H = baseRoomCanvas.height;

  dstCtx.imageSmoothingEnabled = true;
  dstCtx.imageSmoothingQuality = "high";
  dstCtx.clearRect(0, 0, W, H);
  dstCtx.drawImage(baseRoomCanvas, 0, 0);

  const placement = computeFramePlacement(W, H, analysis, settings);
  const { frontCorners, backCorners, center, frameWidthPx, frameHeightPx } =
    placement;

  // 1. Multi-pass multiply drop + contact shadows (real wall texture shows through)
  const lightRad = (settings.lighting.lightSourceAngleDeg * Math.PI) / 180;
  const shadowDirX = -Math.sin(lightRad);
  const shadowDirY = Math.cos(lightRad);

  const pxPerInch = W / analysis.wallWidthInches;
  const depthScale = Math.max(6, pxPerInch * 1.4);
  const soft = settings.lighting.shadowSoftness;
  const intensity = settings.lighting.shadowIntensity;

  // Compute shadow projection polygon slightly shifted away from light
  const drawMultiplyShadow = (
    dx: number,
    dy: number,
    blur: number,
    alpha: number
  ) => {
    dstCtx.save();
    dstCtx.globalCompositeOperation = "multiply";
    dstCtx.filter = `blur(${Math.max(1, blur).toFixed(1)}px)`;
    dstCtx.fillStyle = `rgba(18, 17, 15, ${Math.max(0, Math.min(0.85, alpha)).toFixed(3)})`;
    drawPolygonPath(dstCtx, backCorners, dx, dy);
    dstCtx.fill();
    dstCtx.restore();
  };

  // Pass 1: Wide soft ambient drop shadow
  drawMultiplyShadow(
    shadowDirX * depthScale * (0.55 + 0.45 * (1 - soft)),
    shadowDirY * depthScale * (0.55 + 0.45 * (1 - soft)) + depthScale * 0.25,
    depthScale * (0.55 + 1.35 * soft),
    intensity * 0.36
  );

  // Pass 2: Medium directional cast shadow
  drawMultiplyShadow(
    shadowDirX * depthScale * 0.32,
    shadowDirY * depthScale * 0.32 + depthScale * 0.14,
    depthScale * (0.22 + 0.48 * soft),
    intensity * 0.44
  );

  // Pass 3: Tight wall contact shadow (ambient occlusion grounding)
  drawMultiplyShadow(
    shadowDirX * depthScale * 0.08,
    shadowDirY * depthScale * 0.08 + Math.max(1.5, depthScale * 0.06),
    Math.max(2, depthScale * 0.12),
    intensity * 0.52
  );

  // 2. 3D perspective side return edges (visible when wall is angled)
  const isAngled =
    Math.abs(settings.perspectiveYaw) >= 1.2 ||
    Math.abs(settings.perspectivePitch) >= 1.2;

  if (isAngled) {
    // 4 side faces connecting frontCorners to backCorners:
    // Top (0,1), Right (1,2), Bottom (2,3), Left (3,0)
    const sideFaces: {
      quad: Point2D[];
      shade: string;
    }[] = [
      {
        quad: [backCorners[0], backCorners[1], frontCorners[1], frontCorners[0]],
        shade: settings.frameThicknessInches === 0 ? "#D8D4CC" : "#222220",
      },
      {
        quad: [backCorners[1], backCorners[2], frontCorners[2], frontCorners[1]],
        shade: settings.frameThicknessInches === 0 ? "#BDB8AF" : "#181817",
      },
      {
        quad: [backCorners[2], backCorners[3], frontCorners[3], frontCorners[2]],
        shade: settings.frameThicknessInches === 0 ? "#9C968D" : "#111110",
      },
      {
        quad: [backCorners[3], backCorners[0], frontCorners[0], frontCorners[3]],
        shade: settings.frameThicknessInches === 0 ? "#C6C1B8" : "#1C1C1B",
      },
    ];

    for (const face of sideFaces) {
      // Back-face culling via screen-space winding
      if (signedArea(face.quad) > 0.5) {
        dstCtx.save();
        drawPolygonPath(dstCtx, face.quad);
        dstCtx.fillStyle = face.shade;
        dstCtx.fill();
        dstCtx.restore();
      }
    }
  }

  // 3. Build 2x supersampled offscreen frame+art assembly
  const frameCanvas = buildSupersampledFrameCanvas(
    artImg,
    analysis,
    settings,
    frameWidthPx
  );

  // 4. Composite onto room canvas
  if (!isAngled) {
    // Direct drawImage fast path for straight-on walls (zero mesh blur)
    const rollRad = (settings.rotationDeg * Math.PI) / 180;
    dstCtx.save();
    dstCtx.imageSmoothingEnabled = true;
    dstCtx.imageSmoothingQuality = "high";
    dstCtx.translate(center.x, center.y);
    if (Math.abs(rollRad) > 0.0005) {
      dstCtx.rotate(rollRad);
    }
    dstCtx.drawImage(
      frameCanvas,
      -frameWidthPx * 0.5,
      -frameHeightPx * 0.5,
      frameWidthPx,
      frameHeightPx
    );
    dstCtx.restore();
  } else {
    // Pixel-accurate 2x2 supersampled inverse-homography warp
    const minX = Math.max(
      0,
      Math.floor(Math.min(...frontCorners.map((p) => p.x))) - 1
    );
    const minY = Math.max(
      0,
      Math.floor(Math.min(...frontCorners.map((p) => p.y))) - 1
    );
    const maxX = Math.min(
      W - 1,
      Math.ceil(Math.max(...frontCorners.map((p) => p.x))) + 1
    );
    const maxY = Math.min(
      H - 1,
      Math.ceil(Math.max(...frontCorners.map((p) => p.y))) + 1
    );

    const boxW = maxX - minX + 1;
    const boxH = maxY - minY + 1;
    if (boxW > 2 && boxH > 2) {
      const fCtx = frameCanvas.getContext("2d", { willReadFrequently: true });
      if (fCtx) {
        const srcW = frameCanvas.width;
        const srcH = frameCanvas.height;
        const srcImg = fCtx.getImageData(0, 0, srcW, srcH).data;
        const dstImgData = dstCtx.getImageData(minX, minY, boxW, boxH);
        const dstData = dstImgData.data;

        const Hmat = computeInverseHomography(frontCorners, srcW, srcH);
        const h0 = Hmat[0],
          h1 = Hmat[1],
          h2 = Hmat[2];
        const h3 = Hmat[3],
          h4 = Hmat[4],
          h5 = Hmat[5];
        const h6 = Hmat[6],
          h7 = Hmat[7];

        const subOffsets = [
          [0.25, 0.25],
          [0.75, 0.25],
          [0.25, 0.75],
          [0.75, 0.75],
        ];

        for (let py = minY; py <= maxY; py++) {
          const rowIdx = (py - minY) * boxW;
          for (let px = minX; px <= maxX; px++) {
            let accR = 0;
            let accG = 0;
            let accB = 0;
            let hits = 0;

            for (let s = 0; s < 4; s++) {
              const sx = px + subOffsets[s][0];
              const sy = py + subOffsets[s][1];
              const denom = h6 * sx + h7 * sy + 1;
              if (Math.abs(denom) < 1e-7) continue;
              const u = (h0 * sx + h1 * sy + h2) / denom;
              const v = (h3 * sx + h4 * sy + h5) / denom;

              if (u >= 0 && u <= srcW - 1 && v >= 0 && v <= srcH - 1) {
                const u0 = u | 0;
                const v0 = v | 0;
                const u1 = u0 + 1 < srcW ? u0 + 1 : u0;
                const v1 = v0 + 1 < srcH ? v0 + 1 : v0;
                const fu = u - u0;
                const fv = v - v0;
                const w00 = (1 - fu) * (1 - fv);
                const w10 = fu * (1 - fv);
                const w01 = (1 - fu) * fv;
                const w11 = fu * fv;

                const i00 = (v0 * srcW + u0) * 4;
                const i10 = (v0 * srcW + u1) * 4;
                const i01 = (v1 * srcW + u0) * 4;
                const i11 = (v1 * srcW + u1) * 4;

                accR +=
                  srcImg[i00] * w00 +
                  srcImg[i10] * w10 +
                  srcImg[i01] * w01 +
                  srcImg[i11] * w11;
                accG +=
                  srcImg[i00 + 1] * w00 +
                  srcImg[i10 + 1] * w10 +
                  srcImg[i01 + 1] * w01 +
                  srcImg[i11 + 1] * w11;
                accB +=
                  srcImg[i00 + 2] * w00 +
                  srcImg[i10 + 2] * w10 +
                  srcImg[i01 + 2] * w01 +
                  srcImg[i11 + 2] * w11;
                hits++;
              }
            }

            if (hits > 0) {
              const dIdx = (rowIdx + (px - minX)) * 4;
              const alpha = hits * 0.25;
              const invAlpha = 1 - alpha;
              const r = accR / hits;
              const g = accG / hits;
              const b = accB / hits;
              dstData[dIdx] = Math.round(r * alpha + dstData[dIdx] * invAlpha);
              dstData[dIdx + 1] = Math.round(
                g * alpha + dstData[dIdx + 1] * invAlpha
              );
              dstData[dIdx + 2] = Math.round(
                b * alpha + dstData[dIdx + 2] * invAlpha
              );
            }
          }
        }
        dstCtx.putImageData(dstImgData, minX, minY);
      }
    }
  }

  return placement;
}

/**
 * Point-in-quad check for direct canvas dragging of the placed frame.
 */
export function isPointInQuad(
  px: number,
  py: number,
  quad: [Point2D, Point2D, Point2D, Point2D]
): boolean {
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const xi = quad[i].x,
      yi = quad[i].y;
    const xj = quad[j].x,
      yj = quad[j].y;
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
