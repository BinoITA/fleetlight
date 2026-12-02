import { Callout, Caption } from "../components/Overlays";
import { Screen } from "../components/Screen";
import type { Keyframe } from "../lib/camera";
import { STAGE } from "../theme";

export const SCALE_FRAMES = 210;

// Scene 3: 25 machines. Start on the whole page, then the "Needs attention" list, then the tiles.
const KEYS: Keyframe[] = [
  { at: 0, x: 0.5, y: 0.2, zoom: 1 },
  { at: 45, x: 0.5, y: 0.2, zoom: 1 },
  { at: 105, x: 0.355, y: 0.28, zoom: 1.9 },
  { at: 150, x: 0.355, y: 0.28, zoom: 1.9 },
  { at: 205, x: 0.75, y: 0.36, zoom: 1.5 },
];

export const Scale: React.FC = () => (
  <>
    <Screen name="overview-large" keys={KEYS} box={STAGE}>
      <Callout x={0.204} y={0.213} w={0.303} h={0.137} from={108} to={160} />
    </Screen>
    <Caption text="From a few machines to a full fleet: what needs attention comes first." from={8} to={SCALE_FRAMES} />
  </>
);
