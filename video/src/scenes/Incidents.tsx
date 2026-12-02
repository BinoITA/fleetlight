import { Callout, Caption } from "../components/Overlays";
import { Screen } from "../components/Screen";
import type { Keyframe } from "../lib/camera";
import { C, STAGE } from "../theme";

export const INCIDENTS_FRAMES = 210;

// Scene 5: a crash loop with its evidence; the demo agent is in observe mode, so fixes are off.
const KEYS: Keyframe[] = [
  { at: 0, x: 0.5, y: 0.3, zoom: 1 },
  { at: 30, x: 0.5, y: 0.3, zoom: 1 },
  { at: 75, x: 0.585, y: 0.29, zoom: 1.25 },
  { at: 125, x: 0.585, y: 0.29, zoom: 1.25 },
  { at: 170, x: 0.5, y: 0.41, zoom: 1.6 },
];

export const Incidents: React.FC = () => (
  <>
    <Screen name="incidents" keys={KEYS} box={STAGE}>
      <Callout x={0.2} y={0.128} w={0.768} h={0.329} from={72} to={128} color={C.err} />
      <Callout x={0.212} y={0.388} w={0.585} h={0.058} from={172} to={INCIDENTS_FRAMES} />
    </Screen>
    <Caption text="Recognises common failures and shows the evidence." from={8} to={128} />
    <Caption
      text="Fixes stay off until you enable them, and nothing runs until you confirm."
      from={128}
      to={INCIDENTS_FRAMES}
      width={1760}
    />
  </>
);
