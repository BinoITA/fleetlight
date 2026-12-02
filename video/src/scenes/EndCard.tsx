import { interpolate, useCurrentFrame } from "remotion";
import { C, MONO_STYLE, SANS } from "../theme";

export const END_FRAMES = 90;

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

/** Scene 9: the name, how to try it, and how the video was made. */
export const EndCard: React.FC = () => {
  const f = useCurrentFrame();
  const show = (from: number) => ({
    opacity: interpolate(f, [from, from + 16], [0, 1], clamp),
    transform: `translateY(${interpolate(f, [from, from + 20], [12, 0], clamp)}px)`,
  });
  return (
    <div style={{ position: "absolute", left: 200, top: 300, fontFamily: SANS }}>
      <div style={{ ...show(0), fontSize: 120, fontWeight: 700, letterSpacing: -3.5, color: C.ink, lineHeight: 1 }}>
        Fleetlight
      </div>
      <div style={{ ...show(8), marginTop: 22, fontSize: 40, fontWeight: 500, color: C.label }}>
        Self-hosted. MIT licensed.
      </div>
      <div style={{ ...show(18), marginTop: 64, display: "flex", alignItems: "center", gap: 22 }}>
        <span style={{ fontSize: 32, fontWeight: 500, color: C.label }}>Try it from a checkout:</span>
        <span
          style={{
            ...MONO_STYLE,
            fontSize: 32,
            color: C.ink,
            background: C.card,
            border: `1px solid ${C.border}`,
            borderRadius: 10,
            padding: "10px 20px",
          }}
        >
          pnpm install &amp;&amp; pnpm demo
        </span>
      </div>
      <div style={{ ...show(30), marginTop: 150, fontSize: 30, fontWeight: 500, color: C.hint }}>
        Made with Remotion and Claude Code
      </div>
    </div>
  );
};
