import { AbsoluteFill, Series } from "remotion";
import { SceneFade } from "./components/Overlays";
import { CodeReveal, CODE_FRAMES } from "./scenes/CodeReveal";
import { EndCard, END_FRAMES } from "./scenes/EndCard";
import { Gateway, GATEWAY_FRAMES } from "./scenes/Gateway";
import { Incidents, INCIDENTS_FRAMES } from "./scenes/Incidents";
import { Install, INSTALL_FRAMES } from "./scenes/Install";
import { Machine, MACHINE_FRAMES } from "./scenes/Machine";
import { Overview, OVERVIEW_FRAMES } from "./scenes/Overview";
import { Scale, SCALE_FRAMES } from "./scenes/Scale";
import { Title } from "./scenes/Title";
import { C } from "./theme";

// The nine scenes, in story order. Each fades in from the page colour and out again.
export const SCENES = [
  { name: "Title", frames: 120, Component: Title, fadeIn: 0 },
  { name: "Overview", frames: OVERVIEW_FRAMES, Component: Overview },
  { name: "Scale", frames: SCALE_FRAMES, Component: Scale },
  { name: "Machine", frames: MACHINE_FRAMES, Component: Machine },
  { name: "Incidents", frames: INCIDENTS_FRAMES, Component: Incidents },
  { name: "Gateway", frames: GATEWAY_FRAMES, Component: Gateway },
  { name: "Install", frames: INSTALL_FRAMES, Component: Install },
  { name: "CodeReveal", frames: CODE_FRAMES, Component: CodeReveal },
  { name: "EndCard", frames: END_FRAMES, Component: EndCard, fadeOut: 0 },
] as const;

export const FLEETLIGHT_FRAMES = SCENES.reduce((sum, s) => sum + s.frames, 0);

export const Fleetlight: React.FC = () => (
  <AbsoluteFill style={{ backgroundColor: C.page }}>
    <Series>
      {SCENES.map(({ name, frames, Component, ...fade }) => (
        <Series.Sequence key={name} name={name} durationInFrames={frames}>
          <SceneFade duration={frames} {...fade}>
            <Component />
          </SceneFade>
        </Series.Sequence>
      ))}
    </Series>
  </AbsoluteFill>
);
