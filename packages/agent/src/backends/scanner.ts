import { readdirSync, statSync, existsSync, readFileSync } from 'fs';
import { join, basename } from 'path';
import { homedir } from 'os';
import type { Model } from '@fleetlight/shared';
import { isVisionModelName } from '@fleetlight/shared';

type ScannedModel = Omit<Model, 'id' | 'machineId' | 'backendId'>;

const MIN_GGUF_SIZE = 100 * 1024 * 1024; // 100MB — skip vocab-only files

const isVisionName = isVisionModelName;

function extractQuantization(filename: string): string | undefined {
  const match = filename.match(/[-_](Q\d[_]?\d?[_]?K?_?[MSL]?|F16|BF16|FP16|NVFP4|IQ\d_\w+)(?:[-_.]|$)/i);
  return match?.[1];
}

function cleanModelName(filename: string): string {
  return filename
    .replace(/\.gguf$/i, '')
    .replace(/[-_](Q\d[_]?\d?[_]?K?_?[MSL]?|F16|BF16|FP16|NVFP4|IQ\d_\w+)$/i, '')
    .replace(/^ggml-/, '');
}

// Return absolute path of the best matching mmproj file for a given model file, or null.
// `candidates` is the dir's mmproj filenames, pre-filtered by the caller from its
// existing readdir (avoids re-listing the directory once per model file).
// Algorithm:
//   1. If a candidate's normalized name contains the model's normalized base name → exact match.
//   2. Else prefer the most generic candidate (shortest name after stripping `mmproj-` prefix and `.gguf`).
//      Generic mmprojs like `mmproj-F16.gguf` are safer than a specific mmproj for a different model.
function findMultimodalProjector(dir: string, modelFileName: string, candidates: string[]): string | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return join(dir, candidates[0]);

  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const modelBase = normalize(cleanModelName(modelFileName));

  // 1. Exact-substring match.
  const exact = candidates.find(c => normalize(c).includes(modelBase));
  if (exact) return join(dir, exact);

  // 2. Generic fallback: shortest candidate name (strips specificity).
  const generic = [...candidates].sort((a, b) => a.length - b.length)[0];
  return join(dir, generic);
}

// =========================
// GGUF Scanner
// =========================

// Default model roots: ~/models and ~/.lmstudio/models (walked here for GGUF
// files and safetensors model dirs), plus the Hugging Face cache
// (~/.cache/huggingface, scanHuggingFaceCache) and Ollama's store
// (~/.ollama/models, scanOllamaCache), which have their own layouts.
// MODEL_SCAN_DIRS adds more walked roots: comma-separated, `~/` expanded.
export function modelScanDirs(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const paths = [
    join(home, 'models'),
    join(home, '.lmstudio', 'models'),
  ];
  const extra = env.MODEL_SCAN_DIRS;
  if (extra) {
    for (const raw of extra.split(',')) {
      const p = raw.trim();
      if (!p) continue;
      paths.push(p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);
    }
  }
  return [...new Set(paths)];
}

function getGgufScanPaths(): string[] {
  return modelScanDirs().filter(p => existsSync(p));
}

// Multi-shard naming: `<base>-<idx>-of-<total>.gguf` (llama.cpp convention).
// llama-server only needs the first shard; it auto-discovers the rest in the same dir.
const SHARD_RE = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/;

function scanGgufDir(dir: string, maxDepth = 3, depth = 0): ScannedModel[] {
  if (depth > maxDepth) return [];
  const results: ScannedModel[] = [];

  type FileInfo = { name: string; size: number; shardIdx?: number; base?: string };

  try {
    const entries = readdirSync(dir, { withFileTypes: true });

    // Recurse into subdirs
    for (const entry of entries) {
      if (entry.isDirectory()) {
        results.push(...scanGgufDir(join(dir, entry.name), maxDepth, depth + 1));
      }
    }

    // mmproj candidates in this dir, from the readdir we already did.
    const mmprojCandidates = entries
      .filter(e => !e.isDirectory() && /^mmproj[-_]/i.test(e.name) && e.name.endsWith('.gguf'))
      .map(e => e.name);

    // Collect candidate files in this dir
    const files: FileInfo[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() || !entry.name.endsWith('.gguf')) continue;
      if (entry.name.startsWith('ggml-vocab-')) continue;
      if (/^mmproj[-_]/i.test(entry.name)) continue;
      try {
        const stat = statSync(join(dir, entry.name));
        const shardMatch = entry.name.match(SHARD_RE);
        // Skip the min-size floor for shard files (shard 00001 is often just metadata, tiny).
        if (!shardMatch && stat.size < MIN_GGUF_SIZE) continue;
        files.push({
          name: entry.name,
          size: stat.size,
          shardIdx: shardMatch ? parseInt(shardMatch[2], 10) : undefined,
          base: shardMatch ? shardMatch[1] : undefined,
        });
      } catch { /* stat failed */ }
    }

    // Group shards by base; unshared files pass through as-is
    const shardGroups = new Map<string, FileInfo[]>();
    const singles: FileInfo[] = [];
    for (const f of files) {
      if (f.base) {
        const arr = shardGroups.get(f.base) ?? [];
        arr.push(f);
        shardGroups.set(f.base, arr);
      } else {
        singles.push(f);
      }
    }

    // Each shard group → one FileInfo (first shard, total size)
    const representatives: FileInfo[] = [...singles];
    for (const [base, shards] of shardGroups) {
      shards.sort((a, b) => (a.shardIdx ?? 0) - (b.shardIdx ?? 0));
      const first = shards[0];
      const totalSize = shards.reduce((s, x) => s + x.size, 0);
      representatives.push({ name: first.name, size: totalSize, base, shardIdx: first.shardIdx });
    }

    // Emit a ScannedModel per representative
    for (const fi of representatives) {
      const fullPath = join(dir, fi.name);
      const modelName = cleanModelName(fi.base ?? fi.name);
      const quant = extractQuantization(fi.name);
      const mmprojPath = findMultimodalProjector(dir, fi.name, mmprojCandidates);
      const isVision = !!mmprojPath || isVisionName(modelName) || isVisionName(fi.name);

      results.push({
        name: `gguf:${modelName}`,
        displayName: modelName,
        type: isVision ? 'vision' : 'text',
        quantization: quant,
        status: 'discovered',
        backend: 'disk',
        source: 'gguf',
        fileSizeBytes: fi.size,
        path: fullPath,
        mmprojPath: mmprojPath ?? undefined,
        lastSeen: new Date().toISOString(),
      });
    }
  } catch {
    // dir read failed — skip
  }

  return results;
}

// =========================
// Local safetensors directory scanner
// =========================
//
// HF-format model folders that live OUTSIDE the huggingface cache: MLX
// conversions and fine-tunes (`mlx_lm.convert`, `mlx_vlm` LoRA fuse), LM
// Studio's MLX downloads, `snapshot_download(local_dir=…)` pulls. Fine-tunes
// dropped directly in $HOME (say, a pair of 30+ GB MLX fine-tune dirs) were
// served but never listed as on-disk models before this scanner.
//
// A model dir = `config.json` next to at least one `*.safetensors`. Bare LoRA
// adapters (adapter_config.json only) are skipped — not launchable standalone.
// Reported as source 'huggingface' with `path` set (rather than a new source
// value) so the dashboard's Zod push schema accepts it unchanged and the HF
// launch flow (vllm/mlx profiles take a path as {model}) just works.

const SKIP_DIR_RE = /^(node_modules|Library|Applications|miniconda\d*|anaconda\d*|venv|\.venv|go|snap|Movies|Music|Pictures|Public|Desktop|Downloads|Documents)$/;

export function scanSafetensorsDirs(roots: string[], maxDepth = 3): ScannedModel[] {
  const out: ScannedModel[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    walkSafetensors(root, maxDepth, 0, out);
  }
  return out;
}

function walkSafetensors(dir: string, maxDepth: number, depth: number, out: ScannedModel[]): void {
  if (depth > maxDepth) return;
  let entries: import('fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const hasConfig = entries.some(e => e.isFile() && e.name === 'config.json');
  const weights = entries.filter(e => e.isFile() && e.name.endsWith('.safetensors'));
  if (hasConfig && weights.length > 0) {
    let sizeBytes = 0;
    for (const w of weights) {
      try { sizeBytes += statSync(join(dir, w.name)).size; } catch { /* vanished mid-scan */ }
    }
    const name = basename(dir);
    let configText = '';
    try { configText = readFileSync(join(dir, 'config.json'), 'utf8'); } catch { /* unreadable */ }
    const isVision = isVisionName(name) || /"(vision_config|image_token_id|mm_projector_type|vision_tower)"/.test(configText);
    out.push({
      name: `hf:${name}`,
      displayName: name,
      type: isVision ? 'vision' : 'text',
      status: 'discovered',
      backend: 'disk',
      source: 'huggingface',
      fileSizeBytes: sizeBytes,
      path: dir,
      lastSeen: new Date().toISOString(),
    });
    return; // a model dir has no model dirs inside it
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('.') || SKIP_DIR_RE.test(e.name)) continue;
    walkSafetensors(join(dir, e.name), maxDepth, depth + 1, out);
  }
}

// Roots for the safetensors walk: the same dirs the GGUF scanner covers
// (depth 3) plus $HOME itself, one level deep — people drop converted
// models straight into their home directory.
function getSafetensorsRoots(): { dir: string; maxDepth: number }[] {
  const home = homedir();
  return [
    ...getGgufScanPaths().map(dir => ({ dir, maxDepth: 3 })),
    { dir: home, maxDepth: 1 },
  ];
}

// =========================
// HuggingFace Cache Scanner
// =========================

function scanHuggingFaceCache(): ScannedModel[] {
  const cacheDir = join(homedir(), '.cache', 'huggingface', 'hub');
  if (!existsSync(cacheDir)) return [];

  const results: ScannedModel[] = [];

  try {
    const entries = readdirSync(cacheDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!entry.name.startsWith('models--')) continue;

      // Parse: models--meta-llama--Llama-3.1-8B-Instruct
      const parts = entry.name.replace('models--', '').split('--');
      if (parts.length < 2) continue;

      const org = parts[0];
      const modelName = parts.slice(1).join('/');
      const displayName = `${org}/${modelName}`;

      const snapshotsDir = join(cacheDir, entry.name, 'snapshots');
      if (!existsSync(snapshotsDir)) continue;

      let snapshots: string[];
      try {
        snapshots = readdirSync(snapshotsDir, { withFileTypes: true })
          .filter(s => s.isDirectory())
          .map(s => s.name);
      } catch { continue; }
      if (snapshots.length === 0) continue;

      // If the snapshot contains GGUFs, emit them as launchable entries (reuses llama-server flow).
      // The HF scanner's job for GGUF-bearing repos is to expose them just like ~/models.
      let foundGguf = false;
      for (const snap of snapshots) {
        const inner = scanGgufDir(join(snapshotsDir, snap));
        if (inner.length === 0) continue;
        foundGguf = true;
        for (const g of inner) results.push(g);
      }
      if (foundGguf) continue;

      // No GGUF inside — fall back to the "discovered HF" entry (no path, not directly launchable).
      // Size = largest snapshot (statSync follows the blob symlinks; snapshots
      // of the same repo share blobs, so summing across snapshots would double
      // count). Feeds the dashboard's estimateFit() so HF launches get the
      // same won't-fit warning GGUFs always had — without it a vllm launch
      // could OOM into a model already running on the same GPU.
      let sizeBytes = 0;
      for (const snap of snapshots) {
        const s = dirSizeBytes(join(snapshotsDir, snap));
        if (s > sizeBytes) sizeBytes = s;
      }
      if (sizeBytes === 0) continue; // empty dirs from an aborted download

      const isVision = isVisionName(displayName);
      results.push({
        name: `hf:${displayName}`,
        displayName,
        type: isVision ? 'vision' : 'text',
        status: 'discovered',
        backend: 'disk',
        source: 'huggingface',
        fileSizeBytes: sizeBytes,
        lastSeen: new Date().toISOString(),
      });
    }
  } catch {
    // cache dir read failed
  }

  return results;
}

// Total bytes of files under `dir` (recursive, depth-limited; statSync follows
// the HF blob symlinks). Cheap relative to the scan's existing tree walk and
// cached with it (SCAN_TTL_MS + root-mtime invalidation).
function dirSizeBytes(dir: string, depth = 0): number {
  if (depth > 4) return 0;
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        total += dirSizeBytes(full, depth + 1);
      } else {
        try { total += statSync(full).size; } catch { /* dangling symlink */ }
      }
    }
  } catch { /* unreadable dir */ }
  return total;
}

// =========================
// Ollama Cache Scanner (when Ollama isn't running)
// =========================

function scanOllamaCache(): ScannedModel[] {
  const manifestDir = join(homedir(), '.ollama', 'models', 'manifests', 'registry.ollama.ai', 'library');
  if (!existsSync(manifestDir)) return [];

  const results: ScannedModel[] = [];

  try {
    const models = readdirSync(manifestDir, { withFileTypes: true });
    for (const model of models) {
      if (!model.isDirectory()) continue;

      const isVision = isVisionName(model.name);

      results.push({
        name: `ollama-cache:${model.name}`,
        displayName: model.name,
        type: isVision ? 'vision' : 'text',
        status: 'discovered',
        backend: 'disk',
        source: 'ollama-cache',
        lastSeen: new Date().toISOString(),
      });
    }
  } catch {
    // manifest dir read failed
  }

  return results;
}

// =========================
// Main scan function
// =========================

// TTL + root-mtime cache. The push loop calls scanLocalModels() every ~60s and
// recursive readdirSync over ~/.cache/huggingface/hub (hundreds of GB on a GPU box) is
// the agent's biggest source of disk-IO noise. The cache is invalidated either
// when SCAN_TTL_MS elapses OR when any of the top-level scan-root mtimes
// change (a new model dir gets added/removed) — so freshly-downloaded models
// still appear within one push cycle, but a fully static fleet only re-walks
// the trees every 5 minutes.
const SCAN_TTL_MS = parseInt(process.env.SCAN_TTL_MS || '300000', 10);
let cachedScan: { results: ScannedModel[]; rootMtimes: Map<string, number>; ts: number } | null = null;

function getRootMtimes(): Map<string, number> {
  const map = new Map<string, number>();
  const roots = [
    ...getGgufScanPaths(),
    homedir(), // safetensors walk, one level deep — a new model dir bumps $HOME's mtime
    join(homedir(), '.cache', 'huggingface', 'hub'),
    join(homedir(), '.ollama', 'models', 'manifests', 'registry.ollama.ai', 'library'),
  ];
  for (const r of roots) {
    try { map.set(r, statSync(r).mtimeMs); } catch { /* missing dir — fine, just absent from the map */ }
  }
  return map;
}

function rootMtimesEqual(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

export function scanLocalModels(opts: { forceRefresh?: boolean } = {}): ScannedModel[] {
  const now = Date.now();
  const currentMtimes = getRootMtimes();

  if (
    !opts.forceRefresh &&
    cachedScan &&
    now - cachedScan.ts < SCAN_TTL_MS &&
    rootMtimesEqual(cachedScan.rootMtimes, currentMtimes)
  ) {
    return cachedScan.results;
  }

  const all: ScannedModel[] = [];

  // GGUF files
  for (const dir of getGgufScanPaths()) {
    all.push(...scanGgufDir(dir));
  }

  // Local HF-format (safetensors) model dirs outside the HF cache
  for (const { dir, maxDepth } of getSafetensorsRoots()) {
    all.push(...scanSafetensorsDirs([dir], maxDepth));
  }

  // HuggingFace cache
  all.push(...scanHuggingFaceCache());

  // Ollama cache (only useful when Ollama is stopped)
  all.push(...scanOllamaCache());

  // Deduplicate by name
  const seen = new Set<string>();
  const deduped = all.filter(m => {
    if (seen.has(m.name)) return false;
    seen.add(m.name);
    return true;
  });

  cachedScan = { results: deduped, rootMtimes: currentMtimes, ts: now };
  return deduped;
}
