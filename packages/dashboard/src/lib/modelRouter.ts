// Model-name → instance routing for the /v1/* gateway.
//
// The gateway lets internal apps reference models by name without knowing
// which machine or port serves them today. This module is the single source
// of truth for that lookup: it reads the live `model_instances` table and
// resolves a requested model name to a concrete (machine, port, backend).
//
// Matching priority (handles common naming conventions across backends):
//   1. EXACT — `model_names` JSON array contains the requested name literally.
//   2. TAG-PREFIX — any entry starts with `${name}:` (ollama style: "llama3"
//      should match "llama3:latest"; same rule as agent's chat.matchesName()).
//   3. HF-BASENAME — any entry's last `/`-separated segment equals the name
//      (so "Llama-3-8B" matches "meta-llama/Llama-3-8B").
//
// When multiple instances match: prefer the one with the most-recent last_seen
// (deterministic; surfaces newly-launched endpoints over stale ones). Ties go
// to the alphabetically lowest machine_id so results are reproducible.
//
// `gone_at IS NULL` is always applied — we never route to a tombstoned row.

import { getDb } from './db';

export interface InstanceRow {
  machineId: string;
  machineName: string;
  machineIp: string;        // LAN IP — always present
  machineVpnIp?: string;    // WG/VPN IP — present when the agent advertised one
  agentPort: number;        // the agent's HTTP port (machines.port — 3001 by default)
  port: number;             // the backend's port on the agent host
  backend: string;
  modelNames: string[];     // every model name the backend advertised
  lastSeen: string;
  firstSeen: string;
}

// Preferred IP for dashboard → agent traffic. We default to the VPN IP when
// the agent registered one because a LAN's ARP cache can occasionally
// wedge between hosts on the same subnet (observed: one Mac → another
// returning EHOSTUNREACH from node fetch despite curl working). A VPN keeps
// peer routing warm and avoids the ARP path entirely.
export function preferredAgentHost(row: InstanceRow): string {
  return row.machineVpnIp || row.machineIp;
}

interface RawRow {
  machine_id: string;
  machine_name: string;
  machine_ip: string;
  machine_vpn_ip: string | null;
  agent_port: number;
  port: number;
  backend: string;
  model_names: string;
  last_seen: string;
  first_seen: string;
}

function parseNames(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function toRow(r: RawRow): InstanceRow {
  return {
    machineId: r.machine_id,
    machineName: r.machine_name,
    machineIp: r.machine_ip,
    machineVpnIp: r.machine_vpn_ip ?? undefined,
    agentPort: r.agent_port,
    port: r.port,
    backend: r.backend,
    modelNames: parseNames(r.model_names),
    lastSeen: r.last_seen,
    firstSeen: r.first_seen,
  };
}

function loadLiveInstances(): InstanceRow[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      mi.machine_id, mi.port, mi.backend, mi.model_names,
      mi.first_seen, mi.last_seen,
      ma.name AS machine_name, ma.ip AS machine_ip, ma.vpn_ip AS machine_vpn_ip,
      ma.port AS agent_port
    FROM model_instances mi
    JOIN machines ma ON ma.id = mi.machine_id
    WHERE mi.gone_at IS NULL
    ORDER BY datetime(mi.last_seen) DESC, mi.machine_id ASC
  `).all() as RawRow[];
  return rows.map(toRow);
}

// Find the instance serving `name`. See file header for match rules.
export function findInstanceForModel(name: string): InstanceRow | null {
  if (!name) return null;
  const instances = loadLiveInstances();

  for (const inst of instances) {
    if (inst.modelNames.includes(name)) return inst;
  }
  // Tag-prefix match: mirror chat.ts::matchesName() which accepts both
  // `name:tag` (ollama style) and `name@version` (HF revision pin) so a
  // request that works against the agent's internal chat router also works
  // through the gateway.
  const tagPrefix = name + ':';
  const versionPrefix = name + '@';
  for (const inst of instances) {
    if (inst.modelNames.some(n => n.startsWith(tagPrefix) || n.startsWith(versionPrefix))) return inst;
  }
  for (const inst of instances) {
    if (inst.modelNames.some(n => n.split('/').pop() === name)) return inst;
  }
  return null;
}

// Exact-endpoint lookup used when the caller already knows which instance it
// wants (e.g. the Bench button on a specific serving row) — bypasses the
// name-matching rules entirely.
export function findInstanceAt(machineId: string, port: number): InstanceRow | null {
  return loadLiveInstances().find(r => r.machineId === machineId && r.port === port) ?? null;
}

export interface ModelAlias {
  alias: string;
  targetModel: string;
  note?: string;
  createdAt: string;
  updatedAt: string;
}

interface AliasRow {
  alias: string;
  target_model: string;
  note: string | null;
  created_at: string;
  updated_at: string;
}

// Resolve a gateway alias to its concrete model name; returns the input
// unchanged when no alias matches. Exactly one level — the API layer refuses
// alias→alias targets, so no chain-walking (or cycle risk) here. Wrapped in
// try/catch so a missing table on an old DB degrades to a no-op instead of
// 500ing every gateway call.
export function resolveModelAlias(name: string): string {
  if (!name) return name;
  try {
    const row = getDb()
      .prepare('SELECT target_model FROM model_aliases WHERE alias = ?')
      .get(name) as { target_model: string } | undefined;
    return row?.target_model ?? name;
  } catch {
    return name;
  }
}

export function listModelAliases(): ModelAlias[] {
  try {
    const rows = getDb()
      .prepare('SELECT alias, target_model, note, created_at, updated_at FROM model_aliases ORDER BY alias')
      .all() as AliasRow[];
    return rows.map(r => ({
      alias: r.alias,
      targetModel: r.target_model,
      note: r.note ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  } catch {
    return [];
  }
}

export interface ServedModel {
  id: string;                  // the model name as published by the backend
  created: number;             // unix seconds; earliest first_seen across instances
  ownedBy: string;             // comma-separated machine names serving it
  backends: string[];          // distinct backend types serving it
}

// Aggregated catalog used by GET /v1/models. Dedupes model names across hosts
// and reports the earliest first_seen as `created` (OpenAI clients expect a
// stable per-model timestamp).
export function listAllServedModels(): ServedModel[] {
  const instances = loadLiveInstances();
  const byName = new Map<string, { firstSeen: number; machines: Set<string>; backends: Set<string> }>();
  for (const inst of instances) {
    const fs = Date.parse(inst.firstSeen) || Date.now();
    for (const name of inst.modelNames) {
      const entry = byName.get(name);
      if (entry) {
        entry.firstSeen = Math.min(entry.firstSeen, fs);
        entry.machines.add(inst.machineName);
        entry.backends.add(inst.backend);
      } else {
        byName.set(name, {
          firstSeen: fs,
          machines: new Set([inst.machineName]),
          backends: new Set([inst.backend]),
        });
      }
    }
  }
  return Array.from(byName.entries())
    .map(([id, e]) => ({
      id,
      created: Math.floor(e.firstSeen / 1000),
      ownedBy: Array.from(e.machines).join(', '),
      backends: Array.from(e.backends),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}
