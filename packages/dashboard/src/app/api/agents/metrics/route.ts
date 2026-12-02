import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';
import { AgentMetricsPushSchema } from '@fleetlight/shared';
import type { Incident, IncidentRun } from '@fleetlight/shared';
import { ingestAgentIncidents, setFixState, upsertIncidentRuns } from '@/lib/incidents/store';
import { notifyFixFinished } from '@/lib/incidents/notify';
import { precheckAgentToken, requireAgent } from '@/lib/auth/agentToken';
import { AGENT_METRICS_MAX_BYTES, readJsonBody } from '@/lib/readJsonBody';

export async function POST(req: NextRequest) {
  try {
    // Before reading anything: a token of the wrong shape is refused, and the
    // body is capped at 8 MB (pushes carry the model and disk-scan lists).
    const malformed = precheckAgentToken(req);
    if (malformed) return malformed;
    const read = await readJsonBody(req, AGENT_METRICS_MAX_BYTES);
    if (!read.ok) return read.response;
    const body = read.value as { machineId?: unknown } | null;
    // Checked before the schema, so an unauthenticated caller learns nothing
    // about the payload shape, and bound to the body's machine id.
    const denied = requireAgent(req, typeof body?.machineId === 'string' ? body.machineId : '');
    if (denied) return denied;
    const parsed = AgentMetricsPushSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.message }, { status: 400 });
    }

    const { machineId, metrics, backends, models, runningInstances, incidents, incidentRuns, fixesEnabled } = parsed.data;
    const db = getDb();
    const now = new Date().toISOString();

    // Events queued during the transaction, flushed AFTER commit so a logEvent
    // failure can't poison the metrics write. Declared in outer scope so the
    // flush loop after `apply()` can see it.
    const queuedEvents: Array<Parameters<typeof logEvent>[0]> = [];

    // All writes for one push must commit atomically — otherwise two concurrent pushes
    // can interleave the stale-model DELETE with another push's INSERT (dropping live
    // models), and a mid-loop crash leaves backends/models inconsistent.
    const apply = db.transaction(() => {
      // Bump heartbeat — used to distinguish "agent silent" from "host unreachable" later.
      db.prepare('UPDATE machines SET last_heartbeat_at = ? WHERE id = ?').run(now, machineId);

      // Insert metrics
      db.prepare(`
        INSERT INTO metrics (machine_id, cpu_percent, gpu_percent, ram_used_gb, ram_total_gb, disk_used_gb, disk_total_gb, gpu_temp_c, cpu_temp_c, net_in_bytes, net_out_bytes, gpu_mem_used_gb, gpu_mem_total_gb)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        machineId,
        metrics.cpuPercent,
        metrics.gpuPercent,
        metrics.ramUsedGb,
        metrics.ramTotalGb,
        metrics.diskUsedGb,
        metrics.diskTotalGb,
        metrics.gpuTempC,
        metrics.cpuTempC,
        metrics.netInBytes,
        metrics.netOutBytes,
        metrics.gpuMemUsedGb ?? null,
        metrics.gpuMemTotalGb ?? null,
      );

      // Upsert backends — only run the content UPDATE branch when port/status
      // actually changed (saves write churn). last_seen is touched separately
      // (mirrors upsertModel + touchLastSeen) so the stale-row cleanup sweep
      // doesn't delete a healthy backend just because its port/status never
      // changes — that bug left stale ollama rows sitting at the old last_seen
      // forever, blocking cleanupStaleBackends with the FK on models.backend_id.
      const upsertBackend = db.prepare(`
        INSERT INTO backends (machine_id, type, port, status, last_seen)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(machine_id, type) DO UPDATE SET
          port = excluded.port,
          status = excluded.status,
          last_seen = excluded.last_seen
        WHERE
          COALESCE(backends.port,0)   != COALESCE(excluded.port,0)   OR
          COALESCE(backends.status,'') != COALESCE(excluded.status,'')
      `);
      const touchBackend = db.prepare(
        'UPDATE backends SET last_seen = ? WHERE machine_id = ? AND type = ?'
      );

      for (const backend of backends) {
        upsertBackend.run(machineId, backend.type, backend.port, backend.status, now);
        touchBackend.run(now, machineId, backend.type);
      }

      // Look up backend row IDs by type for this machine — needed to link each model to its source backend
      const backendIdByType = new Map<string, number>();
      const backendRows = db.prepare(
        'SELECT id, type FROM backends WHERE machine_id = ?',
      ).all(machineId) as { id: number; type: string }[];
      for (const row of backendRows) {
        backendIdByType.set(row.type, row.id);
      }

      // Upsert models — UPDATE branch is gated on content change to avoid 100s of pointless writes per push.
      // last_seen is touched separately below so the stale-cleanup sweep doesn't delete healthy rows.
      const upsertModel = db.prepare(`
        INSERT INTO models (machine_id, name, display_name, type, size, quantization, backend_id, status, source, file_size_bytes, path, mmproj_path, last_seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(machine_id, name) DO UPDATE SET
          display_name = excluded.display_name,
          type = excluded.type,
          size = excluded.size,
          quantization = excluded.quantization,
          backend_id = excluded.backend_id,
          status = excluded.status,
          source = excluded.source,
          file_size_bytes = excluded.file_size_bytes,
          path = excluded.path,
          mmproj_path = excluded.mmproj_path,
          last_seen = excluded.last_seen
        WHERE
          COALESCE(models.display_name,'')     != COALESCE(excluded.display_name,'')     OR
          COALESCE(models.type,'')             != COALESCE(excluded.type,'')             OR
          COALESCE(models.size,'')             != COALESCE(excluded.size,'')             OR
          COALESCE(models.quantization,'')     != COALESCE(excluded.quantization,'')     OR
          COALESCE(models.backend_id,0)        != COALESCE(excluded.backend_id,0)        OR
          COALESCE(models.status,'')           != COALESCE(excluded.status,'')           OR
          COALESCE(models.source,'')           != COALESCE(excluded.source,'')           OR
          COALESCE(models.file_size_bytes,0)   != COALESCE(excluded.file_size_bytes,0)   OR
          COALESCE(models.path,'')             != COALESCE(excluded.path,'')             OR
          COALESCE(models.mmproj_path,'')      != COALESCE(excluded.mmproj_path,'')
      `);
      // Touches last_seen unconditionally for every model in this push. Without this, the
      // gated UPDATE above leaves last_seen frozen on unchanged rows, and the periodic
      // cleanupStaleModels sweep (120s threshold) ends up deleting healthy models on
      // a 60s cadence — manifesting as "the Models page keeps flickering" / "the
      // Machines panel can't finish loading".
      const touchLastSeen = db.prepare(
        'UPDATE models SET last_seen = ? WHERE machine_id = ? AND name = ?',
      );

      for (const model of models) {
        const modelWithBackend = model as typeof model & { backend?: string };
        const backendId = modelWithBackend.backend
          ? backendIdByType.get(modelWithBackend.backend) ?? null
          : null;

        const modelAny = model as typeof model & {
          source?: string;
          fileSizeBytes?: number;
          path?: string;
          mmprojPath?: string;
        };
        upsertModel.run(
          machineId,
          model.name,
          model.displayName || null,
          model.type,
          model.size || null,
          model.quantization || null,
          backendId,
          model.status,
          modelAny.source || null,
          modelAny.fileSizeBytes || null,
          modelAny.path || null,
          modelAny.mmprojPath || null,
          now,
        );
        touchLastSeen.run(now, machineId, model.name);
      }

      // Stale-model cleanup is handled by the periodic sweep in lib/db.ts (cleanupStaleModels).
      // Per-push DELETE was flapping models on transient backend probe failures.

      // Running inference endpoints. Optional in the schema for back-compat with
      // older agents that don't emit this field yet.
      //
      // Event lifecycle (events.ts table is the audit log surface):
      //   - First time we see (machine, port)        → model_instance_started
      //   - Existing row missing from current push    → mark gone_at + model_instance_stopped
      //   - Was gone, now back                        → clear gone_at + model_instance_restarted
      // queuedEvents is declared in outer scope and flushed after the
      // transaction commits — see comment by its declaration.
      if (runningInstances) {
        // Snapshot pre-push state so we can diff: which rows existed and what
        // their gone_at flag was. We read this BEFORE the upserts so the diff
        // is against last cycle, not the side-effects of this cycle.
        const existingRows = db.prepare(
          'SELECT port, gone_at FROM model_instances WHERE machine_id = ?'
        ).all(machineId) as { port: number; gone_at: string | null }[];
        const existingByPort = new Map<number, { gone_at: string | null }>();
        for (const row of existingRows) existingByPort.set(row.port, { gone_at: row.gone_at });

        const incomingPorts = new Set(runningInstances.map(i => i.port));
        // Content-gated upsert keyed by (machine_id, port). first_seen is set on
        // insert only; last_seen always touched so the periodic cleanup leaves
        // healthy rows alone. Same pattern as the models upsert above.
        const upsertInstance = db.prepare(`
          INSERT INTO model_instances (
            machine_id, port, backend, pid, endpoint, model_names, loaded_model_names,
            context_length, ram_mb, gpu_mb, started_at,
            detection_method, supervisor, cmdline, first_seen, last_seen
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(machine_id, port) DO UPDATE SET
            backend = excluded.backend,
            pid = excluded.pid,
            endpoint = excluded.endpoint,
            model_names = excluded.model_names,
            loaded_model_names = excluded.loaded_model_names,
            context_length = excluded.context_length,
            ram_mb = excluded.ram_mb,
            gpu_mb = excluded.gpu_mb,
            started_at = excluded.started_at,
            detection_method = excluded.detection_method,
            supervisor = excluded.supervisor,
            cmdline = excluded.cmdline,
            last_seen = excluded.last_seen
          WHERE
            COALESCE(model_instances.backend,'')              != COALESCE(excluded.backend,'')              OR
            COALESCE(model_instances.pid,0)                   != COALESCE(excluded.pid,0)                   OR
            COALESCE(model_instances.endpoint,'')             != COALESCE(excluded.endpoint,'')             OR
            COALESCE(model_instances.model_names,'')          != COALESCE(excluded.model_names,'')          OR
            COALESCE(model_instances.loaded_model_names,'')   != COALESCE(excluded.loaded_model_names,'')   OR
            COALESCE(model_instances.context_length,0)        != COALESCE(excluded.context_length,0)        OR
            COALESCE(model_instances.ram_mb,0)                != COALESCE(excluded.ram_mb,0)                OR
            COALESCE(model_instances.gpu_mb,0)                != COALESCE(excluded.gpu_mb,0)                OR
            COALESCE(model_instances.started_at,'')           != COALESCE(excluded.started_at,'')           OR
            COALESCE(model_instances.detection_method,'')     != COALESCE(excluded.detection_method,'')     OR
            COALESCE(model_instances.supervisor,'')           != COALESCE(excluded.supervisor,'')           OR
            COALESCE(model_instances.cmdline,'')              != COALESCE(excluded.cmdline,'')
        `);
        const touchInstance = db.prepare(
          'UPDATE model_instances SET last_seen = ? WHERE machine_id = ? AND port = ?'
        );

        // Clear gone_at on rows that are back; capture which ones transitioned
        // so we can emit model_instance_restarted events for the recovery.
        const clearGoneAt = db.prepare(
          'UPDATE model_instances SET gone_at = NULL WHERE machine_id = ? AND port = ? AND gone_at IS NOT NULL'
        );

        for (const inst of runningInstances) {
          const prior = existingByPort.get(inst.port);
          const isNew = prior === undefined;
          const wasGone = !isNew && prior.gone_at !== null;

          upsertInstance.run(
            machineId,
            inst.port,
            inst.backend,
            inst.pid ?? null,
            inst.endpoint,
            JSON.stringify(inst.modelNames),
            inst.loadedModelNames ? JSON.stringify(inst.loadedModelNames) : null,
            inst.contextLength ?? null,
            inst.ramMb ?? null,
            inst.gpuMb ?? null,
            inst.startedAt ?? null,
            inst.detectionMethod,
            inst.supervisor ?? null,
            inst.cmdline ?? null,
            now,  // first_seen — only used on insert (NOT in the UPDATE branch)
            now,  // last_seen
          );
          touchInstance.run(now, machineId, inst.port);
          if (wasGone) clearGoneAt.run(machineId, inst.port);

          const eventPayload = {
            port: inst.port,
            backend: inst.backend,
            pid: inst.pid,
            modelNames: inst.modelNames,
            endpoint: inst.endpoint,
          };
          if (isNew) {
            queuedEvents.push({
              kind: 'model_instance_started', machineId, target: String(inst.port),
              ok: true, payload: eventPayload,
            });
          } else if (wasGone) {
            queuedEvents.push({
              kind: 'model_instance_restarted', machineId, target: String(inst.port),
              ok: true, payload: eventPayload,
            });
          }
        }

        // Find rows that existed before but are missing from this push, AND
        // haven't already been marked gone. Each such row gets gone_at set +
        // a model_instance_stopped event logged exactly once per disappearance.
        const markGone = db.prepare(
          'UPDATE model_instances SET gone_at = ? WHERE machine_id = ? AND port = ? AND gone_at IS NULL'
        );
        const lookupForEvent = db.prepare(
          'SELECT port, backend, pid, model_names, endpoint FROM model_instances WHERE machine_id = ? AND port = ?'
        );
        for (const [port, prior] of existingByPort.entries()) {
          if (incomingPorts.has(port)) continue;
          if (prior.gone_at !== null) continue;  // already marked + already logged
          markGone.run(now, machineId, port);
          const row = lookupForEvent.get(machineId, port) as
            | { port: number; backend: string; pid: number | null; model_names: string; endpoint: string }
            | undefined;
          if (row) {
            let modelNames: unknown = undefined;
            try { modelNames = JSON.parse(row.model_names); } catch { /* leave undefined */ }
            queuedEvents.push({
              kind: 'model_instance_stopped', machineId, target: String(port),
              ok: true,
              payload: {
                port: row.port,
                backend: row.backend,
                pid: row.pid ?? undefined,
                endpoint: row.endpoint,
                modelNames,
              },
            });
          }
        }
      }
    });
    apply();
    // Flush events outside the transaction — see comment above.
    for (const e of queuedEvents) {
      try { logEvent(e); } catch { /* logEvent is best-effort */ }
    }

    // Incident playbooks. Absent = an older agent: leave its
    // stored incidents alone. Failures here must never fail the metrics push.
    try {
      if (incidents) ingestAgentIncidents(db, machineId, incidents as Incident[], now);
      if (incidentRuns) for (const run of upsertIncidentRuns(db, machineId, incidentRuns as IncidentRun[])) notifyFixFinished(db, machineId, run);
      if (fixesEnabled) setFixState(db, machineId, fixesEnabled);
    } catch (err) {
      console.error('[api/agents/metrics] incidents:', err);
    }

    return NextResponse.json({ status: 'ok' });
  } catch (err) {
    console.error('[api/agents/metrics] failed:', err);
    return NextResponse.json({ error: 'Failed to process metrics' }, { status: 500 });
  }
}
