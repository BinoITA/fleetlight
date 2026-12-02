import { Composition } from "remotion";
import { Fleetlight, FLEETLIGHT_FRAMES } from "./Fleetlight";

export const RemotionRoot: React.FC = () => (
  <Composition
    id="Fleetlight"
    component={Fleetlight}
    durationInFrames={FLEETLIGHT_FRAMES}
    fps={30}
    width={1920}
    height={1080}
  />
);
