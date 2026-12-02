// The agent's single-instance pidfile lock (index.ts) yields only to a live
// pid whose command line is an agent: after a reboot the OS can hand the
// recorded pid to an unrelated process. Only agent entry points count, so a
// recycled pid now held by the dashboard (whose install path also says
// Fleetlight) or by `tail -f …/agent.log` does not keep the agent down.
const AGENT_COMMANDS: RegExp[] = [
  // The bundle, as install.sh's wrapper runs it: <node> …/agent.mjs. The path
  // may hold spaces (macOS: ~/Library/Application Support/Fleetlight).
  /^\S*node\s.*[\/\s]agent\.mjs(\s|$)/,
  // The wrapper itself, for the instant before it execs node.
  /(^|[\/\s])fleetlight-agent(\s|$)/,
  // Development: tsx running the agent's src/index.ts.
  /tsx.*\bsrc[\/]index\.ts(\s|$)/,
  /\bagent[\/]src[\/]index\.ts(\s|$)/,
];

export function looksLikeAgentCommand(cmdline: string): boolean {
  const cmd = cmdline.trim();
  return AGENT_COMMANDS.some(re => re.test(cmd));
}
