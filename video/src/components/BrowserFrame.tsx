import { C, SANS } from "../theme";

const BAR = 44;

/** A quiet browser window: three dots, an address pill and the page below. */
export const BrowserFrame: React.FC<{
  box: { x: number; y: number; w: number; h: number };
  url: string;
  children: React.ReactNode;
}> = ({ box, url, children }) => (
  <div
    style={{
      position: "absolute",
      left: box.x,
      top: box.y,
      width: box.w,
      height: box.h,
      borderRadius: 14,
      overflow: "hidden",
      background: C.card,
      border: `1px solid ${C.border}`,
      boxShadow: "0 1px 2px rgba(26,26,26,0.04), 0 18px 50px rgba(26,26,26,0.10)",
    }}
  >
    <div
      style={{
        height: BAR,
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "0 18px",
        borderBottom: `1px solid ${C.borderLight}`,
        background: "#FAFAFA",
      }}
    >
      {["#E5E5E5", "#E5E5E5", "#E5E5E5"].map((c, i) => (
        <span key={i} style={{ width: 12, height: 12, borderRadius: 6, background: c }} />
      ))}
      <div
        style={{
          marginLeft: 18,
          padding: "5px 14px",
          borderRadius: 8,
          background: "#F0F0F0",
          color: C.label,
          fontFamily: SANS,
          fontSize: 16,
          letterSpacing: 0.1,
        }}
      >
        {url}
      </div>
    </div>
    <div style={{ position: "absolute", top: BAR, left: 0, right: 0, bottom: 0, overflow: "hidden" }}>
      {children}
    </div>
  </div>
);

export const BROWSER_BAR = BAR;
