import { interpolate, interpolateColors, useCurrentFrame } from "remotion";
import { C, SANS } from "../theme";

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

/** Scene 1: the name, the promise, and four machines reporting in; the last one starts to lag. */
export const Title: React.FC = () => {
  const f = useCurrentFrame();
  const rise = (from: number) => ({
    opacity: interpolate(f, [from, from + 18], [0, 1], clamp),
    transform: `translateY(${interpolate(f, [from, from + 22], [16, 0], clamp)}px)`,
  });

  return (
    <div style={{ position: "absolute", left: 200, top: 330, fontFamily: SANS }}>
      <div style={{ display: "flex", gap: 18, marginBottom: 34 }}>
        {[0, 1, 2, 3].map((i) => {
          const on = 16 + i * 9;
          let color = interpolateColors(f, [on, on + 8], ["#D9D9D9", C.okDot]);
          let ring = 0;
          if (i === 3) {
            color = interpolateColors(f, [on, on + 8, 72, 80], ["#D9D9D9", C.okDot, C.okDot, C.warn]);
            ring = interpolate(f, [78, 100], [0, 1], clamp);
          }
          return (
            <span
              key={i}
              style={{
                width: 22,
                height: 22,
                borderRadius: 11,
                background: color,
                boxShadow: ring > 0 ? `0 0 0 ${4 + ring * 10}px rgba(217,119,6,${0.28 * (1 - ring * 0.6)})` : "none",
              }}
            />
          );
        })}
      </div>
      <div style={{ ...rise(6), fontSize: 136, fontWeight: 700, letterSpacing: -4, color: C.ink, lineHeight: 1 }}>
        Fleetlight
      </div>
      <div style={{ ...rise(26), marginTop: 30, fontSize: 46, fontWeight: 500, letterSpacing: -0.6, color: C.label }}>
        See every AI model server on your own machines.
      </div>
    </div>
  );
};
