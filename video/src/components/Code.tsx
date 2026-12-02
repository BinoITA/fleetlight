import { useCurrentFrame } from "remotion";
import { tokenize } from "../lib/code";
import { C, CODE, MONO_STYLE, SANS } from "../theme";

/** Characters of `lines` revealed so far, typing from `from` at `cps` chars per frame. */
const typed = (lines: string[], frame: number, from: number, cps: number): string[] => {
  let budget = Math.max(0, Math.floor((frame - from) * cps));
  const out: string[] = [];
  for (const line of lines) {
    if (budget <= 0) break;
    out.push(line.slice(0, budget));
    budget -= line.length + 1;
  }
  return out;
};

const Line: React.FC<{ text: string; dark?: boolean }> = ({ text, dark }) => (
  <>
    {tokenize(text).map((t, i) => (
      <span key={i} style={{ color: dark ? DARK[t.kind] : CODE[t.kind] }}>
        {t.text}
      </span>
    ))}
  </>
);

const DARK = {
  plain: "#EDEDED",
  keyword: "oklch(0.78 0.13 277)",
  string: "#86EFAC",
  number: "#FCD34D",
  comment: "#9A9A9A",
  punct: "#BDBDBD",
} as const;

/** A light code card that types its text in. */
export const CodeCard: React.FC<{
  title: string;
  lines: string[];
  from: number;
  cps?: number;
  box: { x: number; y: number; w: number; h?: number };
  fontSize?: number;
}> = ({ title, lines, from, cps = 2.2, box, fontSize = 24 }) => {
  const frame = useCurrentFrame();
  const shown = typed(lines, frame, from, cps);
  const typing = shown.length > 0 && shown.join("\n").length < lines.join("\n").length;
  return (
    <div
      style={{
        position: "absolute",
        left: box.x,
        top: box.y,
        width: box.w,
        height: box.h,
        background: C.card,
        border: `1px solid ${C.border}`,
        borderRadius: 14,
        boxShadow: "0 18px 50px rgba(26,26,26,0.08)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          padding: "14px 24px",
          borderBottom: `1px solid ${C.borderLight}`,
          fontFamily: SANS,
          fontSize: 18,
          fontWeight: 500,
          color: C.label,
          background: "#FAFAFA",
        }}
      >
        {title}
      </div>
      <pre style={{ margin: 0, padding: "22px 26px", ...MONO_STYLE, fontSize, lineHeight: 1.55, whiteSpace: "pre" }}>
        {shown.map((l, i) => (
          <div key={i}>
            {l === "" ? "\u00a0" : <Line text={l} />}
            {typing && i === shown.length - 1 ? <Caret /> : null}
          </div>
        ))}
      </pre>
    </div>
  );
};

const Caret: React.FC<{ dark?: boolean }> = ({ dark }) => (
  <span
    style={{
      display: "inline-block",
      width: "0.55em",
      height: "1.05em",
      marginLeft: 2,
      verticalAlign: "-0.15em",
      background: dark ? "#EDEDED" : C.accent,
    }}
  />
);

export type TerminalStep = { cmd?: string; out?: string };

/** A dark terminal: each step types a command, then prints its output at once. */
export const Terminal: React.FC<{
  steps: TerminalStep[];
  from: number;
  box: { x: number; y: number; w: number; h: number };
  cps?: number;
  pause?: number;
  fontSize?: number;
}> = ({ steps, from, box, cps = 1.6, pause = 10, fontSize = 24 }) => {
  const frame = useCurrentFrame();
  let t = from;
  const rows: React.ReactNode[] = [];
  let caretShown = false;
  steps.forEach((s, i) => {
    if (s.cmd !== undefined) {
      const n = Math.max(0, Math.min(s.cmd.length, Math.floor((frame - t) * cps)));
      if (frame >= t) {
        const done = n >= s.cmd.length;
        rows.push(
          <div key={`c${i}`}>
            <span style={{ color: "oklch(0.78 0.13 277)" }}>$ </span>
            <Line text={s.cmd.slice(0, n)} dark />
            {!done ? <Caret dark /> : null}
          </div>,
        );
        if (!done) caretShown = true;
      }
      t += Math.ceil(s.cmd.length / cps) + pause;
    }
    if (s.out !== undefined && frame >= t && !caretShown) {
      rows.push(
        <div key={`o${i}`} style={{ color: "#BDBDBD", whiteSpace: "pre" }}>
          {s.out}
        </div>,
      );
      t += pause;
    }
  });
  return (
    <div
      style={{
        position: "absolute",
        left: box.x,
        top: box.y,
        width: box.w,
        height: box.h,
        background: "#1A1A1A",
        borderRadius: 14,
        boxShadow: "0 18px 50px rgba(26,26,26,0.18)",
        overflow: "hidden",
      }}
    >
      <div style={{ display: "flex", gap: 8, padding: "16px 20px" }}>
        {[0, 1, 2].map((i) => (
          <span key={i} style={{ width: 12, height: 12, borderRadius: 6, background: "#3A3A3A" }} />
        ))}
      </div>
      <pre style={{ margin: 0, padding: "6px 28px 24px", ...MONO_STYLE, fontSize, lineHeight: 1.6, color: "#EDEDED" }}>
        {rows}
      </pre>
    </div>
  );
};

export { Line as CodeLine };
