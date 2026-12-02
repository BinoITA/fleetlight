import { Caption } from "../components/Overlays";
import { Screen } from "../components/Screen";
import type { Keyframe } from "../lib/camera";
import { STAGE } from "../theme";

export const MACHINE_FRAMES = 240;

// Scene 4: one GPU box. The gauges and charts together, then close on Network I/O.
const KEYS: Keyframe[] = [
  { at: 0, x: 0.5, y: 0.3, zoom: 1 },
  { at: 35, x: 0.5, y: 0.3, zoom: 1 },
  { at: 95, x: 0.59, y: 0.36, zoom: 1.3 },
  { at: 150, x: 0.59, y: 0.36, zoom: 1.3 },
  { at: 225, x: 0.79, y: 0.49, zoom: 1.9 },
];

export const Machine: React.FC = () => (
  <>
    <Screen name="machine" keys={KEYS} box={STAGE} />
    <Caption text="GPU, VRAM, CPU, RAM, temperature and disk for every machine." from={8} to={MACHINE_FRAMES} />
  </>
);
