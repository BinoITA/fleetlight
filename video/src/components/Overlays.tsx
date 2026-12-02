import { interpolate, useCurrentFrame } from "remotion";
import { C, CAPTION_Y, SANS, STAGE } from "../theme";

const fade = (frame: number, from: number, to: number, len = 14) =>
  interpolate(frame, [from, from + len, to - len, to], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

/**
 * The line of text under the stage. Shows from `from` to `to` (scene frames),
 * fading and rising in, fading out.
 */
export const Caption: React.FC<{
  text: string;
  from: number;
  to: number;
  y?: number;
  x?: number;
  width?: number;
}> = ({ text, from, to, y = CAPTION_Y, x = STAGE.x, width = 1500 }) => {
  const frame = useCurrentFrame();
  const o = fade(frame, from, to);
  const rise = interpolate(frame, [from, from + 18], [12, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return (
    <div
      style={{
        position: "absolute",
        left: x,
        top: y,
        maxWidth: width,
        opacity: o,
        transform: `translateY(${rise}px)`,
        fontFamily: SANS,
        fontSize: 40,
        fontWeight: 600,
        lineHeight: 1.25,
        letterSpacing: -0.4,
        color: C.ink,
      }}
    >
      {text}
    </div>
  );
};

/** An outline around part of a screenshot, in fractions of it; lives inside <Screen>. */
export const Callout: React.FC<{
  x: number;
  y: number;
  w: number;
  h: number;
  from: number;
  to: number;
  color?: string;
}> = ({ x, y, w, h, from, to, color = C.accent }) => {
  const frame = useCurrentFrame();
  const o = fade(frame, from, to, 10);
  const grow = interpolate(frame, [from, from + 14], [10, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return (
    <div
      style={{
        position: "absolute",
        left: `calc(${x * 100}% - ${grow}px)`,
        top: `calc(${y * 100}% - ${grow}px)`,
        width: `calc(${w * 100}% + ${grow * 2}px)`,
        height: `calc(${h * 100}% + ${grow * 2}px)`,
        border: `4px solid ${color}`,
        borderRadius: 14,
        opacity: o,
        boxShadow: `0 0 0 8px ${color === C.accent ? C.accentSoft : "rgba(217,119,6,0.14)"}`,
      }}
    />
  );
};

/** Fades a whole scene in from the page colour and back out. */
export const SceneFade: React.FC<{ duration: number; children: React.ReactNode; fadeIn?: number; fadeOut?: number }> = ({
  duration,
  children,
  fadeIn = 12,
  fadeOut = 12,
}) => {
  const frame = useCurrentFrame();
  const o = interpolate(
    frame,
    [0, Math.max(1, fadeIn), duration - Math.max(1, fadeOut), duration],
    [fadeIn ? 0 : 1, 1, 1, fadeOut ? 0 : 1],
    { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
  );
  return <div style={{ position: "absolute", inset: 0, opacity: o, background: C.page }}>{children}</div>;
};
