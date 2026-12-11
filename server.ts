import "dotenv/config";
import crypto from "crypto";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import type { FrameSettings, RoomAnalysis } from "./src/types/studio.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const roomAnalysisCache = new Map<string, RoomAnalysis>();

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets."
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function getErrorStatus(err: unknown): number {
  if (typeof err === "object" && err !== null && "status" in err) {
    return Number((err as { status?: number }).status) || 0;
  }
  return 0;
}

async function withRetry<T>(fn: () => Promise<T>, retries = 1): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
      const status = getErrorStatus(err);
      // Never retry 429 quota errors; only retry transient 500/503 errors
      const retryable = status === 503 || status === 500;
      if (!retryable || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 450 * Math.pow(2, attempt)));
    }
  }
  throw lastError;
}

async function generateWithQuotaFallback(
  ai: GoogleGenAI,
  params: {
    contents: Parameters<GoogleGenAI["models"]["generateContent"]>[0]["contents"];
    config: Parameters<GoogleGenAI["models"]["generateContent"]>[0]["config"];
  }
) {
  try {
    return await withRetry(() =>
      ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: params.contents,
        config: params.config,
      })
    );
  } catch (err: unknown) {
    if (getErrorStatus(err) === 429) {
      // Fallback to gemini-3.5-flash-lite (separate free-tier quota; omit thinkingConfig)
      const fallbackConfig = params.config ? { ...params.config } : {};
      delete (fallbackConfig as { thinkingConfig?: unknown }).thinkingConfig;
      return await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-3.5-flash-lite",
          contents: params.contents,
          config: fallbackConfig,
        })
      );
    }
    throw err;
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function extractGeminiError(err: unknown): { status: number; message: string } {
  if (typeof err === "object" && err !== null) {
    const e = err as { status?: number; message?: string };
    const status = typeof e.status === "number" && e.status >= 400 ? e.status : 500;

    if (status === 429) {
      return {
        status: 429,
        message:
          "Daily API quota reached. Please try again shortly or add a billing-enabled API key in Settings > Secrets.",
      };
    }

    let message = e.message || "Unexpected Gemini API error.";
    if (message.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(message) as {
          error?: { message?: string; status?: string };
        };
        if (parsed.error?.message) {
          message = parsed.error.message.split("\n")[0];
        }
      } catch {
        // keep original string
      }
    }
    return { status, message };
  }
  return { status: 500, message: "Unexpected server error." };
}

const app = express();
app.use(express.json({ limit: "25mb" }));

app.post("/api/analyze-room", async (req, res) => {
  try {
    const { roomImageBase64, mimeType } = req.body as {
      roomImageBase64?: string;
      mimeType?: string;
    };

    if (!roomImageBase64 || typeof roomImageBase64 !== "string") {
      res.status(400).json({ error: "Missing roomImageBase64 payload." });
      return;
    }

    const base64Data = roomImageBase64.includes(",")
      ? roomImageBase64.split(",")[1]
      : roomImageBase64;
    const safeMime =
      typeof mimeType === "string" && mimeType.startsWith("image/")
        ? mimeType
        : "image/jpeg";

    const imageHash = crypto
      .createHash("sha256")
      .update("v2:" + base64Data)
      .digest("hex");
    const cached = roomAnalysisCache.get(imageHash);
    if (cached) {
      res.json(cached);
      return;
    }

    const ai = getAiClient();

    const prompt = `You are an architectural interior vision analyzer for a fine-art wall visualizer.
Inspect this interior room photograph carefully—including all windows, lamps, ceiling lights, shadows cast by furniture/frames/curtains, wall texture, and surrounding objects—and return exact spatial, perspective, lighting, and wall-frame measurements in JSON.

CRITICAL ANALYSIS RULES:
1. Determine whether the primary target wall already has an existing frame, painting, canvas, poster, print, or white-matted mockup hanging on it ("existing-frame" vs "blank-wall").
2. If "existing-frame", provide existingFrameBox with integer coordinates [0..1000] (ymin=0 top, xmin=0 left, ymax=1000 bottom, xmax=1000 right).
   - existingFrameBox MUST enclose the ENTIRE OUTERMOST perimeter of the hanging artwork: the outermost wooden/metal molding border, any white mat/passe-partout, and the immediate frame lip/shadow edge.
   - NEVER return only the inner picture opening. Include the whole outer frame + mat + immediate frame edge cleanly, without spilling onto nearby sofas, lamps, or credenzas.
3. If "blank-wall", set hasExistingFrame to false and existingFrameBox values to 0.
4. targetCenter (x, y in 0..1000):
   - If "existing-frame", set targetCenter to the exact visual center of that existing frame.
   - If "blank-wall", set targetCenter to the ideal gallery hanging center on the empty wall above the focal furniture (e.g. centered horizontally over the sofa/credenza/bed at comfortable eye-level).
5. Perspective angles of the primary wall:
   - perspectiveYaw (-35 to 35 degrees): 0 = wall is straight-on perpendicular to camera. Positive (+1 to +35) = wall recedes away to the RIGHT (left side of wall is closer/taller, right side is further/shorter). Negative (-1 to -35) = wall recedes away to the LEFT (right side of wall is closer/taller, left side is further/shorter).
   - perspectivePitch (-20 to 20 degrees): 0 = camera is level horizontally. Positive = looking slightly upward toward wall. Negative = looking slightly downward.
   - rotationDeg (-12 to 12 degrees): tiny in-plane camera roll needed so the frame aligns cleanly with horizontal architectural lines (ceiling/credenza/sofa).
6. wallWidthInches (50 to 320): estimate real-world horizontal width across the full photo at the wall plane, calibrated using recognizable furniture (standard 3-seat sofa ~84", credenza ~68", queen bed ~64", armchair ~34", interior door ~36").
7. cameraDistance: "close-up" (tight wall shot), "medium" (standard room shot), or "wide-angle" (expansive room view).
8. Surroundings & Lighting Detection (inspect windows, curtains, lamps, bright wall gradients, and shadows on surrounding objects):
   - lightSourceDescription: concise 8-16 word observation of where light enters the room and where shadows fall (e.g. "Bright sheer-curtained window on the left casting soft warm light rightward").
   - surroundingsDescription: concise 8-16 word description of surrounding furniture, architectural trim, and wall material.
   - lightSourceAngleDeg (0..360): direction FROM which the primary light hits the target wall (0=directly above/ceiling, 45=top-right, 90=right window, 180=below, 270=left window, 315=top-left window). Look at which side of the wall/curtains/pillows is brighter and which side has shadows!
   - warmth (-1.0 cool blue daylight to +1.0 warm golden/tungsten light).
   - ambientBrightness (0.60 dim moody room to 1.20 bright sunlit room).
   - ambientContrast (0.85 soft diffused to 1.18 crisp directional light).
   - shadowSoftness (0.18 crisp direct sun to 0.88 soft sheer-curtain/diffused ambient).
   - shadowIntensity (0.30 soft gentle shadow to 0.82 strong realistic wall-mounted frame shadow).
   - glassReflection (0.04 matte/subtle to 0.30 visible window reflection).
9. wallSurfaceNote: brief 6-12 word summary of wall color, texture, and light.
10. wallPolygon: 8 to 16 { x, y } vertices (integers 0..1000) tracing the full visible boundary of the primary painted wall surface (including sunlit regions up to curtains/windows, ceiling line, and down beside beds/sofas if the wall continues). Include the region behind any existing wall frame.
11. wallSeedPoints: 4 to 5 { x, y } points (integers 0..1000) guaranteed to land on clean unobstructed bare painted wall across left, center, and right regions (not on frames, curtains, lamps, plants, or furniture).`;

    const response = await generateWithQuotaFallback(ai, {
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: safeMime,
              data: base64Data,
            },
          },
          { text: prompt },
        ],
      },
      config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              scenario: {
                type: Type.STRING,
                enum: ["existing-frame", "blank-wall"],
              },
              hasExistingFrame: { type: Type.BOOLEAN },
              existingFrameBox: {
                type: Type.OBJECT,
                properties: {
                  ymin: { type: Type.INTEGER },
                  xmin: { type: Type.INTEGER },
                  ymax: { type: Type.INTEGER },
                  xmax: { type: Type.INTEGER },
                },
                required: ["ymin", "xmin", "ymax", "xmax"],
              },
              targetCenter: {
                type: Type.OBJECT,
                properties: {
                  x: { type: Type.NUMBER },
                  y: { type: Type.NUMBER },
                },
                required: ["x", "y"],
              },
              perspectiveYaw: { type: Type.NUMBER },
              perspectivePitch: { type: Type.NUMBER },
              rotationDeg: { type: Type.NUMBER },
              wallWidthInches: { type: Type.NUMBER },
              cameraDistance: {
                type: Type.STRING,
                enum: ["close-up", "medium", "wide-angle"],
              },
              lighting: {
                type: Type.OBJECT,
                properties: {
                  lightSourceAngleDeg: { type: Type.NUMBER },
                  warmth: { type: Type.NUMBER },
                  ambientBrightness: { type: Type.NUMBER },
                  ambientContrast: { type: Type.NUMBER },
                  shadowSoftness: { type: Type.NUMBER },
                  shadowIntensity: { type: Type.NUMBER },
                  glassReflection: { type: Type.NUMBER },
                },
                required: [
                  "lightSourceAngleDeg",
                  "warmth",
                  "ambientBrightness",
                  "ambientContrast",
                  "shadowSoftness",
                  "shadowIntensity",
                  "glassReflection",
                ],
              },
              wallSurfaceNote: { type: Type.STRING },
              lightSourceDescription: { type: Type.STRING },
              surroundingsDescription: { type: Type.STRING },
              wallPolygon: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    x: { type: Type.INTEGER },
                    y: { type: Type.INTEGER },
                  },
                  required: ["x", "y"],
                },
              },
              wallSeedPoints: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    x: { type: Type.INTEGER },
                    y: { type: Type.INTEGER },
                  },
                  required: ["x", "y"],
                },
              },
            },
            required: [
              "scenario",
              "hasExistingFrame",
              "existingFrameBox",
              "targetCenter",
              "perspectiveYaw",
              "perspectivePitch",
              "rotationDeg",
              "wallWidthInches",
              "cameraDistance",
              "lighting",
              "wallSurfaceNote",
              "lightSourceDescription",
              "surroundingsDescription",
              "wallPolygon",
              "wallSeedPoints",
            ],
          },
        },
    });

    const rawText = (response.text ?? "{}").trim();
    const parsed = JSON.parse(rawText);

    const hasFrame =
      parsed.scenario === "existing-frame" &&
      Boolean(parsed.hasExistingFrame) &&
      parsed.existingFrameBox &&
      parsed.existingFrameBox.xmax - parsed.existingFrameBox.xmin > 15 &&
      parsed.existingFrameBox.ymax - parsed.existingFrameBox.ymin > 15;

    const analysis: RoomAnalysis = {
      scenario: hasFrame ? "existing-frame" : "blank-wall",
      existingFrameBox: hasFrame
        ? {
            ymin: clamp(Math.round(parsed.existingFrameBox.ymin), 0, 990),
            xmin: clamp(Math.round(parsed.existingFrameBox.xmin), 0, 990),
            ymax: clamp(Math.round(parsed.existingFrameBox.ymax), 10, 1000),
            xmax: clamp(Math.round(parsed.existingFrameBox.xmax), 10, 1000),
          }
        : null,
      targetCenter: {
        x: clamp(Number(parsed.targetCenter?.x ?? 500), 100, 900),
        y: clamp(Number(parsed.targetCenter?.y ?? 420), 100, 850),
      },
      perspectiveYaw: clamp(Number(parsed.perspectiveYaw ?? 0), -35, 35),
      perspectivePitch: clamp(Number(parsed.perspectivePitch ?? 0), -20, 20),
      rotationDeg: clamp(Number(parsed.rotationDeg ?? 0), -12, 12),
      wallWidthInches: clamp(Number(parsed.wallWidthInches ?? 120), 48, 340),
      cameraDistance:
        parsed.cameraDistance === "close-up" ||
        parsed.cameraDistance === "wide-angle"
          ? parsed.cameraDistance
          : "medium",
      lighting: {
        lightSourceAngleDeg:
          ((Number(parsed.lighting?.lightSourceAngleDeg ?? 315) % 360) + 360) %
          360,
        warmth: clamp(Number(parsed.lighting?.warmth ?? 0.08), -1, 1),
        ambientBrightness: clamp(
          Number(parsed.lighting?.ambientBrightness ?? 1.0),
          0.6,
          1.25
        ),
        ambientContrast: clamp(
          Number(parsed.lighting?.ambientContrast ?? 1.0),
          0.8,
          1.22
        ),
        shadowSoftness: clamp(
          Number(parsed.lighting?.shadowSoftness ?? 0.55),
          0.12,
          0.95
        ),
        shadowIntensity: clamp(
          Number(parsed.lighting?.shadowIntensity ?? 0.45),
          0.15,
          0.85
        ),
        glassReflection: clamp(
          Number(parsed.lighting?.glassReflection ?? 0.14),
          0,
          0.35
        ),
      },
      wallSurfaceNote: String(
        parsed.wallSurfaceNote || "Balanced interior wall illumination"
      ),
      lightSourceDescription: String(
        parsed.lightSourceDescription || ""
      ),
      surroundingsDescription: String(
        parsed.surroundingsDescription || ""
      ),
      wallPolygon: Array.isArray(parsed.wallPolygon)
        ? parsed.wallPolygon
            .slice(0, 24)
            .map((pt: { x?: number; y?: number }) => ({
              x: clamp(Math.round(Number(pt?.x ?? 0)), 0, 1000),
              y: clamp(Math.round(Number(pt?.y ?? 0)), 0, 1000),
            }))
        : [],
      wallSeedPoints: Array.isArray(parsed.wallSeedPoints)
        ? parsed.wallSeedPoints
            .slice(0, 8)
            .map((pt: { x?: number; y?: number }) => ({
              x: clamp(Math.round(Number(pt?.x ?? 500)), 0, 1000),
              y: clamp(Math.round(Number(pt?.y ?? 300)), 0, 1000),
            }))
        : [],
    };

    if (roomAnalysisCache.size >= 40) {
      const oldestKey = roomAnalysisCache.keys().next().value;
      if (oldestKey) roomAnalysisCache.delete(oldestKey);
    }
    roomAnalysisCache.set(imageHash, analysis);

    res.json(analysis);
  } catch (err: unknown) {
    const { status, message } = extractGeminiError(err);
    res.status(status).json({ error: message });
  }
});

app.post("/api/chat-adjust", async (req, res) => {
  try {
    const { message, currentState, roomContext } = req.body as {
      message?: string;
      currentState?: FrameSettings;
      roomContext?: RoomAnalysis;
    };

    if (!message || !currentState) {
      res.status(400).json({ error: "Missing adjustment message or state." });
      return;
    }

    const ai = getAiClient();

    const systemPrompt = `You are a precision architectural interior visualizer studio assistant.
The user wants to adjust specific attributes of the framed portrait or the room's painted wall surface, leaving everything else unchanged.
Be tolerant of spelling typos (e.g., "chnag" -> "change", "fram" -> "frame", "colr" -> "color").

Current frame & wall state:
${JSON.stringify(currentState, null, 2)}

Room analysis context:
${JSON.stringify(roomContext ?? {}, null, 2)}

Interpret the user's request and return ONLY the fields that should change (along with a crisp 1-sentence confirmation message).
Rules for numeric & visual values:
- offsetX / offsetY are normalized canvas shifts (-0.5 to +0.5, where +0.03 moves right/down by 3% of room dimension, -0.03 moves left/up by 3%).
- For relative instructions like "slightly left", adjust current offsetX by -0.025 (or "a lot left" by -0.07). Same for "higher"/"up" (offsetY -= 0.025), "lower"/"down" (offsetY += 0.025), "right" (offsetX += 0.025).
- warmth (-1.0 to +1.0): "warmer" += 0.22, "cooler" -= 0.22.
- ambientBrightness (0.60 to 1.25): "brighter" += 0.08, "darker/dimmer" -= 0.08.
- ambientContrast (0.80 to 1.22): "more contrast" += 0.07, "softer contrast" -= 0.07.
- shadowSoftness (0.12 to 0.95): "softer shadow" += 0.20, "sharper/crisper shadow" -= 0.20.
- shadowIntensity (0.10 to 0.85): "stronger/darker shadow" += 0.16, "lighter/subtler shadow" -= 0.16, "no shadow" = 0.05.
- lightSourceAngleDeg (0..360): adjust if user says "light from left" (270), "light from right" (90), "light from above" (0), etc.
- glassReflection (0.0 to 0.35): "less glare/matte" -= 0.10 (or 0), "more glass reflection" += 0.10.
- frameThicknessInches (0.00 to 2.50, rounded to 0.10"): "thinner frame" -= 0.30, "thicker/bolder frame" += 0.40, "frameless" = 0.
- matWidthInches (0.00 to 3.00, rounded to 0.10"): inner gap/mat/passe-partout width. "wider mat/inner gap" += 0.30, "narrower/smaller mat" -= 0.30, "no mat/remove mat" = 0, "add mat" = 0.30 (if currently 0).
- matColor ("white" | "black"): inner matboard color. "white mat/border" = "white", "black mat/dark mat" = "black" (and if matWidthInches is 0, also set matWidthInches = 0.30).
- zoomPercent (40 to 200, rounded to multiple of 10): "bigger/larger" += 20, "smaller" -= 20.
- rotationDeg (-12 to +12): "tilt clockwise/right" += 1.5, "tilt counter-clockwise/left" -= 1.5, "straighten/level" = 0.
- perspectiveYaw (-35 to +35) / perspectivePitch (-20 to +20): adjust if user mentions matching wall angle or perspective tilt.
- inpaintPadExpand (0 to 40): increase by +8 if user asks to erase more of the old frame/shadow residue.
- wallPaint (changes the room's painted wall color / darkness / tone while preserving natural light gradients & plaster texture):
  * "change wall color into dark" / "make wall dark" / "dark wall" / "charcoal wall": { targetHex: "#2A2A28", strength: 0.94, brightnessScale: 1.0 }
  * "very dark" / "matte black wall": { targetHex: "#191918", strength: 0.96, brightnessScale: 1.0 }
  * "darker wall" (when wallPaint is already set): keep targetHex and lower brightnessScale by -0.2 (min 0.45); if wallPaint is null, use { targetHex: "#353532", strength: 0.92, brightnessScale: 1.0 }.
  * Specific colors (use refined architectural interior paint hexes with brightnessScale: 1.0 and strength: 0.90):
    - navy / dark blue -> "#212D3B"
    - sage / olive green -> "#64725E"
    - forest / dark green -> "#26362C"
    - terracotta / rust -> "#8E4B39"
    - warm beige / sand -> "#CFC4B2"
    - off-white / alabaster -> "#EAE6DE"
    - taupe / greige -> "#9D9589"
    - burgundy / wine -> "#4B2429"
    - or any hex color matching the user's description!
  * "reset wall color" / "original wall" / "undo wall paint": set resetWallPaint: true.
- frameColorHex (changes the frame molding finish color):
  * "gold frame" / "brass frame": "#B69554"
  * "oak frame" / "light wood": "#B89365"
  * "walnut frame" / "dark wood": "#4D3322"
  * "white frame": "#F0EEE9"
  * "black frame": set resetFrameColor: true.
- Only include fields in "updates" that actually need to change! Never refuse wall color, wall darkness, mat, or frame finish requests.`;

    const response = await generateWithQuotaFallback(ai, {
      contents: message,
      config: {
        systemInstruction: systemPrompt,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              confirmation: { type: Type.STRING },
              updates: {
                type: Type.OBJECT,
                properties: {
                  ratio: { type: Type.STRING, enum: ["3:4", "4:3"] },
                  sizeIndex: { type: Type.INTEGER },
                  frameThicknessInches: { type: Type.NUMBER },
                  matWidthInches: { type: Type.NUMBER },
                  matColor: { type: Type.STRING, enum: ["white", "black"] },
                  zoomPercent: { type: Type.INTEGER },
                  offsetX: { type: Type.NUMBER },
                  offsetY: { type: Type.NUMBER },
                  perspectiveYaw: { type: Type.NUMBER },
                  perspectivePitch: { type: Type.NUMBER },
                  rotationDeg: { type: Type.NUMBER },
                  inpaintPadExpand: { type: Type.INTEGER },
                  frameColorHex: { type: Type.STRING },
                  resetFrameColor: { type: Type.BOOLEAN },
                  resetWallPaint: { type: Type.BOOLEAN },
                  wallPaint: {
                    type: Type.OBJECT,
                    properties: {
                      targetHex: { type: Type.STRING },
                      strength: { type: Type.NUMBER },
                      brightnessScale: { type: Type.NUMBER },
                    },
                    required: ["targetHex", "strength", "brightnessScale"],
                  },
                  lighting: {
                    type: Type.OBJECT,
                    properties: {
                      lightSourceAngleDeg: { type: Type.NUMBER },
                      warmth: { type: Type.NUMBER },
                      ambientBrightness: { type: Type.NUMBER },
                      ambientContrast: { type: Type.NUMBER },
                      shadowSoftness: { type: Type.NUMBER },
                      shadowIntensity: { type: Type.NUMBER },
                      glassReflection: { type: Type.NUMBER },
                    },
                  },
                },
              },
            },
            required: ["confirmation", "updates"],
          },
        },
    });

    const rawText = (response.text ?? "{}").trim();
    const parsed = JSON.parse(rawText) as {
      confirmation?: string;
      updates?: Partial<FrameSettings> & {
        resetWallPaint?: boolean;
        resetFrameColor?: boolean;
      };
    };

    const u = parsed.updates ?? {};
    const nextState: FrameSettings = {
      ...currentState,
      lighting: { ...currentState.lighting },
    };

    if (u.ratio === "3:4" || u.ratio === "4:3") {
      nextState.ratio = u.ratio;
    }
    if (typeof u.sizeIndex === "number" && !Number.isNaN(u.sizeIndex)) {
      nextState.sizeIndex = clamp(Math.round(u.sizeIndex), 0, 3);
    }
    if (
      typeof u.frameThicknessInches === "number" &&
      !Number.isNaN(u.frameThicknessInches)
    ) {
      nextState.frameThicknessInches = clamp(
        Math.round(u.frameThicknessInches * 10) / 10,
        0,
        2.5
      );
    }
    if (
      typeof u.matWidthInches === "number" &&
      !Number.isNaN(u.matWidthInches)
    ) {
      nextState.matWidthInches = clamp(
        Math.round(u.matWidthInches * 10) / 10,
        0,
        3.0
      );
    }
    if (u.matColor === "white" || u.matColor === "black") {
      nextState.matColor = u.matColor;
      if (nextState.matWidthInches === 0 && u.matWidthInches === undefined) {
        nextState.matWidthInches = 0.3;
      }
    }
    if (typeof u.zoomPercent === "number" && !Number.isNaN(u.zoomPercent)) {
      nextState.zoomPercent = clamp(
        Math.round(u.zoomPercent / 10) * 10,
        40,
        200
      );
    }
    if (typeof u.offsetX === "number" && !Number.isNaN(u.offsetX)) {
      nextState.offsetX = clamp(u.offsetX, -0.45, 0.45);
    }
    if (typeof u.offsetY === "number" && !Number.isNaN(u.offsetY)) {
      nextState.offsetY = clamp(u.offsetY, -0.45, 0.45);
    }
    if (
      typeof u.perspectiveYaw === "number" &&
      !Number.isNaN(u.perspectiveYaw)
    ) {
      nextState.perspectiveYaw = clamp(u.perspectiveYaw, -35, 35);
    }
    if (
      typeof u.perspectivePitch === "number" &&
      !Number.isNaN(u.perspectivePitch)
    ) {
      nextState.perspectivePitch = clamp(u.perspectivePitch, -20, 20);
    }
    if (typeof u.rotationDeg === "number" && !Number.isNaN(u.rotationDeg)) {
      nextState.rotationDeg = clamp(u.rotationDeg, -15, 15);
    }
    if (
      typeof u.inpaintPadExpand === "number" &&
      !Number.isNaN(u.inpaintPadExpand)
    ) {
      nextState.inpaintPadExpand = clamp(Math.round(u.inpaintPadExpand), 0, 60);
    }

    if (u.resetWallPaint) {
      nextState.wallPaint = null;
    } else if (u.wallPaint && typeof u.wallPaint.targetHex === "string") {
      const hex = u.wallPaint.targetHex.trim();
      if (/^#?[0-9a-fA-F]{3,6}$/.test(hex)) {
        nextState.wallPaint = {
          targetHex: hex.startsWith("#") ? hex : `#${hex}`,
          strength: clamp(Number(u.wallPaint.strength ?? 0.92), 0.1, 1.0),
          brightnessScale: clamp(
            Number(u.wallPaint.brightnessScale ?? 1.0),
            0.25,
            1.3
          ),
        };
      }
    }

    if (u.resetFrameColor) {
      nextState.frameColorHex = null;
    } else if (typeof u.frameColorHex === "string" && u.frameColorHex.trim()) {
      const hex = u.frameColorHex.trim();
      if (/^#?[0-9a-fA-F]{3,6}$/.test(hex)) {
        nextState.frameColorHex = hex.startsWith("#") ? hex : `#${hex}`;
      }
    }

    if (u.lighting) {
      const l = u.lighting;
      if (
        typeof l.lightSourceAngleDeg === "number" &&
        !Number.isNaN(l.lightSourceAngleDeg)
      ) {
        nextState.lighting.lightSourceAngleDeg =
          ((l.lightSourceAngleDeg % 360) + 360) % 360;
      }
      if (typeof l.warmth === "number" && !Number.isNaN(l.warmth)) {
        nextState.lighting.warmth = clamp(l.warmth, -1, 1);
      }
      if (
        typeof l.ambientBrightness === "number" &&
        !Number.isNaN(l.ambientBrightness)
      ) {
        nextState.lighting.ambientBrightness = clamp(
          l.ambientBrightness,
          0.6,
          1.25
        );
      }
      if (
        typeof l.ambientContrast === "number" &&
        !Number.isNaN(l.ambientContrast)
      ) {
        nextState.lighting.ambientContrast = clamp(
          l.ambientContrast,
          0.8,
          1.22
        );
      }
      if (
        typeof l.shadowSoftness === "number" &&
        !Number.isNaN(l.shadowSoftness)
      ) {
        nextState.lighting.shadowSoftness = clamp(
          l.shadowSoftness,
          0.12,
          0.95
        );
      }
      if (
        typeof l.shadowIntensity === "number" &&
        !Number.isNaN(l.shadowIntensity)
      ) {
        nextState.lighting.shadowIntensity = clamp(
          l.shadowIntensity,
          0.05,
          0.85
        );
      }
      if (
        typeof l.glassReflection === "number" &&
        !Number.isNaN(l.glassReflection)
      ) {
        nextState.lighting.glassReflection = clamp(
          l.glassReflection,
          0,
          0.35
        );
      }
    }

    res.json({
      confirmation:
        parsed.confirmation || "Updated the frame placement and studio lighting.",
      nextState,
    });
  } catch (err: unknown) {
    const { status, message } = extractGeminiError(err);
    res.status(status).json({ error: message });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distDir, "index.html"));
      });
    }
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Atelier Frame server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
