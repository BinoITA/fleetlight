#!/usr/bin/env node
// Prints the agent token for one machine id. Run it on the dashboard host:
//
//   node scripts/print-agent-token.mjs gpu-box-1 --env-file /path/to/dashboard.env
//
// FLEET_SECRET comes from the dashboard env file given with --env-file, or
// else from the environment (when the dashboard's environment is already
// loaded). The file wins when both are there: it is the explicit choice. It is
// never taken from the command line, where `ps` and shell history would keep
// it.
//
// Then set AGENT_TOKEN to the output on that machine's agent (environment, or
// "agentToken" in ~/.config/fleetlight/agent.json). The derivation matches
// packages/dashboard/src/lib/auth/agentToken.ts:
// base64url(HMAC-SHA256(FLEET_SECRET, "agent:" + machineId)).
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

const USAGE = [
  'Usage: node scripts/print-agent-token.mjs <machine-id> [--env-file <path>]',
  'FLEET_SECRET is read from the dashboard env file given with --env-file, or else from the environment.',
].join('\n');

function fail(message) {
  console.error(`${message}\n${USAGE}`);
  process.exit(1);
}

// KEY=value lines, as written by the installer, read the way a shell,
// systemd's EnvironmentFile and dotenv agree on:
//   - "export KEY=value" is accepted; blank lines and "# ..." lines are skipped;
//   - the LAST assignment of the key wins;
//   - an unquoted value ends at whitespace followed by "#" (inline comment);
//   - a value in single or double quotes is taken as is, up to the closing
//     quote, and anything after it is ignored. (No escape sequences: the
//     secrets are base64url.)
function parseValue(raw) {
  const v = raw.trim();
  if (v.startsWith('"') || v.startsWith("'")) {
    const end = v.indexOf(v[0], 1);
    return end === -1 ? v.slice(1) : v.slice(1, end);
  }
  return v.replace(/\s+#.*$/, '');
}

function readEnvFile(file, key) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    fail(`Cannot read ${file}: ${err.code ?? err.message}.`);
  }
  let value;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m && m[1] === key) value = parseValue(m[2]);
  }
  return value;
}

const args = process.argv.slice(2);
let envFile;
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--env-file') {
    envFile = args[++i];
    if (!envFile) fail('--env-file needs a path.');
  } else if (args[i] === '-h' || args[i] === '--help') {
    console.log(USAGE);
    process.exit(0);
  } else {
    positional.push(args[i]);
  }
}

const machineId = positional[0]?.trim();
if (!machineId || positional.length > 1) fail('Give exactly one machine id.');

let fleetSecret;
if (envFile) {
  fleetSecret = readEnvFile(envFile, 'FLEET_SECRET')?.trim();
  if (!fleetSecret) fail(`${envFile} has no FLEET_SECRET line.`);
  if (process.env.FLEET_SECRET?.trim()) {
    console.error(`Note: FLEET_SECRET from --env-file ${envFile} overrides FLEET_SECRET in the environment.`);
  }
} else {
  fleetSecret = process.env.FLEET_SECRET?.trim();
  if (!fleetSecret) fail('FLEET_SECRET is not in the environment.');
}

process.stdout.write(`${createHmac('sha256', fleetSecret).update(`agent:${machineId}`).digest('base64url')}\n`);
