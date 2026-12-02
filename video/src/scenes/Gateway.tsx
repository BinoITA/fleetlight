import { CodeCard } from "../components/Code";
import { Caption } from "../components/Overlays";
import { Screen } from "../components/Screen";
import type { Keyframe } from "../lib/camera";

export const GATEWAY_FRAMES = 210;

// Scene 6: gateway traffic on the left; on the right, a request to the gateway and the
// README's command for adding the MCP server to Claude Code.
const KEYS: Keyframe[] = [
  { at: 0, x: 0.5, y: 0.2, zoom: 1.2 },
  { at: 25, x: 0.5, y: 0.2, zoom: 1.2 },
  { at: 75, x: 0.78, y: 0.16, zoom: 1.9 },
  { at: 120, x: 0.78, y: 0.16, zoom: 1.9 },
  { at: 190, x: 0.45, y: 0.8, zoom: 2.1 },
];

const LINES = [
  "curl -s http://dashboard.local:3030/v1/chat/completions \\",
  '  -H "Authorization: Bearer $API_KEY" \\',
  `  -d '{"model": "llama3.2:3b",`,
  `       "messages": [{"role": "user",`,
  `                     "content": "Hello"}]}'`,
  "",
  "# Add the MCP server to Claude Code",
  "claude mcp add --transport http fleetlight \\",
  "  http://dashboard.local:3030/api/mcp \\",
  '  --header "Authorization: Bearer <API_KEY>"',
];

export const Gateway: React.FC = () => (
  <>
    <Screen name="analytics" keys={KEYS} box={{ x: 80, y: 48, w: 980, h: 830 }} />
    <CodeCard title="Any OpenAI client, or an MCP client" lines={LINES} from={20} cps={3.2} fontSize={22} box={{ x: 1010, y: 170, w: 860 }} />
    <Caption text="One OpenAI-compatible gateway and an MCP server in front of every model." from={8} to={GATEWAY_FRAMES} width={1760} />
  </>
);
