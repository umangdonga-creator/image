export type RatioMode = "3:4" | "4:3";

export type MatColor = "white" | "black";

export type CameraDistance = "close-up" | "medium" | "wide-angle";

export type WallScenario = "existing-frame" | "blank-wall";

export interface BoundingBox1000 {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface Point1000 {
  x: number;
  y: number;
}

export interface LightingParams {
  lightSourceAngleDeg: number;
  warmth: number;
  ambientBrightness: number;
  ambientContrast: number;
  shadowSoftness: number;
  shadowIntensity: number;
  glassReflection: number;
}

export interface WallPaintAdjustment {
  targetHex: string;
  strength: number;
  brightnessScale: number;
}

export interface RoomAnalysis {
  scenario: WallScenario;
  existingFrameBox: BoundingBox1000 | null;
  targetCenter: Point1000;
  wallPolygon: Point1000[];
  wallSeedPoints: Point1000[];
  perspectiveYaw: number;
  perspectivePitch: number;
  rotationDeg: number;
  wallWidthInches: number;
  cameraDistance: CameraDistance;
  lighting: LightingParams;
  wallSurfaceNote: string;
  lightSourceDescription?: string;
  surroundingsDescription?: string;
}

export interface FrameSettings {
  ratio: RatioMode;
  sizeIndex: number;
  frameThicknessInches: number;
  matWidthInches: number;
  matColor: MatColor;
  zoomPercent: number;
  offsetX: number;
  offsetY: number;
  perspectiveYaw: number;
  perspectivePitch: number;
  rotationDeg: number;
  lighting: LightingParams;
  inpaintPadExpand: number;
  wallPaint: WallPaintAdjustment | null;
  frameColorHex: string | null;
}

export interface SizePreset {
  label: string;
  widthInches: number;
  heightInches: number;
}

export const PORTRAIT_PRESETS: SizePreset[] = [
  { label: '9 × 12"', widthInches: 9, heightInches: 12 },
  { label: '12 × 16"', widthInches: 12, heightInches: 16 },
  { label: '18 × 24"', widthInches: 18, heightInches: 24 },
  { label: '24 × 32"', widthInches: 24, heightInches: 32 },
];

export const LANDSCAPE_PRESETS: SizePreset[] = [
  { label: '12 × 9"', widthInches: 12, heightInches: 9 },
  { label: '16 × 12"', widthInches: 16, heightInches: 12 },
  { label: '24 × 18"', widthInches: 24, heightInches: 18 },
  { label: '32 × 24"', widthInches: 32, heightInches: 24 },
];

export interface ChatEditEntry {
  id: string;
  userMessage: string;
  confirmation: string;
  previousSettings: FrameSettings;
  undone: boolean;
}
