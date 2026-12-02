import { Img, useCurrentFrame } from "remotion";
import { cameraAt, type Keyframe } from "../lib/camera";
import { SCREENS, screenSrc, type ScreenName } from "../theme";
import { BROWSER_BAR, BrowserFrame } from "./BrowserFrame";

/**
 * A screenshot in a browser window, framed by a camera that follows `keys`.
 * Children are positioned in screenshot fractions (see Callout) and move with it.
 */
export const Screen: React.FC<{
  name: ScreenName;
  keys: Keyframe[];
  box: { x: number; y: number; w: number; h: number };
  children?: React.ReactNode;
}> = ({ name, keys, box, children }) => {
  const frame = useCurrentFrame();
  const cam = cameraAt(frame, keys);
  const img = SCREENS[name];
  const vw = box.w;
  const vh = box.h - BROWSER_BAR;

  // Displayed size: zoom 1 fits the screenshot's width to the view.
  const w = vw * cam.zoom;
  const h = (w * img.h) / img.w;
  // Put (x, y) at the centre, then clamp so no empty edge shows.
  const clamp = (v: number, size: number, view: number) =>
    size <= view ? (view - size) / 2 : Math.min(0, Math.max(view - size, v));
  const left = clamp(vw / 2 - cam.x * w, w, vw);
  const top = clamp(vh / 2 - cam.y * h, h, vh);

  return (
    <BrowserFrame box={box} url={`127.0.0.1:3030${img.path}`}>
      <div style={{ position: "absolute", left, top, width: w, height: h }}>
        <Img src={screenSrc(name)} style={{ width: "100%", height: "100%", display: "block" }} />
        {children}
      </div>
    </BrowserFrame>
  );
};
