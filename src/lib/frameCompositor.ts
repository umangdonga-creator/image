import {
  LANDSCAPE_PRESETS,
  PORTRAIT_PRESETS,
  type FrameSettings,
  type RoomAnalysis,
  type WallPaintAdjustment,
} from "../types/studio";
import { removeExistingWallFrame } from "./wallInpaint";
import { recolorWallSurface } from "./wallRecolor";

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
  maxPreviewLongEdge?: number,
  wallPaint?: WallPaintAdjustment | null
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

  if (wallPaint) {
    recolorWallSurface(ctx, width, height, analysis, wallPaint);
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

let cachedMatGrainTile: HTMLCanvasElement | null = null;

function getMatGrainTile(): HTMLCanvasElement {
  if (cachedMatGrainTile) return cachedMatGrainTile;
  const size = 160;
  const tile = document.createElement("canvas");
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext("2d");
  if (!tctx) return tile;

  const img = tctx.createImageData(size, size);
  const d = img.data;

  // Deterministic tileable fine cotton-rag micro-grain + subtle orthogonal paper weave
  let seed = 133791;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let y = 0; y < size; y++) {
    const hFiber = Math.sin((y / size) * Math.PI * 32) * 0.35;
    for (let x = 0; x < size; x++) {
      const vFiber = Math.sin((x / size) * Math.PI * 32) * 0.35;
      const n = (nextRand() - 0.5) * 2.0 + hFiber * 0.4 + vFiber * 0.4;
      const idx = (y * size + x) * 4;
      if (n >= 0) {
        d[idx] = 255;
        d[idx + 1] = 253;
        d[idx + 2] = 248;
        d[idx + 3] = Math.min(34, Math.round(n * 18));
      } else {
        d[idx] = 18;
        d[idx + 1] = 18;
        d[idx + 2] = 16;
        d[idx + 3] = Math.min(38, Math.round(-n * 20));
      }
    }
  }
  tctx.putImageData(img, 0, 0);
  cachedMatGrainTile = tile;
  return tile;
}

/**
 * Renders the 2x supersampled (up to 3600px) offscreen artwork + mat + frame assembly.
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

  const frameInnerX = borderPx;
  const frameInnerY = borderPx;
  const frameInnerW = renderW - borderPx * 2;
  const frameInnerH = renderH - borderPx * 2;

  const minArtSpan = Math.max(
    48,
    Math.round(Math.min(frameInnerW, frameInnerH) * 0.24)
  );
  const maxMatPx = Math.max(
    0,
    Math.floor((Math.min(frameInnerW, frameInnerH) - minArtSpan) * 0.5)
  );
  const rawMatPx =
    borderPx > 0 && settings.matWidthInches > 0.01
      ? Math.max(6, Math.round(renderW * (settings.matWidthInches / preset.widthInches)))
      : 0;
  const matPx = Math.min(rawMatPx, maxMatPx);

  const artX = frameInnerX + matPx;
  const artY = frameInnerY + matPx;
  const artW = frameInnerW - matPx * 2;
  const artH = frameInnerH - matPx * 2;

  // 1. Center-crop artwork cleanly into artwork opening (never stretch/distort)
  const srcW = artImg.naturalWidth;
  const srcH = artImg.naturalHeight;
  const srcAspect = srcW / srcH;
  const dstAspect = artW / artH;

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
  ctx.rect(artX, artY, artW, artH);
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
    artX,
    artY,
    artW,
    artH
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
    ctx.fillRect(artX, artY, artW, artH);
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

  // Helper: 3D recessed inset shadow using blurred even-odd cutout inside clipped aperture
  const drawInsetRecessShadow = (
    rx: number,
    ry: number,
    rw: number,
    rh: number,
    reachPx: number,
    blurPx: number,
    shiftX: number,
    shiftY: number,
    dirRad: number,
    alphaIntensity: number
  ) => {
    if (alphaIntensity <= 0.005 || rw < 4 || rh < 4) return;
    const sx = -Math.sin(dirRad) * reachPx + shiftX;
    const sy = Math.cos(dirRad) * reachPx + shiftY;
    const safeBlur = Math.max(1.2, blurPx);
    const pad = Math.ceil(safeBlur * 3 + Math.abs(sx) + Math.abs(sy) + 40);

    const drawPass = (
      holeX: number,
      holeY: number,
      holeW: number,
      holeH: number,
      passBlur: number,
      passAlpha: number
    ) => {
      if (passAlpha <= 0.004 || holeW < 2 || holeH < 2) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(rx, ry, rw, rh);
      ctx.clip();

      ctx.globalCompositeOperation = "multiply";
      ctx.filter = `blur(${Math.max(1, passBlur).toFixed(1)}px)`;
      ctx.fillStyle = `rgba(10, 9, 8, ${Math.max(0, Math.min(0.92, passAlpha)).toFixed(3)})`;
      ctx.beginPath();
      ctx.rect(rx - pad, ry - pad, rw + pad * 2, rh + pad * 2);
      ctx.rect(holeX, holeY, holeW, holeH);
      ctx.fill("evenodd");
      ctx.restore();
    };

    // Pass 1: Directional & user-positioned cast shadow inside recess
    drawPass(
      rx + sx,
      ry + sy,
      rw,
      rh,
      safeBlur,
      alphaIntensity * 0.68
    );

    // Pass 2: Tight recessed lip ambient occlusion grounding edges
    const shrink = Math.min(
      Math.min(rw, rh) * 0.22,
      Math.max(1.2, safeBlur * 0.22)
    );
    drawPass(
      rx + sx * 0.32 + shrink,
      ry + sy * 0.32 + shrink,
      rw - shrink * 2,
      rh - shrink * 2,
      Math.max(1.5, safeBlur * 0.38),
      alphaIntensity * 0.44
    );
  };

  const recessIntensity = Math.max(
    0.16,
    Math.min(0.65, settings.lighting.shadowIntensity * 0.85)
  );
  const recessSoftness = settings.lighting.shadowSoftness;

  // 2A. Subtle natural recessed shadow onto artwork aligned with room light
  if (matPx > 0) {
    const matReach = Math.max(2, Math.min(matPx * 0.11, renderW * 0.009));
    const matBlur = Math.max(1.2, matReach * (0.4 + recessSoftness * 1.1));
    drawInsetRecessShadow(
      artX,
      artY,
      artW,
      artH,
      matReach,
      matBlur,
      0,
      0,
      lightRad,
      recessIntensity * 0.72
    );
  } else {
    const rabbetReach = Math.max(3, borderPx * 0.22);
    const rabbetBlur = Math.max(1.5, borderPx * (0.1 + recessSoftness * 0.45));
    drawInsetRecessShadow(
      artX,
      artY,
      artW,
      artH,
      rabbetReach,
      rabbetBlur,
      0,
      0,
      lightRad,
      recessIntensity * 0.8
    );
  }
  ctx.restore();

  const showGrain =
    analysis.cameraDistance === "close-up" || settings.zoomPercent >= 120;

  // 2B. Archival Matboard (White cotton rag or Black conservation charcoal) + 45° Bevel + Rabbet Shadow
  if (matPx > 0) {
    const isBlackMat = settings.matColor === "black";

    // Mat face clipped strictly to outer frame opening minus recessed artwork opening
    ctx.save();
    ctx.beginPath();
    ctx.rect(frameInnerX, frameInnerY, frameInnerW, frameInnerH);
    ctx.rect(artX, artY, artW, artH);
    ctx.clip("evenodd");

    if (isBlackMat) {
      const lumLift = Math.round((b - 1.0) * 14);
      const mr = Math.max(16, Math.min(48, 29 + lumLift + Math.round(warmth * 3)));
      const mg = Math.max(16, Math.min(47, 29 + lumLift + Math.round(warmth * 1)));
      const mb = Math.max(15, Math.min(46, 28 + lumLift - Math.round(warmth * 2)));
      ctx.fillStyle = `rgb(${mr}, ${mg}, ${mb})`;
    } else {
      const lumLift = Math.round((b - 1.0) * 26);
      const mr = Math.max(198, Math.min(249, 243 + lumLift + Math.round(warmth * 7)));
      const mg = Math.max(196, Math.min(248, 240 + lumLift + Math.round(warmth * 2)));
      const mb = Math.max(190, Math.min(246, 234 + lumLift - Math.round(warmth * 8)));
      ctx.fillStyle = `rgb(${mr}, ${mg}, ${mb})`;
    }
    ctx.fillRect(frameInnerX, frameInnerY, frameInnerW, frameInnerH);

    // Subtle directional lighting falloff across the flat matboard plane
    const matCx = frameInnerX + frameInnerW * 0.5;
    const matCy = frameInnerY + frameInnerH * 0.5;
    const matGrad = ctx.createLinearGradient(
      matCx + lightX * frameInnerW * 0.5,
      matCy + lightY * frameInnerH * 0.5,
      matCx - lightX * frameInnerW * 0.5,
      matCy - lightY * frameInnerH * 0.5
    );
    if (isBlackMat) {
      matGrad.addColorStop(0, "rgba(255,255,255,0.048)");
      matGrad.addColorStop(0.5, "rgba(0,0,0,0)");
      matGrad.addColorStop(1, "rgba(0,0,0,0.12)");
    } else {
      matGrad.addColorStop(0, "rgba(255,255,255,0.045)");
      matGrad.addColorStop(0.5, "rgba(0,0,0,0)");
      matGrad.addColorStop(1, "rgba(18,16,14,0.055)");
    }
    ctx.fillStyle = matGrad;
    ctx.fillRect(frameInnerX, frameInnerY, frameInnerW, frameInnerH);

    // Fine cotton-rag archival paper fiber texture
    const pattern = ctx.createPattern(getMatGrainTile(), "repeat");
    if (pattern) {
      ctx.save();
      ctx.globalAlpha = isBlackMat
        ? showGrain
          ? 0.58
          : 0.42
        : showGrain
          ? 0.65
          : 0.45;
      ctx.fillStyle = pattern;
      ctx.fillRect(frameInnerX, frameInnerY, frameInnerW, frameInnerH);
      ctx.restore();
    }

    // Subtle outer molding rabbet cast shadow onto the matboard surface aligned with room light
    const matRabbetReach = Math.max(3, borderPx * 0.24);
    const matRabbetBlur = Math.max(1.5, borderPx * (0.1 + recessSoftness * 0.45));
    drawInsetRecessShadow(
      frameInnerX,
      frameInnerY,
      frameInnerW,
      frameInnerH,
      matRabbetReach,
      matRabbetBlur,
      0,
      0,
      lightRad,
      isBlackMat ? Math.min(0.85, recessIntensity * 0.95) : recessIntensity * 0.75
    );

    // 45-degree beveled window cut around the artwork opening
    const bevelW = Math.min(
      Math.max(1.5, matPx * 0.45),
      Math.max(
        2.5,
        Math.min(Math.round(matPx * 0.11), Math.round(renderW * 0.009))
      )
    );
    const bx0 = artX - bevelW;
    const by0 = artY - bevelW;
    const bx1 = artX + artW + bevelW;
    const by1 = artY + artH + bevelW;

    const drawBevelSide = (
      quad: [Point2D, Point2D, Point2D, Point2D],
      normalDotLight: number,
      gx0: number,
      gy0: number,
      gx1: number,
      gy1: number
    ) => {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(quad[0].x, quad[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(quad[i].x, quad[i].y);
      ctx.closePath();
      ctx.clip();

      const grad = ctx.createLinearGradient(gx0, gy0, gx1, gy1);
      if (isBlackMat) {
        // Black-core conservation bevel catches satin light on facets facing the window/lamp
        const lit = Math.round(44 + normalDotLight * 20 + (b - 1.0) * 12);
        const outerV = Math.max(16, Math.min(76, lit + 6));
        const innerV = Math.max(10, Math.min(62, lit - 10));
        grad.addColorStop(0, `rgb(${outerV}, ${outerV}, ${Math.max(10, outerV - 1)})`);
        grad.addColorStop(1, `rgb(${innerV}, ${innerV}, ${Math.max(9, innerV - 1)})`);
      } else {
        // White cotton rag bevel core: bright ivory on upward/lit faces, warm grey on shadowed faces
        const baseCore = Math.round(234 + normalDotLight * 22 + (b - 1.0) * 14);
        const outerV = Math.max(188, Math.min(253, baseCore + 6));
        const innerV = Math.max(170, Math.min(246, baseCore - 10));
        grad.addColorStop(
          0,
          `rgb(${outerV}, ${Math.max(165, outerV - 2)}, ${Math.max(158, outerV - 7)})`
        );
        grad.addColorStop(
          1,
          `rgb(${innerV}, ${Math.max(152, innerV - 3)}, ${Math.max(145, innerV - 9)})`
        );
      }
      ctx.fillStyle = grad;
      ctx.fillRect(bx0 - 2, by0 - 2, bx1 - bx0 + 4, by1 - by0 + 4);
      ctx.restore();
    };

    const innerLightX = lightX;
    const innerLightY = lightY;

    // Top bevel slopes down (+y normal -> dot = +innerLightY)
    drawBevelSide(
      [
        { x: bx0, y: by0 },
        { x: bx1, y: by0 },
        { x: artX + artW, y: artY },
        { x: artX, y: artY },
      ],
      innerLightY,
      0,
      by0,
      0,
      artY
    );
    // Bottom bevel slopes up (-y normal -> dot = -innerLightY)
    drawBevelSide(
      [
        { x: artX, y: artY + artH },
        { x: artX + artW, y: artY + artH },
        { x: bx1, y: by1 },
        { x: bx0, y: by1 },
      ],
      -innerLightY,
      0,
      by1,
      0,
      artY + artH
    );
    // Left bevel slopes right (+x normal -> dot = +innerLightX)
    drawBevelSide(
      [
        { x: bx0, y: by0 },
        { x: artX, y: artY },
        { x: artX, y: artY + artH },
        { x: bx0, y: by1 },
      ],
      innerLightX,
      bx0,
      0,
      artX,
      0
    );
    // Right bevel slopes left (-x normal -> dot = -innerLightX)
    drawBevelSide(
      [
        { x: artX + artW, y: artY },
        { x: bx1, y: by0 },
        { x: bx1, y: by1 },
        { x: artX + artW, y: artY + artH },
      ],
      -innerLightX,
      bx1,
      0,
      artX + artW,
      0
    );

    // Subtle crisp bevel fold seam & corner miters
    ctx.strokeStyle = isBlackMat ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.09)";
    ctx.lineWidth = Math.max(1, bevelW * 0.14);
    ctx.strokeRect(bx0, by0, bx1 - bx0, by1 - by0);

    ctx.strokeStyle = isBlackMat ? "rgba(0,0,0,0.45)" : "rgba(0,0,0,0.14)";
    ctx.lineWidth = Math.max(1, bevelW * 0.16);
    ctx.beginPath();
    ctx.moveTo(bx0, by0);
    ctx.lineTo(artX, artY);
    ctx.moveTo(bx1, by0);
    ctx.lineTo(artX + artW, artY);
    ctx.moveTo(bx1, by1);
    ctx.lineTo(artX + artW, artY + artH);
    ctx.moveTo(bx0, by1);
    ctx.lineTo(artX, artY + artH);
    ctx.stroke();

    ctx.restore();

    // Inner aperture edge hairline separating cut mat paper from recessed artwork shadow
    ctx.strokeStyle = isBlackMat ? "rgba(0,0,0,0.38)" : "rgba(18,16,14,0.12)";
    ctx.lineWidth = Math.max(1, bevelW * 0.14);
    ctx.strokeRect(artX, artY, artW, artH);
  }

  // 3. Protective glass specular reflection across entire glazed opening (mat + artwork)
  const glass = settings.lighting.glassReflection;
  if (glass > 0.01) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(frameInnerX, frameInnerY, frameInnerW, frameInnerH);
    ctx.clip();
    const gx0 = lightX >= 0 ? frameInnerX + frameInnerW : frameInnerX;
    const gx1 = lightX >= 0 ? frameInnerX : frameInnerX + frameInnerW;
    const sheen = ctx.createLinearGradient(
      gx0,
      frameInnerY,
      gx1,
      frameInnerY + frameInnerH
    );
    sheen.addColorStop(0, `rgba(255,255,255,${glass * 0.42})`);
    sheen.addColorStop(0.28, `rgba(255,255,255,${glass * 0.16})`);
    sheen.addColorStop(0.55, "rgba(255,255,255,0)");
    sheen.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = sheen;
    ctx.fillRect(frameInnerX, frameInnerY, frameInnerW, frameInnerH);
    ctx.restore();
  }

  // 4. 45-degree mitered matte wooden/metallic molding (black by default or custom finish)
  const baseBlack = Math.round(18 + Math.max(0, b - 0.85) * 16);
  let customRgb: [number, number, number] | null = null;
  if (settings.frameColorHex) {
    const clean = settings.frameColorHex.replace("#", "").trim();
    if (clean.length === 6) {
      const cr = parseInt(clean.slice(0, 2), 16);
      const cg = parseInt(clean.slice(2, 4), 16);
      const cb = parseInt(clean.slice(4, 6), 16);
      if (!Number.isNaN(cr) && !Number.isNaN(cg) && !Number.isNaN(cb)) {
        customRgb = [cr, cg, cb];
      }
    }
  }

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

    // Clean matte frame color (solid matte black by default, zero glossy/shadow bands)
    if (customRgb) {
      const lift = normalDotLight * 6;
      const lumFactor = Math.max(0.75, Math.min(1.2, b));
      const r = Math.max(8, Math.min(250, Math.round(customRgb[0] * lumFactor + lift)));
      const g = Math.max(8, Math.min(250, Math.round(customRgb[1] * lumFactor + lift)));
      const bl = Math.max(8, Math.min(250, Math.round(customRgb[2] * lumFactor + lift)));
      ctx.fillStyle = `rgb(${r}, ${g}, ${bl})`;
    } else {
      const toneLift = Math.round(normalDotLight * 3);
      const v = Math.max(14, Math.min(34, baseBlack + toneLift));
      ctx.fillStyle = `rgb(${v}, ${v}, ${Math.max(13, v - 1)})`;
    }
    ctx.fillRect(0, 0, renderW, renderH);

    // Subtle matte wood grain on close-ups or high zoom
    if (showGrain) {
      ctx.strokeStyle = "rgba(255,255,255,0.02)";
      ctx.lineWidth = Math.max(1, borderPx * 0.035);
      const grainSpacing = Math.max(4, Math.round(borderPx * 0.16));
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
      { x: frameInnerX + frameInnerW, y: frameInnerY },
      { x: frameInnerX, y: frameInnerY },
    ],
    -lightY,
    true
  );
  // Bottom rail
  drawRail(
    [
      { x: frameInnerX, y: frameInnerY + frameInnerH },
      { x: frameInnerX + frameInnerW, y: frameInnerY + frameInnerH },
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
      { x: frameInnerX, y: frameInnerY },
      { x: frameInnerX, y: frameInnerY + frameInnerH },
      { x: 0, y: renderH },
    ],
    -lightX,
    false
  );
  // Right rail
  drawRail(
    [
      { x: frameInnerX + frameInnerW, y: frameInnerY },
      { x: renderW, y: 0 },
      { x: renderW, y: renderH },
      { x: frameInnerX + frameInnerW, y: frameInnerY + frameInnerH },
    ],
    lightX,
    false
  );

  // Clean subtle 45-degree miter corner seams
  ctx.strokeStyle = "rgba(0,0,0,0.32)";
  ctx.lineWidth = Math.max(1, borderPx * 0.02);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(frameInnerX, frameInnerY);
  ctx.moveTo(renderW, 0);
  ctx.lineTo(frameInnerX + frameInnerW, frameInnerY);
  ctx.moveTo(renderW, renderH);
  ctx.lineTo(frameInnerX + frameInnerW, frameInnerY + frameInnerH);
  ctx.moveTo(0, renderH);
  ctx.lineTo(frameInnerX, frameInnerY + frameInnerH);
  ctx.stroke();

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

  // 1. Directional swept convex-hull wall shadow (tight on lit edges, soft tapered umbra on shadow edges)
  const lightRad = (settings.lighting.lightSourceAngleDeg * Math.PI) / 180;
  const shadowDirX = -Math.sin(lightRad);
  const shadowDirY = Math.cos(lightRad);

  const pxPerInch = W / analysis.wallWidthInches;
  // Scale physical frame stand-off depth (~1.15"–1.95" depending on molding thickness)
  const frameDepthInches =
    settings.frameThicknessInches === 0
      ? 1.3
      : Math.max(1.0, Math.min(2.0, 0.95 + settings.frameThicknessInches * 0.42));
  const depthScale = Math.max(6, pxPerInch * frameDepthInches);
  const soft = settings.lighting.shadowSoftness;
  const intensity = settings.lighting.shadowIntensity;

  // Harmonize shadow tint with room color temperature so it blends naturally into the wall
  const warmth = settings.lighting.warmth;
  const shR = warmth >= 0 ? Math.round(28 + warmth * 12) : Math.round(22 + warmth * 6);
  const shG = Math.round(24 + warmth * 3);
  const shB = warmth >= 0 ? Math.round(19 - warmth * 3) : Math.round(26 - warmth * 9);
  const shadowRgb = `${Math.max(10, shR)}, ${Math.max(10, shG)}, ${Math.max(10, shB)}`;

  const convexHull = (pts: Point2D[]): Point2D[] => {
    const sorted = [...pts].sort((a, b) =>
      a.x === b.x ? a.y - b.y : a.x - b.x
    );
    const cross = (o: Point2D, a: Point2D, b: Point2D) =>
      (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower: Point2D[] = [];
    for (const p of sorted) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
        lower.pop();
      }
      lower.push(p);
    }
    const upper: Point2D[] = [];
    for (let i = sorted.length - 1; i >= 0; i--) {
      const p = sorted[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
        upper.pop();
      }
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  };

  const makeSweptShadowPoly = (
    dx: number,
    dy: number,
    insetPx: number,
    bottomDropBiasPx: number
  ): Point2D[] => {
    const insetBack = backCorners.map((pt) => {
      const vx = center.x - pt.x;
      const vy = center.y - pt.y;
      const len = Math.hypot(vx, vy) || 1;
      return {
        x: pt.x + (vx / len) * insetPx,
        y: pt.y + (vy / len) * insetPx,
      };
    });
    const shifted = insetBack.map((pt, i) => ({
      x: pt.x + dx,
      // Bottom corners drop slightly more due to natural picture-wire hang tilt
      y: pt.y + dy + (i >= 2 ? bottomDropBiasPx : 0),
    }));
    return convexHull([...insetBack, ...shifted]);
  };

  const drawMultiplyShadow = (
    poly: Point2D[],
    blur: number,
    alpha: number
  ) => {
    if (alpha <= 0.005) return;
    dstCtx.save();
    dstCtx.globalCompositeOperation = "multiply";
    dstCtx.filter = `blur(${Math.max(1, blur).toFixed(1)}px)`;
    dstCtx.fillStyle = `rgba(${shadowRgb}, ${Math.max(0, Math.min(0.88, alpha)).toFixed(3)})`;
    drawPolygonPath(dstCtx, poly);
    dstCtx.fill();
    dstCtx.restore();
  };

  // Sample local wall luminance around frame center so shadows adapt naturally to bright vs dark walls
  let localWallLum = 185;
  try {
    const sx = Math.max(0, Math.min(W - 1, Math.round(center.x)));
    const sy = Math.max(0, Math.min(H - 1, Math.round(center.y)));
    const px = dstCtx.getImageData(sx, sy, 1, 1).data;
    localWallLum = 0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2];
  } catch {
    localWallLum = 185;
  }

  // Boost contact & recess grounding on darker walls so frame always reads 3D-mounted
  const wallAdaptiveBoost =
    localWallLum < 105 ? 1.25 : localWallLum > 210 ? 0.92 : 1.04;

  // Directional travel scaled by light sharpness
  const castDist = depthScale * (0.58 + 0.48 * (1 - soft));

  // Pass 1: Soft wide ambient bounce penumbra (tucked behind lit edges via inset so zero top/left halo)
  const blur1 = Math.max(4, depthScale * (0.52 + 0.72 * soft));
  drawMultiplyShadow(
    makeSweptShadowPoly(
      shadowDirX * castDist * 1.12,
      shadowDirY * castDist * 1.12 + depthScale * 0.28,
      Math.min(frameWidthPx * 0.09, blur1 * 0.62),
      depthScale * 0.24
    ),
    blur1,
    intensity * 0.34 * wallAdaptiveBoost
  );

  // Pass 2: Primary crisp-feathered directional wall umbra (tapered at corners)
  const blur2 = Math.max(2.5, depthScale * (0.22 + 0.28 * soft));
  drawMultiplyShadow(
    makeSweptShadowPoly(
      shadowDirX * castDist * 0.72,
      shadowDirY * castDist * 0.72 + depthScale * 0.22,
      Math.min(frameWidthPx * 0.08, blur2 * 0.55),
      depthScale * 0.16
    ),
    blur2,
    intensity * 0.52 * wallAdaptiveBoost
  );

  // Pass 3: Tight recessed molding shadow & contact ambient occlusion crease grounding frame to wall
  const blur3 = Math.max(1.5, depthScale * 0.11);
  drawMultiplyShadow(
    makeSweptShadowPoly(
      shadowDirX * depthScale * 0.18,
      shadowDirY * depthScale * 0.18 + Math.max(1.5, depthScale * 0.12),
      Math.min(frameWidthPx * 0.05, blur3 * 0.4),
      depthScale * 0.06
    ),
    blur3,
    Math.min(0.84, intensity * 0.74 * wallAdaptiveBoost)
  );

  // 2. 3D perspective side return edges (visible when wall is angled)
  const isAngled =
    Math.abs(settings.perspectiveYaw) >= 1.2 ||
    Math.abs(settings.perspectivePitch) >= 1.2;

  if (isAngled) {
    // 4 side faces connecting frontCorners to backCorners:
    // Top (0,1), Right (1,2), Bottom (2,3), Left (3,0)
    const customSideShade = (factor: number): string => {
      if (!settings.frameColorHex) {
        return factor > 0.9 ? "#222220" : factor > 0.78 ? "#1C1C1B" : factor > 0.68 ? "#181817" : "#111110";
      }
      const clean = settings.frameColorHex.replace("#", "").trim();
      if (clean.length === 6) {
        const r = Math.round(parseInt(clean.slice(0, 2), 16) * factor);
        const g = Math.round(parseInt(clean.slice(2, 4), 16) * factor);
        const bl = Math.round(parseInt(clean.slice(4, 6), 16) * factor);
        if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(bl)) {
          return `rgb(${r}, ${g}, ${bl})`;
        }
      }
      return "#1C1C1B";
    };

    const sideFaces: {
      quad: Point2D[];
      shade: string;
    }[] = [
      {
        quad: [backCorners[0], backCorners[1], frontCorners[1], frontCorners[0]],
        shade: settings.frameThicknessInches === 0 ? "#D8D4CC" : customSideShade(0.95),
      },
      {
        quad: [backCorners[1], backCorners[2], frontCorners[2], frontCorners[1]],
        shade: settings.frameThicknessInches === 0 ? "#BDB8AF" : customSideShade(0.75),
      },
      {
        quad: [backCorners[2], backCorners[3], frontCorners[3], frontCorners[2]],
        shade: settings.frameThicknessInches === 0 ? "#9C968D" : customSideShade(0.6),
      },
      {
        quad: [backCorners[3], backCorners[0], frontCorners[0], frontCorners[3]],
        shade: settings.frameThicknessInches === 0 ? "#C6C1B8" : customSideShade(0.84),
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
  quad: [Point2D, Point2D, Point2D, Point2D],
  padPx = 0
): boolean {
  let targetQuad = quad;
  if (padPx > 0) {
    const cx = 0.25 * (quad[0].x + quad[1].x + quad[2].x + quad[3].x);
    const cy = 0.25 * (quad[0].y + quad[1].y + quad[2].y + quad[3].y);
    targetQuad = quad.map((pt) => {
      const dx = pt.x - cx;
      const dy = pt.y - cy;
      const len = Math.hypot(dx, dy) || 1;
      return {
        x: pt.x + (dx / len) * padPx,
        y: pt.y + (dy / len) * padPx,
      };
    }) as [Point2D, Point2D, Point2D, Point2D];
  }

  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const xi = targetQuad[i].x,
      yi = targetQuad[i].y;
    const xj = targetQuad[j].x,
      yj = targetQuad[j].y;
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
