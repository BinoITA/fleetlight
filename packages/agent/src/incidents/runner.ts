import { randomUUID } from 'crypto';
import type { IncidentRun } from '@fleetlight/shared';
import type { Exec } from './exec.js';
import { displayCommand, type Recipe, type VerifySpec } from './recipes.js';
import type { VerifyResult } from './verify.js';

const MAX_RUNS = 20;
const MAX_STEP_OUTPUT = 4_000;
// pm2 and friends colour their output; the dashboard shows it as plain text.
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

export interface StartFixArgs {
  incidentKey: string;
  recipe: Recipe;
  password?: string;
  requestedBy?: string;
  onFinish?: (run: IncidentRun) => void;
}

// One fix at a time per agent: two recipes interleaving (pm2 kill while
// another app restarts) is never what anyone wants. The scan loop also pauses
// while `busy`, so no pm2 command runs between `pm2 kill` and the kickstart.
export class FixRunner {
  private runs: IncidentRun[] = [];
  private activeId: string | null = null;

  constructor(
    private readonly exec: Exec,
    private readonly verify: (spec: VerifySpec) => Promise<VerifyResult>,
    private readonly clock: () => number = Date.now,
  ) {}

  get busy(): boolean { return this.activeId !== null; }

  list(): IncidentRun[] { return this.runs.map(r => structuredClone(r)); }

  get(runId: string): IncidentRun | undefined {
    const r = this.runs.find(x => x.runId === runId);
    return r ? structuredClone(r) : undefined;
  }

  start(args: StartFixArgs): { run: IncidentRun; done: Promise<IncidentRun> } | { error: 'busy' } {
    if (this.activeId) return { error: 'busy' };
    const run: IncidentRun = {
      runId: randomUUID(),
      incidentKey: args.incidentKey,
      fixId: args.recipe.fixId,
      ...(args.requestedBy ? { requestedBy: args.requestedBy } : {}),
      status: 'running',
      startedAt: new Date(this.clock()).toISOString(),
      steps: args.recipe.steps.map(s => ({ label: s.label, command: displayCommand(s), ok: null })),
    };
    this.runs.unshift(run);
    if (this.runs.length > MAX_RUNS) this.runs.length = MAX_RUNS;
    this.activeId = run.runId;
    const done = this.execute(run, args).finally(() => { this.activeId = null; });
    return { run: structuredClone(run), done };
  }

  private async execute(run: IncidentRun, args: StartFixArgs): Promise<IncidentRun> {
    const redact = (s: string) => (args.password ? s.split(args.password).join('[REDACTED]') : s);
    try {
      for (let i = 0; i < args.recipe.steps.length; i++) {
        const step = args.recipe.steps[i];
        const res = await this.exec(step.argv, {
          timeoutMs: step.timeoutMs,
          ...(step.env ? { env: step.env } : {}),
          ...(step.detached ? { detached: true } : {}),
          ...(step.password ? { stdin: `${args.password ?? ''}\n` } : {}),
        });
        const ok = res.code === 0 && !res.timedOut;
        const output = redact([res.stdout.trim(), res.stderr.trim(), res.error ?? '', res.timedOut ? `timed out after ${step.timeoutMs} ms` : ''].filter(Boolean).join('\n')).replace(ANSI_RE, '');
        run.steps[i] = { ...run.steps[i], ok, output: output.length > MAX_STEP_OUTPUT ? output.slice(-MAX_STEP_OUTPUT) : output, durationMs: res.durationMs };
        if (!ok) { run.status = 'failed'; return this.finish(run, args); }
      }
      const v = await this.verify(args.recipe.verify);
      run.verify = { ok: v.ok, details: v.details.map(redact) };
      run.status = v.ok ? 'succeeded' : 'verify-failed';
    } catch (err) {
      run.status = 'failed';
      run.verify = { ok: false, details: [redact((err as Error).message)] };
    }
    return this.finish(run, args);
  }

  private finish(run: IncidentRun, args: StartFixArgs): IncidentRun {
    run.finishedAt = new Date(this.clock()).toISOString();
    try { args.onFinish?.(structuredClone(run)); } catch { /* a listener must not break the run */ }
    return structuredClone(run);
  }
}
