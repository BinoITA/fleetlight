import { Freeze, interpolate, useCurrentFrame } from "remotion";
import { CodeLine } from "../components/Code";
import { Caption } from "../components/Overlays";
import { SCENE_FILE, SCENE_SOURCE } from "../generated/sceneSource";
import { activeKeyframe, cameraAt } from "../lib/camera";
import { timelineLines } from "../lib/code";
import { C, MONO_STYLE, SANS, WIDTH } from "../theme";
import { OVERVIEW_FRAMES, Overview, TIMELINE } from "./Overview";

export const CODE_FRAMES = 240;

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
const PANEL = { x: 80, y: 48, w: 1100, h: 830 };
const FONT = 22;
const LINE_H = Math.round(FONT * 1.55);
const HEADER = 52;
const ROWS = Math.floor((PANEL.h - HEADER - 24) / LINE_H);
const PREVIEW = { x: 1230, y: 96, w: 610 };
const PREVIEW_SCALE = PREVIEW.w / WIDTH;

const lines = SCENE_SOURCE ? SCENE_SOURCE.replace(/\n$/, "").split("\n") : ["// Overview.tsx was not found"];
const starts = timelineLines(SCENE_SOURCE);
const arrayEnd = lines.findIndex((l, i) => i > (starts[0] ?? 0) && /^\s*\];/.test(l));
const blockOf = (i: number): [number, number] => [starts[i], (i + 1 < starts.length ? starts[i + 1] : arrayEnd) - 1];
const scrollFor = (i: number) => Math.max(0, Math.min(lines.length - ROWS, (starts[i] ?? 0) - 6));
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);

/**
 * Scene 8: the source of scene 2 next to scene 2 replaying. The highlighted
 * entry is TIMELINE[activeKeyframe(replay frame)], the same call that moves
 * the replay's camera and picks its caption.
 */
export const CodeReveal: React.FC = () => {
  const frame = useCurrentFrame();
  const replay = Math.round(interpolate(frame, [20, 226], [0, OVERVIEW_FRAMES - 1], clamp));
  const active = activeKeyframe(replay, TIMELINE);
  const cam = cameraAt(replay, TIMELINE);

  // Scroll to the active entry, easing over 12 replay frames after it starts.
  const sinceStart = replay - TIMELINE[active].at;
  const p = easeOut(Math.min(1, Math.max(0, sinceStart / 12)));
  const from = scrollFor(Math.max(0, active - 1));
  const to = scrollFor(active);
  const scroll = active === 0 ? to : from + (to - from) * p;

  const [hiStart, hiEnd] = starts.length ? blockOf(active) : [-1, -1];
  const enter = interpolate(frame, [0, 18], [0, 1], clamp);

  return (
    <>
      {/* The source */}
      <div
        style={{
          position: "absolute",
          left: PANEL.x,
          top: PANEL.y,
          width: PANEL.w,
          height: PANEL.h,
          background: C.card,
          border: `1px solid ${C.border}`,
          borderRadius: 14,
          boxShadow: "0 18px 50px rgba(26,26,26,0.08)",
          overflow: "hidden",
          opacity: enter,
        }}
      >
        <div
          style={{
            height: HEADER,
            display: "flex",
            alignItems: "center",
            padding: "0 24px",
            borderBottom: `1px solid ${C.borderLight}`,
            background: "#FAFAFA",
            fontFamily: SANS,
            fontSize: 18,
            fontWeight: 500,
            color: C.label,
          }}
        >
          {SCENE_FILE}
        </div>
        <div style={{ position: "absolute", top: HEADER + 12, left: 0, right: 0, bottom: 0, overflow: "hidden" }}>
          <div style={{ transform: `translateY(${-scroll * LINE_H}px)` }}>
            {lines.map((l, i) => {
              const hi = i >= hiStart && i <= hiEnd;
              return (
                <div
                  key={i}
                  style={{
                    display: "flex",
                    height: LINE_H,
                    alignItems: "center",
                    ...MONO_STYLE,
                    fontSize: FONT,
                    whiteSpace: "pre",
                    background: hi ? C.accentSoft : "transparent",
                    boxShadow: hi ? `inset 4px 0 0 ${C.accent}` : "none",
                  }}
                >
                  <span style={{ width: 56, textAlign: "right", paddingRight: 18, color: "#B8B8B8", flexShrink: 0 }}>
                    {i + 1}
                  </span>
                  <CodeLine text={l} />
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* The same scene, replaying */}
      <div style={{ position: "absolute", left: PREVIEW.x, top: PREVIEW.y, width: PREVIEW.w, opacity: enter }}>
        <div style={{ fontFamily: SANS, fontSize: 20, fontWeight: 600, color: C.label, marginBottom: 12 }}>
          Scene 2, rendered from that file
        </div>
        <div
          style={{
            width: PREVIEW.w,
            height: (PREVIEW.w * 9) / 16,
            borderRadius: 12,
            overflow: "hidden",
            border: `1px solid ${C.border}`,
            boxShadow: "0 18px 50px rgba(26,26,26,0.10)",
            position: "relative",
            background: C.page,
          }}
        >
          <div style={{ width: 1920, height: 1080, transform: `scale(${PREVIEW_SCALE})`, transformOrigin: "0 0", position: "relative" }}>
            <Freeze frame={replay}>
              <Overview />
            </Freeze>
          </div>
        </div>

        {/* Timeline: a tick per keyframe, the playhead at the replay frame */}
        <div style={{ position: "relative", height: 34, marginTop: 26 }}>
          <div style={{ position: "absolute", top: 15, left: 0, right: 0, height: 4, borderRadius: 2, background: C.border }} />
          <div
            style={{
              position: "absolute",
              top: 15,
              left: 0,
              width: `${(replay / (OVERVIEW_FRAMES - 1)) * 100}%`,
              height: 4,
              borderRadius: 2,
              background: C.accent,
            }}
          />
          {TIMELINE.map((k, i) => (
            <span
              key={i}
              style={{
                position: "absolute",
                top: 7,
                left: `calc(${(k.at / (OVERVIEW_FRAMES - 1)) * 100}% - 10px)`,
                width: 20,
                height: 20,
                borderRadius: 10,
                background: i === active ? C.accent : C.card,
                border: `3px solid ${i <= active ? C.accent : "#CFCFCF"}`,
              }}
            />
          ))}
        </div>

        <div style={{ ...MONO_STYLE, fontSize: 22, color: C.ink, marginTop: 22, lineHeight: 1.7 }}>
          <div>
            <span style={{ color: C.hint }}>frame </span>
            {String(replay).padStart(3, " ")} / {OVERVIEW_FRAMES}
          </div>
          <div>
            <span style={{ color: C.accent }}>TIMELINE[{active}]</span>
            <span style={{ color: C.hint }}> active</span>
          </div>
          <div>
            <span style={{ color: C.hint }}>camera </span>x {cam.x.toFixed(2)} y {cam.y.toFixed(2)} zoom {cam.zoom.toFixed(2)}
          </div>
        </div>
      </div>

      <Caption
        text="This video is code: React components rendered with Remotion, written with Claude Code."
        from={10}
        to={CODE_FRAMES}
        width={1760}
      />
    </>
  );
};
