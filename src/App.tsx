import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Download,
  Maximize2,
  RotateCcw,
  Send,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { StepperControl } from "./components/StepperControl";
import {
  compositeFrameOntoRoom,
  computeFramePlacement,
  isPointInQuad,
  prepareBaseRoomCanvas,
} from "./lib/frameCompositor";
import { probeRoomLighting } from "./lib/roomLightingProbe";
import {
  LANDSCAPE_PRESETS,
  PORTRAIT_PRESETS,
  type ChatEditEntry,
  type FrameSettings,
  type RoomAnalysis,
} from "./types/studio";

const SAMPLE_BLANK_WALL =
  "/src/assets/images/sample_blank_wall_1796961957184.jpg";
const SAMPLE_FRAMED_WALL =
  "/src/assets/images/sample_framed_wall_1796961957345.jpg";
const SAMPLE_ARTWORK =
  "/src/assets/images/sample_portrait_art_1796961956470.jpg";

const DEFAULT_SETTINGS: FrameSettings = {
  ratio: "3:4",
  sizeIndex: 2, // 18 x 24"
  frameThicknessInches: 1.0,
  matWidthInches: 0.3,
  matColor: "white",
  zoomPercent: 100,
  offsetX: 0,
  offsetY: 0,
  perspectiveYaw: 0,
  perspectivePitch: 0,
  rotationDeg: 0,
  lighting: {
    lightSourceAngleDeg: 315,
    warmth: 0.05,
    ambientBrightness: 1.0,
    ambientContrast: 1.0,
    shadowSoftness: 0.55,
    shadowIntensity: 0.45,
    glassReflection: 0.14,
  },
  inpaintPadExpand: 0,
  wallPaint: null,
  frameColorHex: null,
};

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load image."));
    img.src = src;
  });
}

function createAnalysisPayloadDataUrl(img: HTMLImageElement): {
  dataUrl: string;
  mimeType: string;
} {
  const maxDim = 1600;
  const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
  const scale = longEdge > maxDim ? maxDim / longEdge : 1;
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));

  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) {
    throw new Error("Could not initialize image canvas.");
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, w, h);
  return {
    dataUrl: c.toDataURL("image/jpeg", 0.9),
    mimeType: "image/jpeg",
  };
}

export default function App() {
  const [roomSrc, setRoomSrc] = useState<string | null>(null);
  const [roomLabel, setRoomLabel] = useState<string>("");
  const [roomImg, setRoomImg] = useState<HTMLImageElement | null>(null);

  const [artSrc, setArtSrc] = useState<string | null>(null);
  const [artLabel, setArtLabel] = useState<string>("");
  const [artImg, setArtImg] = useState<HTMLImageElement | null>(null);

  const [analysis, setAnalysis] = useState<RoomAnalysis | null>(null);
  const [settings, setSettings] = useState<FrameSettings>(DEFAULT_SETTINGS);
  const [hasGenerated, setHasGenerated] = useState(false);

  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenUrl, setFullscreenUrl] = useState<string | null>(null);

  const [chatInput, setChatInput] = useState("");
  const [isSendingChat, setIsSendingChat] = useState(false);
  const [chatHistory, setChatHistory] = useState<ChatEditEntry[]>([]);

  const [isDraggingFrame, setIsDraggingFrame] = useState(false);
  const [isHoveringFrame, setIsHoveringFrame] = useState(false);

  const [stageZoom, setStageZoom] = useState(1);
  const [stagePan, setStagePan] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });
  const [isPanningStage, setIsPanningStage] = useState(false);

  const stageCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const analysisCacheRef = useRef<Map<string, RoomAnalysis>>(new Map());
  const basePreviewRoomRef = useRef<{
    canvas: HTMLCanvasElement;
    roomSrc: string;
    pad: number;
    wallPaintKey: string;
  } | null>(null);
  const dragStateRef = useRef<{
    mode: "none" | "frame" | "pan";
    startClientX: number;
    startClientY: number;
    startOffsetX: number;
    startOffsetY: number;
    startPanX: number;
    startPanY: number;
  }>({
    mode: "none",
    startClientX: 0,
    startClientY: 0,
    startOffsetX: 0,
    startOffsetY: 0,
    startPanX: 0,
    startPanY: 0,
  });

  const roomInputRef = useRef<HTMLInputElement | null>(null);
  const artInputRef = useRef<HTMLInputElement | null>(null);

  const activePresets = useMemo(
    () => (settings.ratio === "3:4" ? PORTRAIT_PRESETS : LANDSCAPE_PRESETS),
    [settings.ratio]
  );
  const activePreset = activePresets[settings.sizeIndex] ?? activePresets[2];

  const handleRoomSource = useCallback(async (src: string, label: string) => {
    setErrorMsg(null);
    try {
      const img = await loadImageElement(src);
      setRoomSrc(src);
      setRoomLabel(label);
      setRoomImg(img);
      setAnalysis(null);
      setHasGenerated(false);
      setChatHistory([]);
      setStageZoom(1);
      setStagePan({ x: 0, y: 0 });
      basePreviewRoomRef.current = null;
    } catch {
      setErrorMsg("Unable to load the selected room photograph.");
    }
  }, []);

  const handleArtSource = useCallback(async (src: string, label: string) => {
    setErrorMsg(null);
    try {
      const img = await loadImageElement(src);
      setArtSrc(src);
      setArtLabel(label);
      setArtImg(img);
    } catch {
      setErrorMsg("Unable to load the selected artwork image.");
    }
  }, []);

  const onDropFile = useCallback(
    (e: React.DragEvent, target: "room" | "art") => {
      e.preventDefault();
      const file = e.dataTransfer.files?.[0];
      if (!file || !file.type.startsWith("image/")) return;
      const url = URL.createObjectURL(file);
      if (target === "room") {
        handleRoomSource(url, file.name);
      } else {
        handleArtSource(url, file.name);
      }
    },
    [handleRoomSource, handleArtSource]
  );

  const onFileSelected = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>, target: "room" | "art") => {
      const file = e.target.files?.[0];
      if (!file) return;
      const url = URL.createObjectURL(file);
      if (target === "room") {
        handleRoomSource(url, file.name);
      } else {
        handleArtSource(url, file.name);
      }
      e.target.value = "";
    },
    [handleRoomSource, handleArtSource]
  );

  const handleGenerate = useCallback(async () => {
    if (!roomImg || !artImg) {
      setErrorMsg("Please add both a room photo and an artwork photo.");
      return;
    }

    setErrorMsg(null);
    setIsAnalyzing(true);

    try {
      const cacheKey = roomSrc ? `v2:${roomSrc}` : "";
      let analyzed: RoomAnalysis | undefined = cacheKey
        ? analysisCacheRef.current.get(cacheKey)
        : undefined;

      if (!analyzed) {
        const { dataUrl, mimeType } = createAnalysisPayloadDataUrl(roomImg);
        const res = await fetch("/api/analyze-room", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roomImageBase64: dataUrl, mimeType }),
        });

        const payload = await res.json();
        if (!res.ok) {
          throw new Error(payload.error || "Room analysis failed.");
        }

        analyzed = payload as RoomAnalysis;
        if (cacheKey) {
          analysisCacheRef.current.set(cacheKey, analyzed);
        }
      }

      // Fuse semantic interior detection with actual pixel illumination gradients
      const probed = probeRoomLighting(roomImg, analyzed);
      const fusedAnalysis: RoomAnalysis = {
        ...analyzed,
        lighting: { ...probed.blendedLighting },
      };

      basePreviewRoomRef.current = null;
      setAnalysis(fusedAnalysis);
      setSettings((prev) => ({
        ...prev,
        offsetX: 0,
        offsetY: 0,
        perspectiveYaw: fusedAnalysis.perspectiveYaw,
        perspectivePitch: fusedAnalysis.perspectivePitch,
        rotationDeg: fusedAnalysis.rotationDeg,
        lighting: { ...fusedAnalysis.lighting },
        inpaintPadExpand: 0,
        wallPaint: null,
        frameColorHex: null,
      }));
      setChatHistory([]);
      setStageZoom(1);
      setStagePan({ x: 0, y: 0 });
      setHasGenerated(true);
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "Failed to analyze room photo.";
      setErrorMsg(msg);
    } finally {
      setIsAnalyzing(false);
    }
  }, [roomImg, artImg]);

  // Render interactive preview stage whenever dependencies update
  useEffect(() => {
    const canvas = stageCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;

    if (!roomImg) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    if (!hasGenerated || !analysis || !artImg) {
      // Show raw room preview cleanly before generation
      const maxPrev = 1500;
      const longEdge = Math.max(roomImg.naturalWidth, roomImg.naturalHeight);
      const scale = longEdge > maxPrev ? maxPrev / longEdge : 1;
      const w = Math.round(roomImg.naturalWidth * scale);
      const h = Math.round(roomImg.naturalHeight * scale);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(roomImg, 0, 0, w, h);
      return;
    }

    // Prepare or reuse cached inpainted/recolored preview room canvas
    const wallPaintKey = settings.wallPaint
      ? `${settings.wallPaint.targetHex}|${settings.wallPaint.strength}|${settings.wallPaint.brightnessScale}`
      : "";
    const cached = basePreviewRoomRef.current;
    let baseRoomCanvas: HTMLCanvasElement;
    if (
      cached &&
      cached.roomSrc === roomSrc &&
      cached.pad === settings.inpaintPadExpand &&
      cached.wallPaintKey === wallPaintKey
    ) {
      baseRoomCanvas = cached.canvas;
    } else {
      baseRoomCanvas = prepareBaseRoomCanvas(
        roomImg,
        analysis,
        settings.inpaintPadExpand,
        1500,
        settings.wallPaint
      );
      basePreviewRoomRef.current = {
        canvas: baseRoomCanvas,
        roomSrc: roomSrc || "",
        pad: settings.inpaintPadExpand,
        wallPaintKey,
      };
    }

    if (
      canvas.width !== baseRoomCanvas.width ||
      canvas.height !== baseRoomCanvas.height
    ) {
      canvas.width = baseRoomCanvas.width;
      canvas.height = baseRoomCanvas.height;
    }

    compositeFrameOntoRoom(ctx, baseRoomCanvas, artImg, analysis, settings);
  }, [roomImg, roomSrc, artImg, analysis, settings, hasGenerated]);

  // Pointer drag repositioning on stage canvas
  const getCanvasPoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = stageCanvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      return {
        x: ((clientX - rect.left) / rect.width) * canvas.width,
        y: ((clientY - rect.top) / rect.height) * canvas.height,
      };
    },
    []
  );

  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!hasGenerated || !analysis || !stageCanvasRef.current) return;
      const pt = getCanvasPoint(e.clientX, e.clientY);
      if (!pt) return;

      const placement = computeFramePlacement(
        stageCanvasRef.current.width,
        stageCanvasRef.current.height,
        analysis,
        settings
      );

      if (isPointInQuad(pt.x, pt.y, placement.frontCorners, 22)) {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragStateRef.current = {
          mode: "frame",
          startClientX: e.clientX,
          startClientY: e.clientY,
          startOffsetX: settings.offsetX,
          startOffsetY: settings.offsetY,
          startPanX: stagePan.x,
          startPanY: stagePan.y,
        };
        setIsDraggingFrame(true);
      } else if (stageZoom > 1) {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragStateRef.current = {
          mode: "pan",
          startClientX: e.clientX,
          startClientY: e.clientY,
          startOffsetX: settings.offsetX,
          startOffsetY: settings.offsetY,
          startPanX: stagePan.x,
          startPanY: stagePan.y,
        };
        setIsPanningStage(true);
      }
    },
    [hasGenerated, analysis, settings, getCanvasPoint, stageZoom, stagePan]
  );

  const handleCanvasPointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = stageCanvasRef.current;
      if (!canvas || !hasGenerated || !analysis) return;

      if (dragStateRef.current.mode === "frame") {
        const rect = canvas.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        const dxNorm = (e.clientX - dragStateRef.current.startClientX) / rect.width;
        const dyNorm = (e.clientY - dragStateRef.current.startClientY) / rect.height;

        setSettings((prev) => ({
          ...prev,
          offsetX: Math.max(
            -0.48,
            Math.min(0.48, dragStateRef.current.startOffsetX + dxNorm)
          ),
          offsetY: Math.max(
            -0.48,
            Math.min(0.48, dragStateRef.current.startOffsetY + dyNorm)
          ),
        }));
        return;
      }

      if (dragStateRef.current.mode === "pan") {
        const dx = e.clientX - dragStateRef.current.startClientX;
        const dy = e.clientY - dragStateRef.current.startClientY;
        setStagePan({
          x: dragStateRef.current.startPanX + dx,
          y: dragStateRef.current.startPanY + dy,
        });
        return;
      }

      const pt = getCanvasPoint(e.clientX, e.clientY);
      if (!pt) return;
      const placement = computeFramePlacement(
        canvas.width,
        canvas.height,
        analysis,
        settings
      );
      setIsHoveringFrame(isPointInQuad(pt.x, pt.y, placement.frontCorners, 22));
    },
    [hasGenerated, analysis, settings, getCanvasPoint]
  );

  const handleCanvasPointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (dragStateRef.current.mode !== "none") {
        dragStateRef.current.mode = "none";
        setIsDraggingFrame(false);
        setIsPanningStage(false);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }
    },
    []
  );

  // Full HD / Native Resolution Lossless PNG Export
  const handleDownloadPng = useCallback(async () => {
    if (!hasGenerated || !roomImg || !artImg || !analysis) return;
    setIsExporting(true);
    setErrorMsg(null);

    // Defer heavy full-resolution composite one frame so loading state paints cleanly
    await new Promise((r) => setTimeout(r, 30));

    try {
      const fullBaseRoom = prepareBaseRoomCanvas(
        roomImg,
        analysis,
        settings.inpaintPadExpand,
        undefined,
        settings.wallPaint
      );
      const exportCanvas = document.createElement("canvas");
      exportCanvas.width = fullBaseRoom.width;
      exportCanvas.height = fullBaseRoom.height;
      const exportCtx = exportCanvas.getContext("2d", {
        willReadFrequently: true,
      });
      if (!exportCtx) {
        throw new Error("Could not initialize export canvas.");
      }

      compositeFrameOntoRoom(
        exportCtx,
        fullBaseRoom,
        artImg,
        analysis,
        settings
      );

      const blob = await new Promise<Blob | null>((resolve) =>
        exportCanvas.toBlob((b) => resolve(b), "image/png")
      );
      if (!blob) {
        throw new Error("Failed to encode PNG file.");
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const sizeSlug = activePreset.label.replace(/[^0-9x×]+/gi, "");
      a.download = `atelier-frame-${sizeSlug}-${exportCanvas.width}x${exportCanvas.height}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "Failed to export PNG.";
      setErrorMsg(msg);
    } finally {
      setIsExporting(false);
    }
  }, [hasGenerated, roomImg, artImg, analysis, settings, activePreset]);

  // Open Fullscreen Preview
  const openFullscreen = useCallback(() => {
    const canvas = stageCanvasRef.current;
    if (!canvas) return;
    setFullscreenUrl(canvas.toDataURL("image/png"));
    setIsFullscreen(true);
  }, []);

  const stepStageZoom = useCallback((delta: number) => {
    setStageZoom((prev) => {
      const next = Math.max(1, Math.min(4, Math.round((prev + delta) * 100) / 100));
      if (next <= 1) {
        setStagePan({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const resetStageZoom = useCallback(() => {
    setStageZoom(1);
    setStagePan({ x: 0, y: 0 });
  }, []);

  // Auto-enable Ctrl+= / Ctrl+- / Ctrl+0 viewport image zoom and arrow nudging after generating
  useEffect(() => {
    if (!hasGenerated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) {
        if (e.key === "=" || e.key === "+" || e.code === "Equal" || e.code === "NumpadAdd") {
          e.preventDefault();
          stepStageZoom(0.25);
        } else if (e.key === "-" || e.key === "_" || e.code === "Minus" || e.code === "NumpadSubtract") {
          e.preventDefault();
          stepStageZoom(-0.25);
        } else if (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0") {
          e.preventDefault();
          resetStageZoom();
        }
        return;
      }

      // Arrow keys nudge frame vertically/horizontally when not typing in chat
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;

      const step = e.shiftKey ? 0.03 : 0.01;
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSettings((prev) => ({
          ...prev,
          offsetY: Math.max(-0.48, prev.offsetY - step),
        }));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSettings((prev) => ({
          ...prev,
          offsetY: Math.min(0.48, prev.offsetY + step),
        }));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setSettings((prev) => ({
          ...prev,
          offsetX: Math.max(-0.48, prev.offsetX - step),
        }));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setSettings((prev) => ({
          ...prev,
          offsetX: Math.min(0.48, prev.offsetX + step),
        }));
      }
    };
    window.addEventListener("keydown", onKeyDown, { passive: false });
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasGenerated, stepStageZoom, resetStageZoom]);

  const handleStageWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (!hasGenerated) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        stepStageZoom(e.deltaY < 0 ? 0.25 : -0.25);
      }
    },
    [hasGenerated, stepStageZoom]
  );

  useEffect(() => {
    if (!isFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isFullscreen]);

  // Post-generation conversational changes chat
  const handleSendChat = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = chatInput.trim();
      if (!trimmed || !hasGenerated || !analysis || isSendingChat) return;

      setIsSendingChat(true);
      setErrorMsg(null);
      const snapshotBeforeEdit: FrameSettings = {
        ...settings,
        lighting: { ...settings.lighting },
      };

      try {
        const res = await fetch("/api/chat-adjust", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: trimmed,
            currentState: snapshotBeforeEdit,
            roomContext: analysis,
          }),
        });
        const payload = await res.json();
        if (!res.ok) {
          throw new Error(payload.error || "Could not apply studio adjustment.");
        }

        const { confirmation, nextState } = payload as {
          confirmation: string;
          nextState: FrameSettings;
        };

        setSettings(nextState);
        setChatHistory((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            userMessage: trimmed,
            confirmation,
            previousSettings: snapshotBeforeEdit,
            undone: false,
          },
        ]);
        setChatInput("");
      } catch (err: unknown) {
        const msg =
          err instanceof Error ? err.message : "Failed to process request.";
        setErrorMsg(msg);
      } finally {
        setIsSendingChat(false);
      }
    },
    [chatInput, hasGenerated, analysis, isSendingChat, settings]
  );

  const handleUndoEdit = useCallback((entryId: string) => {
    setChatHistory((prev) => {
      const target = prev.find((item) => item.id === entryId);
      if (!target || target.undone) return prev;
      setSettings(target.previousSettings);
      return prev.map((item) =>
        item.id === entryId ? { ...item, undone: true } : item
      );
    });
  }, []);

  const canGenerate = Boolean(roomImg && artImg) && !isAnalyzing;

  return (
    <div className="min-h-screen flex flex-col bg-[#F7F7F5] text-[#0E0E0D]">
      {/* Top Header: Brand wordmark on left, single Download PNG button on right */}
      <header className="sticky top-0 z-30 border-b border-[#E6E6E1] bg-white">
        <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-8 px-6">
          <span
            style={{ fontFamily: "var(--font-display)" }}
            className="text-[26px] font-semibold tracking-[-0.01em] text-[#0E0E0D] whitespace-nowrap shrink-0"
          >
            Atelier Frame
          </span>

          <button
            type="button"
            onClick={handleDownloadPng}
            disabled={!hasGenerated || isExporting}
            className="inline-flex h-9 items-center gap-2 bg-[#0E0E0D] px-4 text-xs font-medium tracking-wide text-white transition-colors hover:bg-[#2A2A27] disabled:cursor-not-allowed disabled:bg-[#C9C9C3] whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0E0E0D]"
          >
            <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>{isExporting ? "Exporting PNG…" : "Download PNG"}</span>
          </button>
        </div>
      </header>

      {/* Main Two-Column Architectural Studio Workspace */}
      <main className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col lg:flex-row">
        {/* Left Control Panel */}
        <aside className="w-full shrink-0 border-b border-[#E6E6E1] bg-white p-6 lg:w-[348px] lg:border-b-0 lg:border-r">
          <div className="space-y-5">
            {/* Control 1: Add Photos (2 Uploads + sample room links + Generate Image) */}
            <section className="space-y-4">
              <h2 className="text-xs font-semibold tracking-wide text-[#0E0E0D]">
                1. Add Photos
              </h2>

              {/* Room Photo Upload */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[#454541]">
                    Room Photo
                  </span>
                  <div className="flex items-center gap-1.5 text-[11px] text-[#6B6B66]">
                    <button
                      type="button"
                      onClick={() =>
                        handleRoomSource(SAMPLE_BLANK_WALL, "Blank Wall Sample")
                      }
                      className="underline decoration-[#D2D2CC] underline-offset-2 transition-colors hover:text-[#0E0E0D]"
                    >
                      Blank Wall
                    </button>
                    <span aria-hidden="true">/</span>
                    <button
                      type="button"
                      onClick={() =>
                        handleRoomSource(SAMPLE_FRAMED_WALL, "Framed Wall Sample")
                      }
                      className="underline decoration-[#D2D2CC] underline-offset-2 transition-colors hover:text-[#0E0E0D]"
                    >
                      Framed Wall
                    </button>
                  </div>
                </div>

                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => roomInputRef.current?.click()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      roomInputRef.current?.click();
                    }
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => onDropFile(e, "room")}
                  className="group flex cursor-pointer items-center gap-3 border border-dashed border-[#D6D6D0] bg-[#FAF9F6] p-2.5 transition-colors hover:border-[#0E0E0D] hover:bg-white focus-visible:outline-2 focus-visible:outline-[#0E0E0D]"
                >
                  {roomSrc ? (
                    <img
                      src={roomSrc}
                      alt="Room thumbnail"
                      referrerPolicy="no-referrer"
                      className="h-12 w-16 shrink-0 border border-[#E6E6E1] object-cover"
                    />
                  ) : (
                    <div className="flex h-12 w-16 shrink-0 items-center justify-center border border-[#E6E6E1] bg-white text-[#767670]">
                      <Upload className="h-4 w-4" strokeWidth={1.5} />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-[#0E0E0D]">
                      {roomSrc ? roomLabel : "Drop or browse room photo"}
                    </p>
                    <p className="text-[11px] text-[#6B6B66]">
                      {roomImg
                        ? `${roomImg.naturalWidth} × ${roomImg.naturalHeight} px`
                        : "JPG, PNG, or WebP"}
                    </p>
                  </div>
                </div>
                <input
                  ref={roomInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => onFileSelected(e, "room")}
                />
              </div>

              {/* Artwork Photo Upload */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[#454541]">
                    Artwork Photo
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      handleArtSource(SAMPLE_ARTWORK, "Olive Still Life Sample")
                    }
                    className="text-[11px] text-[#6B6B66] underline decoration-[#D2D2CC] underline-offset-2 transition-colors hover:text-[#0E0E0D]"
                  >
                    Sample Art
                  </button>
                </div>

                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => artInputRef.current?.click()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      artInputRef.current?.click();
                    }
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => onDropFile(e, "art")}
                  className="group flex cursor-pointer items-center gap-3 border border-dashed border-[#D6D6D0] bg-[#FAF9F6] p-2.5 transition-colors hover:border-[#0E0E0D] hover:bg-white focus-visible:outline-2 focus-visible:outline-[#0E0E0D]"
                >
                  {artSrc ? (
                    <img
                      src={artSrc}
                      alt="Artwork thumbnail"
                      referrerPolicy="no-referrer"
                      className="h-12 w-12 shrink-0 border border-[#E6E6E1] object-cover"
                    />
                  ) : (
                    <div className="flex h-12 w-12 shrink-0 items-center justify-center border border-[#E6E6E1] bg-white text-[#767670]">
                      <Upload className="h-4 w-4" strokeWidth={1.5} />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-[#0E0E0D]">
                      {artSrc ? artLabel : "Drop or browse artwork"}
                    </p>
                    <p className="text-[11px] text-[#6B6B66]">
                      {artImg
                        ? `${artImg.naturalWidth} × ${artImg.naturalHeight} px`
                        : "Auto center-cropped to ratio"}
                    </p>
                  </div>
                </div>
                <input
                  ref={artInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => onFileSelected(e, "art")}
                />
              </div>

              <button
                type="button"
                onClick={handleGenerate}
                disabled={!canGenerate}
                className="flex h-10 w-full items-center justify-center bg-[#0E0E0D] px-4 text-xs font-semibold tracking-wide text-white transition-colors hover:bg-[#2A2A27] disabled:cursor-not-allowed disabled:bg-[#D5D5CF] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0E0E0D]"
              >
                {isAnalyzing ? "Analyzing Wall & Compositing…" : "Generate Image"}
              </button>
            </section>

            <div className="border-t border-[#E6E6E1]" />

            {/* Control 2: Ratio Selector */}
            <section className="space-y-1.5">
              <span className="block text-xs font-medium tracking-wide text-[#0E0E0D]">
                2. Ratio
              </span>
              <div className="grid grid-cols-2 border border-[#E6E6E1] bg-[#F7F7F5] p-0.5">
                <button
                  type="button"
                  onClick={() =>
                    setSettings((prev) => ({ ...prev, ratio: "3:4" }))
                  }
                  className={`h-9 text-xs font-medium transition-colors whitespace-nowrap ${
                    settings.ratio === "3:4"
                      ? "bg-white text-[#0E0E0D] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                      : "text-[#6B6B66] hover:text-[#0E0E0D]"
                  }`}
                >
                  3:4 Portrait
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setSettings((prev) => ({ ...prev, ratio: "4:3" }))
                  }
                  className={`h-9 text-xs font-medium transition-colors whitespace-nowrap ${
                    settings.ratio === "4:3"
                      ? "bg-white text-[#0E0E0D] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                      : "text-[#6B6B66] hover:text-[#0E0E0D]"
                  }`}
                >
                  4:3 Landscape
                </button>
              </div>
            </section>

            {/* Control 3: Frame Size Stepper */}
            <StepperControl
              label="3. Frame Size"
              value={activePreset.label}
              disableDecrement={settings.sizeIndex <= 0}
              disableIncrement={settings.sizeIndex >= activePresets.length - 1}
              onDecrement={() =>
                setSettings((prev) => ({
                  ...prev,
                  sizeIndex: Math.max(0, prev.sizeIndex - 1),
                }))
              }
              onIncrement={() =>
                setSettings((prev) => ({
                  ...prev,
                  sizeIndex: Math.min(
                    activePresets.length - 1,
                    prev.sizeIndex + 1
                  ),
                }))
              }
            />

            {/* Control 4: Frame Thickness Stepper */}
            <StepperControl
              label="4. Frame Thickness"
              value={`${settings.frameThicknessInches.toFixed(2)}"`}
              disableDecrement={settings.frameThicknessInches <= 0}
              disableIncrement={settings.frameThicknessInches >= 2.5}
              onDecrement={() =>
                setSettings((prev) => ({
                  ...prev,
                  frameThicknessInches: Math.max(
                    0,
                    Math.round((prev.frameThicknessInches - 0.1) * 10) / 10
                  ),
                }))
              }
              onIncrement={() =>
                setSettings((prev) => ({
                  ...prev,
                  frameThicknessInches: Math.min(
                    2.5,
                    Math.round((prev.frameThicknessInches + 0.1) * 10) / 10
                  ),
                }))
              }
              subNote={
                settings.frameThicknessInches === 0
                  ? "Frameless Canvas Wrap"
                  : "Matte Black Frame"
              }
            />

            {/* Control 5: Inner Mat (Border) */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium tracking-wide text-[#0E0E0D]">
                  5. Inner Mat (Gap)
                </span>
                {settings.matWidthInches > 0 ? (
                  <button
                    type="button"
                    onClick={() =>
                      setSettings((prev) => ({ ...prev, matWidthInches: 0 }))
                    }
                    className="text-[11px] font-medium text-[#52524D] underline decoration-[#D2D2CC] underline-offset-2 transition-colors hover:text-[#0E0E0D]"
                  >
                    No Mat
                  </button>
                ) : null}
              </div>

              <div className="grid grid-cols-2 border border-[#E6E6E1] bg-[#F7F7F5] p-0.5">
                <button
                  type="button"
                  onClick={() =>
                    setSettings((prev) => ({
                      ...prev,
                      matColor: "white",
                      matWidthInches:
                        prev.matWidthInches === 0 ? 0.3 : prev.matWidthInches,
                    }))
                  }
                  className={`flex h-8 items-center justify-center gap-2 text-xs font-medium transition-colors whitespace-nowrap ${
                    settings.matColor === "white"
                      ? "bg-white text-[#0E0E0D] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                      : "text-[#6B6B66] hover:text-[#0E0E0D]"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="h-3 w-3 shrink-0 border border-[#CFCBC2] bg-[#F3F0EA]"
                  />
                  <span>White Mat</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setSettings((prev) => ({
                      ...prev,
                      matColor: "black",
                      matWidthInches:
                        prev.matWidthInches === 0 ? 0.3 : prev.matWidthInches,
                    }))
                  }
                  className={`flex h-8 items-center justify-center gap-2 text-xs font-medium transition-colors whitespace-nowrap ${
                    settings.matColor === "black"
                      ? "bg-white text-[#0E0E0D] shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                      : "text-[#6B6B66] hover:text-[#0E0E0D]"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="h-3 w-3 shrink-0 border border-[#3E3E3B] bg-[#1D1D1C]"
                  />
                  <span>Black Mat</span>
                </button>
              </div>

              <StepperControl
                label="Mat Width"
                value={`${settings.matWidthInches.toFixed(2)}"`}
                disableDecrement={settings.matWidthInches <= 0}
                disableIncrement={settings.matWidthInches >= 3.0}
                onDecrement={() =>
                  setSettings((prev) => ({
                    ...prev,
                    matWidthInches: Math.max(
                      0,
                      Math.round((prev.matWidthInches - 0.1) * 10) / 10
                    ),
                  }))
                }
                onIncrement={() =>
                  setSettings((prev) => ({
                    ...prev,
                    matWidthInches: Math.min(
                      3.0,
                      Math.round((prev.matWidthInches + 0.1) * 10) / 10
                    ),
                  }))
                }
                subNote={
                  settings.frameThicknessInches === 0
                    ? 'Switch Frame Thickness > 0.00" to preview mat'
                    : settings.matWidthInches === 0
                      ? "No Inner Mat (Full Bleed)"
                      : settings.matColor === "white"
                        ? "Archival Cotton White Mat"
                        : "Conservation Matte Black Mat"
                }
              />
            </section>

            {/* Control 6: Zoom Stepper */}
            <StepperControl
              label="6. Zoom"
              value={`${settings.zoomPercent}%`}
              disableDecrement={settings.zoomPercent <= 40}
              disableIncrement={settings.zoomPercent >= 200}
              onDecrement={() =>
                setSettings((prev) => ({
                  ...prev,
                  zoomPercent: Math.max(40, prev.zoomPercent - 10),
                }))
              }
              onIncrement={() =>
                setSettings((prev) => ({
                  ...prev,
                  zoomPercent: Math.min(200, prev.zoomPercent + 10),
                }))
              }
              rightHint={
                settings.zoomPercent !== 100 ? (
                  <button
                    type="button"
                    onClick={() =>
                      setSettings((prev) => ({ ...prev, zoomPercent: 100 }))
                    }
                    className="text-[11px] font-medium text-[#52524D] underline decoration-[#D2D2CC] underline-offset-2 transition-colors hover:text-[#0E0E0D]"
                  >
                    Reset 100%
                  </button>
                ) : null
              }
            />

            {errorMsg ? (
              <div
                role="alert"
                className="overflow-hidden break-words border border-[#D98276] bg-[#FDF6F5] px-3 py-2.5 text-xs leading-relaxed text-[#8C2D20]"
              >
                {errorMsg}
              </div>
            ) : null}
          </div>
        </aside>

        {/* Right Visualization Stage + Post-Generation Chat */}
        <section className="flex min-w-0 flex-1 flex-col p-6">
          {/* Clean single-line metadata strip + Fullscreen button */}
          <div className="mb-3 flex items-center justify-between gap-4 border-b border-[#E6E6E1] pb-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-xs tabular-nums text-[#5A5A55]">
              <span>{activePreset.label}</span>
              <span aria-hidden="true">·</span>
              <span>{settings.ratio}</span>
              <span aria-hidden="true">·</span>
              <span>
                {settings.frameThicknessInches === 0
                  ? '0.00" Wrap'
                  : `${settings.frameThicknessInches.toFixed(2)}" Frame`}
              </span>
              {settings.frameThicknessInches > 0 && settings.matWidthInches > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {settings.matWidthInches.toFixed(2)}"{" "}
                    {settings.matColor === "white" ? "White" : "Black"} Mat
                  </span>
                </>
              ) : null}
              <span aria-hidden="true">·</span>
              <span>{settings.zoomPercent}%</span>
              {hasGenerated && analysis?.scenario === "existing-frame" ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-sans font-medium text-[#0E0E0D]">
                    Old Frame Auto-Removed
                  </span>
                </>
              ) : null}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {hasGenerated ? (
                <div
                  title="Move frame vertically (or drag directly on canvas)"
                  className="inline-flex h-8 items-center border border-[#E6E6E1] bg-white"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setSettings((prev) => ({
                        ...prev,
                        offsetY: Math.max(-0.48, prev.offsetY - 0.02),
                      }))
                    }
                    aria-label="Move frame up"
                    className="flex h-full w-7 items-center justify-center border-r border-[#E6E6E1] text-[#0E0E0D] transition-colors hover:bg-[#F7F7F5]"
                  >
                    <ArrowUp className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setSettings((prev) => ({
                        ...prev,
                        offsetY: Math.min(0.48, prev.offsetY + 0.02),
                      }))
                    }
                    aria-label="Move frame down"
                    className="flex h-full w-7 items-center justify-center text-[#0E0E0D] transition-colors hover:bg-[#F7F7F5]"
                  >
                    <ArrowDown className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </button>
                  {settings.offsetX !== 0 || settings.offsetY !== 0 ? (
                    <button
                      type="button"
                      onClick={() =>
                        setSettings((prev) => ({
                          ...prev,
                          offsetX: 0,
                          offsetY: 0,
                        }))
                      }
                      className="h-full border-l border-[#E6E6E1] px-2 text-[11px] font-medium text-[#5A5A55] transition-colors hover:bg-[#F7F7F5] hover:text-[#0E0E0D] whitespace-nowrap"
                    >
                      Center
                    </button>
                  ) : null}
                </div>
              ) : null}

              {hasGenerated ? (
                <div
                  title="Zoom stage image (Ctrl + = / Ctrl + - / Ctrl + 0)"
                  className="inline-flex h-8 items-center border border-[#E6E6E1] bg-white"
                >
                  <button
                    type="button"
                    onClick={() => stepStageZoom(-0.25)}
                    disabled={stageZoom <= 1}
                    aria-label="Zoom out image"
                    className="flex h-full w-7 items-center justify-center border-r border-[#E6E6E1] text-[#0E0E0D] transition-colors hover:bg-[#F7F7F5] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ZoomOut className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </button>
                  <button
                    type="button"
                    onClick={resetStageZoom}
                    disabled={stageZoom <= 1}
                    className="h-full px-2 font-mono text-[11px] tabular-nums text-[#0E0E0D] transition-colors hover:bg-[#F7F7F5] disabled:cursor-default whitespace-nowrap"
                  >
                    {Math.round(stageZoom * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={() => stepStageZoom(0.25)}
                    disabled={stageZoom >= 4}
                    aria-label="Zoom in image (Ctrl + =)"
                    className="flex h-full w-7 items-center justify-center border-l border-[#E6E6E1] text-[#0E0E0D] transition-colors hover:bg-[#F7F7F5] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ZoomIn className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </button>
                </div>
              ) : null}

              <button
                type="button"
                onClick={openFullscreen}
                disabled={!roomImg}
                aria-label="Fullscreen preview"
                className="inline-flex h-8 items-center gap-1.5 border border-[#E6E6E1] bg-white px-3 text-xs font-medium text-[#0E0E0D] transition-colors hover:border-[#0E0E0D] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>Fullscreen</span>
              </button>
            </div>
          </div>

          {/* Interactive High-DPI Canvas Stage */}
          <div
            onWheel={handleStageWheel}
            className="relative flex min-h-[420px] flex-1 items-center justify-center overflow-hidden border border-[#E6E6E1] bg-[#EFEFEA] p-4 lg:min-h-[540px]"
          >
            {!roomImg ? (
              <div className="max-w-sm text-center space-y-2 px-4">
                <p
                  style={{ fontFamily: "var(--font-display)" }}
                  className="text-2xl font-medium text-[#0E0E0D]"
                >
                  Architectural Wall Stage
                </p>
                <p className="text-xs leading-relaxed text-[#6B6B66]">
                  Upload a room photograph and your artwork on the left—or
                  select Blank Wall / Framed Wall—then click Generate Image.
                </p>
              </div>
            ) : (
              <div className="relative flex max-h-[68vh] w-full items-center justify-center">
                <canvas
                  ref={stageCanvasRef}
                  onPointerDown={handleCanvasPointerDown}
                  onPointerMove={handleCanvasPointerMove}
                  onPointerUp={handleCanvasPointerUp}
                  onPointerCancel={handleCanvasPointerUp}
                  style={
                    hasGenerated && stageZoom > 1
                      ? {
                          transform: `translate3d(${stagePan.x}px, ${stagePan.y}px, 0) scale(${stageZoom})`,
                          transformOrigin: "center center",
                        }
                      : undefined
                  }
                  className={`block h-auto w-auto max-h-[68vh] max-w-full touch-none select-none shadow-[0_8px_30px_rgba(14,14,13,0.08)] transition-transform duration-75 ease-out ${
                    hasGenerated
                      ? isDraggingFrame || isPanningStage
                        ? "cursor-grabbing"
                        : isHoveringFrame
                          ? "cursor-move"
                          : stageZoom > 1
                            ? "cursor-grab"
                            : "cursor-default"
                      : "cursor-default"
                  }`}
                />
                {isAnalyzing ? (
                  <div className="absolute inset-0 flex items-center justify-center bg-white/65 backdrop-blur-[2px]">
                    <div className="border border-[#E6E6E1] bg-white px-5 py-3 text-xs font-medium tracking-wide text-[#0E0E0D]">
                      Analyzing wall perspective & lighting…
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* Post-Generation Request Changes Chat (Directly Below Canvas) */}
          {hasGenerated ? (
            <div className="mt-4 border border-[#E6E6E1] bg-white p-4">
              {chatHistory.length > 0 ? (
                <div className="mb-3 max-h-44 space-y-2 overflow-y-auto border-b border-[#E6E6E1] pb-3">
                  {chatHistory.map((entry) => (
                    <div
                      key={entry.id}
                      className={`flex items-start justify-between gap-4 text-xs ${
                        entry.undone ? "opacity-50" : ""
                      }`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-medium text-[#0E0E0D]">
                          “{entry.userMessage}”
                        </p>
                        <p className="text-[#5A5A55]">
                          {entry.undone
                            ? "Reverted this change."
                            : entry.confirmation}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleUndoEdit(entry.id)}
                        disabled={entry.undone}
                        className="inline-flex h-7 shrink-0 items-center gap-1 border border-[#E6E6E1] px-2.5 text-[11px] font-medium text-[#0E0E0D] transition-colors hover:border-[#0E0E0D] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap"
                      >
                        <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                        <span>{entry.undone ? "Undone" : "Undo"}</span>
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}

              <form
                onSubmit={handleSendChat}
                className="flex items-center gap-2"
              >
                <input
                  type="text"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  disabled={isSendingChat}
                  placeholder='Request changes (e.g., "Move frame slightly left", "Dark charcoal wall", "Make lighting warmer")'
                  className="h-10 min-w-0 flex-1 border border-[#E6E6E1] bg-[#FAF9F6] px-3 text-xs text-[#0E0E0D] placeholder:text-[#8A8A82] focus:border-[#0E0E0D] focus:bg-white focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!chatInput.trim() || isSendingChat}
                  className="inline-flex h-10 shrink-0 items-center gap-1.5 bg-[#0E0E0D] px-4 text-xs font-medium text-white transition-colors hover:bg-[#2A2A27] disabled:cursor-not-allowed disabled:bg-[#D5D5CF] whitespace-nowrap"
                >
                  <Send className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{isSendingChat ? "Applying…" : "Send"}</span>
                </button>
              </form>
            </div>
          ) : null}
        </section>
      </main>

      {/* Fullscreen Preview Overlay */}
      {isFullscreen && fullscreenUrl ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Fullscreen visualization preview"
          onWheel={handleStageWheel}
          className="fixed inset-0 z-50 flex items-center justify-center overflow-hidden bg-[#0E0E0D]/95 p-6"
          onClick={() => setIsFullscreen(false)}
        >
          {hasGenerated ? (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute top-5 left-5 z-10 inline-flex h-10 items-center border border-white/20 bg-black/50 text-white"
            >
              <button
                type="button"
                onClick={() => stepStageZoom(-0.25)}
                disabled={stageZoom <= 1}
                aria-label="Zoom out image"
                className="flex h-full w-9 items-center justify-center border-r border-white/20 transition-colors hover:bg-white/15 disabled:opacity-35"
              >
                <ZoomOut className="h-4 w-4" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                onClick={resetStageZoom}
                disabled={stageZoom <= 1}
                className="h-full px-3 font-mono text-xs tabular-nums transition-colors hover:bg-white/15"
              >
                {Math.round(stageZoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => stepStageZoom(0.25)}
                disabled={stageZoom >= 4}
                aria-label="Zoom in image (Ctrl + =)"
                className="flex h-full w-9 items-center justify-center border-l border-white/20 transition-colors hover:bg-white/15 disabled:opacity-35"
              >
                <ZoomIn className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => setIsFullscreen(false)}
            aria-label="Close fullscreen preview"
            className="absolute top-5 right-5 z-10 flex h-10 w-10 items-center justify-center border border-white/20 bg-black/40 text-white transition-colors hover:bg-white hover:text-[#0E0E0D]"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
          <img
            src={fullscreenUrl}
            alt="Atelier Frame fullscreen preview"
            style={
              hasGenerated && stageZoom > 1
                ? {
                    transform: `translate3d(${stagePan.x}px, ${stagePan.y}px, 0) scale(${stageZoom})`,
                    transformOrigin: "center center",
                  }
                : undefined
            }
            className="max-h-[92vh] max-w-[94vw] object-contain transition-transform duration-75 ease-out"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      ) : null}
    </div>
  );
}
