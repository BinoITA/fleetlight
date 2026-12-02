// `pnpm demo`: the dashboard with simulated machines, no GPUs needed.
//
//   pnpm demo                 # http://127.0.0.1:3030, password: demo, four machines
//   pnpm demo --machines 25   # a larger fleet (1 to 40 machines)
//   pnpm demo --port 3040     # another dashboard port
//   pnpm demo --rebuild       # build even if the current build looks fresh
//
// It builds the dashboard once if there is no current build, starts the
// production front server with throwaway secrets and a temporary database,
// then runs the simulator (fake agents on 127.0.0.1:3101 upwards, one per
// machine) and seeds gateway traffic. Ctrl-C stops everything and deletes the
// temporary folder.
//
// DEMO_MODE=1 only adds the "the password is demo" hint to the login page;
// authentication is the same as in production.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFleet } from './fleet.js';
import { startSimulator } from './simulator.js';
import { startSeed } from './seed.js';
import {
  ArgError, USAGE, buildProblems, createShutdown, demoAppVersion, fleetSummary, hashPassword, parseArgs, portBusy, repoLayout, secret,
  type DemoParts,
} from './launch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const LAYOUT = repoLayout(ROOT);
const SERVER = path.join(LAYOUT.standalone, 'server.mjs');
const HOST = '127.0.0.1';
const PASSWORD = 'demo';

function fail(message: string): never {
  console.error(`\n${message}\n`);
  process.exit(1);
}

function ensureBuild(force: boolean): void {
  const problems = force ? ['--rebuild was given'] : buildProblems(LAYOUT);
  if (problems.length === 0) {
    console.log('[demo] Using the current dashboard build.');
    return;
  }
  console.log(`[demo] Building the dashboard (${problems.join('; ')}). This takes a minute or two, once.`);
  // Stamp the build like the installer does, so the sidebar shows the version, not "dev".
  const env = { ...process.env, NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION || demoAppVersion(ROOT) };
  const r = spawnSync('pnpm', ['build'], { cwd: ROOT, stdio: 'inherit', env });
  if (r.error) fail(`Could not run \`pnpm build\`: ${r.error.message}`);
  if (r.status !== 0) fail('`pnpm build` failed; see the output above.');
  const left = buildProblems(LAYOUT);
  if (left.length) fail(`The build finished but still looks unusable: ${left.join('; ')}.`);
}

// ---- the dashboard process ----

async function waitForHealth(url: string, child: ChildProcess, logs: () => string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`The dashboard exited during startup (${child.exitCode ?? child.signalCode}). Its output:\n${logs()}`);
    }
    try {
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) });
      await res.body?.cancel();
      if (res.status === 200) return;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`The dashboard did not answer ${url}/api/health within 60 s. Its output:\n${logs()}`);
    await new Promise(r => setTimeout(r, 250));
  }
}

async function main(): Promise<void> {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof ArgError) fail(err.message);
    throw err;
  }
  if (args.help) { console.log(USAGE); return; }
  const { port, rebuild } = args;
  const fleet = buildFleet(args.machines);

  // Ports first: fail before a long build, not after it.
  if (await portBusy(port, HOST)) {
    fail(`Port ${port} is already in use on ${HOST} (another dashboard?). Stop that process, or pick another port: pnpm demo --port ${port + 10}`);
  }
  for (const m of fleet) {
    if (await portBusy(m.agentPort, HOST)) {
      fail(`Port ${m.agentPort} is already in use on ${HOST}; the demo's fake agent for ${m.id} needs it. Is another demo still running?`);
    }
  }

  ensureBuild(rebuild);

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'fleetlight-demo-'));
  const fleetSecret = secret();
  const apiKey = `fl_${secret()}`;
  const url = `http://${HOST}:${port}`;

  // Filled in as each part starts; the shutdown reads them when it runs.
  const parts: DemoParts = { seed: null, sim: null, child: null };
  const stopper = createShutdown({ parts, tmpDir: tmp, exit: code => process.exit(code) });
  const shutdown = stopper.shutdown;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => { void shutdown(0); });
  process.on('uncaughtException', err => { console.error(err); void shutdown(1); });
  process.on('unhandledRejection', err => { console.error(err); void shutdown(1); });

  try {
    const env: NodeJS.ProcessEnv = {
      // Only what the server needs: nothing from the caller's shell leaks in
      // (a PUBLIC_URL or BRAND_CONFIG there would change the demo).
      PATH: process.env.PATH ?? '',
      HOME: tmp,
      ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
      NODE_ENV: 'production',
      HOST,
      PORT: String(port),
      DB_PATH: path.join(tmp, 'demo.db'),
      DEMO_MODE: '1',
      ADMIN_PASSWORD_HASH: await hashPassword(PASSWORD),
      SESSION_SECRET: secret(),
      FLEET_SECRET: fleetSecret,
      API_KEY: apiKey,
    };
    console.log(`[demo] Starting the dashboard on ${url} (database in ${tmp}).`);
    let output = '';
    const keep = (d: Buffer) => { output = (output + d.toString()).slice(-8_000); };
    const child: ChildProcess = spawn(process.execPath, [SERVER], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
    parts.child = child;
    child.stdout?.on('data', keep);
    child.stderr?.on('data', (d: Buffer) => { keep(d); if (!stopper.started) process.stderr.write(`[dashboard] ${d}`); });
    child.on('exit', (code, signal) => {
      if (!stopper.started) void shutdown(1, `The dashboard exited (${code ?? signal}). Its last output:\n${output}`);
    });
    await waitForHealth(url, child, () => output);

    parts.sim = await startSimulator({ dashboardUrl: url, fleetSecret, host: HOST, machines: fleet });
    parts.seed = startSeed({ baseUrl: url, apiKey, servedModels: fleet.flatMap(m => m.instances.flatMap(i => i.modelNames)) });

    console.log([
      '',
      'Fleetlight demo is running.',
      `  Open      ${url}`,
      `  password: ${PASSWORD}`,
      `  Demo API key (valid until you stop the demo): ${apiKey}`,
      '            for /v1/chat/completions and /v1/models, as "Authorization: Bearer <key>"',
      '',
      ...fleetSummary(fleet),
      fleet.length >= 4
        ? 'About 200 gateway requests arrive in the first minute, then light traffic.'
        : 'Gateway requests for the models these machines serve arrive in the first minute, then light traffic.',
      '',
      'Press Ctrl-C to stop. The temporary database and secrets are deleted on exit.',
      '',
    ].join('\n'));
  } catch (err) {
    await shutdown(1, err instanceof Error ? err.message : String(err));
  }
}

void main();
