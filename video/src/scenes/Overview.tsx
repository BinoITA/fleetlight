import { Callout, Caption } from "../components/Overlays";
import { Screen } from "../components/Screen";
import { captionSpans, type Keyframe } from "../lib/camera";
import { C, STAGE } from "../theme";

// Scene 2: the whole fleet at a glance. One TIMELINE drives the
// camera and the captions: `at` is the frame, x and y the point to
// look at (0 to 1 across the screenshot), zoom 1 the full width.
export const TIMELINE: Keyframe[] = [
  { at: 0, x: 0.5, y: 0.3, zoom: 1, caption:
    "Every machine and model on one screen: GPU boxes and Macs." },
  { at: 60, x: 0.5, y: 0.3, zoom: 1 },
  { at: 125, x: 0.88, y: 0.3, zoom: 2.2, caption:
    "Lagging metrics show before a machine goes dark." },
  { at: 180, x: 0.88, y: 0.3, zoom: 2.2 },
  { at: 245, x: 0.8, y: 0.9, zoom: 1.8 },
];

export const OVERVIEW_FRAMES = 270;

export const Overview: React.FC = () => (
  <>
    <Screen name="overview" keys={TIMELINE} box={STAGE}>
      {/* old-box: its tile, then the "lagging" badge on its card */}
      <Callout x={0.787} y={0.27} w={0.195} h={0.066}
        from={130} to={210} color={C.warn} />
      <Callout x={0.915} y={0.816} w={0.056} h={0.034}
        from={232} to={270} color={C.warn} />
    </Screen>
    {captionSpans(TIMELINE, OVERVIEW_FRAMES).map((c) => (
      <Caption key={c.from} {...c} />
    ))}
  </>
);
