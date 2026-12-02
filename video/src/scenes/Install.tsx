import { CodeCard, Terminal } from "../components/Code";
import { Caption } from "../components/Overlays";

export const INSTALL_FRAMES = 210;

// Scene 7: the README's commands, with the demo's real output, and a brand file
// with fields from examples/brand.json.
export const Install: React.FC = () => (
  <>
    <Terminal
      from={14}
      box={{ x: 80, y: 150, w: 1060, h: 560 }}
      steps={[
        { cmd: "pnpm install", out: "Done in 14s using pnpm v10.32.1" },
        {
          cmd: "pnpm demo",
          out: "Fleetlight demo is running.\n  Open      http://127.0.0.1:3030\n  password: demo",
        },
        { cmd: "./install.sh dashboard --public-url http://dashboard.local:3030" },
      ]}
    />
    <CodeCard
      title="brand.json"
      from={70}
      cps={1.6}
      box={{ x: 1190, y: 150, w: 650 }}
      lines={["{", '  "name": "Fleet Console",', '  "accent": "#0f766e",', '  "mcpName": "fleet"', "}"]}
    />
    <Caption text="One-command install on macOS and Linux. Your name, logo and colours." from={8} to={INSTALL_FRAMES} />
  </>
);
