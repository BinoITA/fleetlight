import { loadFont as loadInter } from "@remotion/google-fonts/Inter";
import { loadFont as loadMono } from "@remotion/google-fonts/JetBrainsMono";
import { staticFile } from "remotion";

// Fonts load once, at module level; Remotion waits for them before rendering.
export const SANS = loadInter("normal", { weights: ["400", "500", "600", "700"], subsets: ["latin"] }).fontFamily;
export const MONO = loadMono("normal", { weights: ["400", "500"], subsets: ["latin"] }).fontFamily;
// No ligatures in code: "=>" must stay "=>", as it is in the file.
export const MONO_STYLE = { fontFamily: MONO, fontFeatureSettings: '"calt" 0, "liga" 0' } as const;

// The dashboard's light theme (packages/dashboard/src/app/globals.css).
export const C = {
  page: "#F5F5F5",
  card: "#FFFFFF",
  ink: "#1A1A1A",
  label: "#555555",
  hint: "#888888",
  border: "#E0E0E0",
  borderLight: "#F0F0F0",
  accent: "oklch(0.585 0.233 277)",
  accentSoft: "oklch(0.585 0.233 277 / 0.12)",
  warn: "#D97706",
  err: "#B91C1C",
  ok: "#166534",
  okDot: "#22A55A",
} as const;

// Code colours, kept inside the palette.
export const CODE = {
  plain: C.ink,
  keyword: C.accent,
  string: C.ok,
  number: C.warn,
  comment: C.hint,
  punct: C.label,
  lineNo: "#B8B8B8",
} as const;

export const FPS = 30;
export const WIDTH = 1920;
export const HEIGHT = 1080;

// The standard stage: one big browser window with the caption underneath.
export const STAGE = { x: 80, y: 48, w: 1760, h: 830 } as const;
export const CAPTION_Y = 918;

export type ScreenName = "overview" | "overview-large" | "machine" | "incidents" | "analytics";

// Pixel sizes of docs/screenshots/*.png (1440 px wide pages at 2x; some lose the scrollbar).
export const SCREENS: Record<ScreenName, { w: number; h: number; path: string }> = {
  overview: { w: 2868, h: 1800, path: "/" },
  "overview-large": { w: 2868, h: 3000, path: "/" },
  machine: { w: 2868, h: 1800, path: "/machines/gpu-box-1" },
  incidents: { w: 2880, h: 1800, path: "/incidents" },
  analytics: { w: 2868, h: 1800, path: "/analytics" },
};

export const screenSrc = (name: ScreenName): string => staticFile(`screens/${name}.png`);
