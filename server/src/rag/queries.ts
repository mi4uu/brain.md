import { encode } from "gpt-tokenizer";
import type { Vault } from "../vault/vault";
import type { VaultIndex } from "../index/index";
import type { RagPipeline } from "./pipeline";
import { chunkNote } from "./chunker";
import type { SearchHit, TaskHit } from "./types";
import { StoreIncompatibleError, type TaskDoneFilter } from "./store";
import { isEmbedderUnavailable } from "./embedder-openai";
import { search as keywordSearch } from "../index/search";
import {
  loadFolderMeta,
  resolveFolderPerms,
  type McpFolderPerms,
} from "../api/folder-perms";
import {
  principalCanRead,
  bypassesFolderPermsForMcp,
  type Principal,
} from "../api/principal";

// V54: shared query layer for every RAG-derived MCP tool + HTTP route.
// One place for ranking, dedupe, token budgets, folder-perm filtering.
// ∀ functions are read-only: they never mutate the vault or the store.

export interface RagDeps {
  vault: Vault;
  index: VaultIndex;
  pipeline: RagPipeline;
  ragEnabled: () => boolean;
  // Set only by mcp/server.ts. REST callers (api/rag.ts) leave this unset
  // and fall back to the raw folder-perm map below, same as before.
  // OAuth tokens never reach REST (auth-middleware restricts them to
  // /mcp), so there's no scope to enforce there.
  principal?: Principal;
}

export class RagDisabledError extends Error {
  code = "RAG_DISABLED" as const;
  constructor() {
    super("RAG disabled");
    this.name = "RagDisabledError";
  }
}

// Semantic search can't answer right now: the embedder is down, asleep or
// refusing the key, or the store is being rebuilt for a new model. Callers
// that take a free-text query fall back to keyword search instead of failing.
export function semanticUnavailable(e: unknown): boolean {
  return isEmbedderUnavailable(e) || e instanceof StoreIncompatibleError;
}

// Keyword search results in the same shape as vector hits, marked so the
// caller (and the agent reading the result) can tell them apart.
export function keywordHits(
  index: VaultIndex,
  q: string,
  k: number,
  scope: string[],
  allowed?: (path: string) => boolean,
): Array<SearchHit & { source: "keyword" }> {
  const hits = keywordSearch(index, q, scope, allowed).slice(0, k);
  const top = hits[0]?.score ?? 1;
  return hits.map((h) => ({
    path: h.path,
    chunkIndex: 0,
    score: h.score / top,
    snippet: h.snippet,
    headingTrail: [],
    lineStart: 0,
    lineEnd: 0,
    source: "keyword" as const,
  }));
}

function assertEnabled(deps: RagDeps): void {
  if (!deps.ragEnabled()) throw new RagDisabledError();
}

async function permsMap(vault: Vault): Promise<Record<string, McpFolderPerms>> {
  return (await loadFolderMeta(vault)).mcp;
}

// V69: optional folder scope. A scope is one or more folder prefixes; a path is
// in scope if it sits under any of them (prefix match → subfolders included).
// Empty/undefined scope = whole vault (no restriction). Agents pass this to
// confine RAG/search to e.g. ["work", "private/Journal"].
export type Scope = string | string[] | undefined;

export function normalizeScope(scope: Scope): string[] {
  if (!scope) return [];
  const arr = Array.isArray(scope) ? scope : [scope];
  return arr
    .map((s) => s.trim().replace(/^\/+|\/+$/g, ""))
    .filter((s) => s.length > 0);
}

export function inScope(path: string, prefixes: string[]): boolean {
  if (prefixes.length === 0) return true;
  return prefixes.some((p) => path === p || path.startsWith(`${p}/`));
}

// True if this request may read anything at all. For MCP, that's the
// token's own OAuth scope (an API key or owner session always can);
// undefined (REST) always may, REST's own caller checks its scope
// before reaching these functions.
function principalMayReadAtAll(deps: RagDeps): boolean {
  return !deps.principal || principalCanRead(deps.principal);
}

// Combines the per-folder MCP permission for `path` with the calling
// principal's own OAuth scope and owner bypass (MCP only, see RagDeps.
// principal). Without this, a vault:write-only OAuth token could read
// full note content through semantic_outline, context_for_query, and
// every other derived tool, none of which called read_note's own scope
// check.
function mayReadPath(deps: RagDeps, path: string, map: Record<string, McpFolderPerms>): boolean {
  if (deps.principal) {
    if (!principalCanRead(deps.principal)) return false;
    if (bypassesFolderPermsForMcp(deps.principal)) return true;
  }
  return resolveFolderPerms(path, map).read;
}

// V54: drop result rows whose path is NOT read-allowed by MCP folder perms.
// V69: also drop rows outside the requested folder scope (if any).
async function filterReadable<T extends { path: string }>(
  deps: RagDeps,
  rows: T[],
  scope?: string[],
): Promise<T[]> {
  if (!principalMayReadAtAll(deps)) return [];
  const map = await permsMap(deps.vault);
  const prefixes = scope ?? [];
  return rows.filter((r) => mayReadPath(deps, r.path, map) && inScope(r.path, prefixes));
}

// Tools that only work semantically (outline, compare) can't fall back to
// keywords; they say why instead of leaking the embedder URL in a 500.
export class SemanticUnavailableError extends Error {
  constructor() {
    super("semantic search is unavailable right now: the embedder is unreachable or the index is being rebuilt");
    this.name = "SemanticUnavailableError";
  }
}

async function semanticOrExplain<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (semanticUnavailable(e)) throw new SemanticUnavailableError();
    throw e;
  }
}

// ---------------- related ----------------

export interface RelatedHit extends SearchHit {}

export async function related(
  deps: RagDeps,
  path: string,
  k = 5,
  scope?: Scope,
): Promise<RelatedHit[]> {
  assertEnabled(deps);
  // An excluded note is never sent to the embedder, so it has no neighbours.
  if (deps.pipeline.isExcluded(path)) return [];
  let body = "";
  try {
    body = (await deps.vault.readNote(path)).content;
  } catch {
    return [];
  }
  const chunks = chunkNote(path, body);
  if (chunks.length === 0) return [];
  // Use the first chunk as the seed — usually the headline + intro paragraph.
  // Cheaper than averaging across all chunks and good enough for "what is
  // this note about".
  const prefixes = normalizeScope(scope);
  // Over-fetch so the scope/perm filter still leaves ~k hits.
  const fetchK = prefixes.length > 0 ? k + 50 : k + 5;
  let hits: SearchHit[];
  try {
    // Reuse the vector stored at index time; only embed when it's missing.
    // The stored vector can lag an unsaved edit by the index debounce.
    const vec =
      (await deps.pipeline.storedDocVector(path, chunks[0]!.text)) ??
      (await deps.pipeline.embedDocuments([{ path, text: chunks[0]!.text }]))[0]!;
    hits = await deps.pipeline.search(vec, fetchK);
  } catch (e) {
    // Related is a side panel: empty beats an error while the embedder is away.
    if (semanticUnavailable(e)) return [];
    throw e;
  }
  const filtered = await filterReadable(deps, hits, prefixes);
  return filtered.filter((h) => h.path !== path).slice(0, k);
}

// ---------------- context ----------------

export interface ContextResult {
  text: string;
  sources: Array<{
    path: string;
    lineStart: number;
    lineEnd: number;
    score: number;
  }>;
  truncated: boolean;
  // "keyword" when semantic search was unavailable and keyword search
  // answered instead.
  mode?: "semantic" | "keyword";
}

export async function contextForQuery(
  deps: RagDeps,
  q: string,
  budgetTokens = 2000,
  scope?: Scope,
): Promise<ContextResult> {
  assertEnabled(deps);
  if (q.trim() === "") return { text: "", sources: [], truncated: false };

  const prefixes = normalizeScope(scope);
  let candidates: SearchHit[];
  let mode: "semantic" | "keyword" = "semantic";
  try {
    const [vec] = await deps.pipeline.embedQuery([q]);
    // Over-fetch under a scope so enough in-scope candidates survive the filter.
    candidates = await deps.pipeline.search(vec!, prefixes.length > 0 ? 80 : 20);
  } catch (e) {
    if (!semanticUnavailable(e)) throw e;
    mode = "keyword";
    candidates = keywordHits(deps.index, q, 20, prefixes);
  }
  const readable = await filterReadable(deps, candidates, prefixes);

  // Greedy pack ordered by score, dedupe by path (highest-score per path).
  const bestByPath = new Map<string, SearchHit>();
  for (const h of readable) {
    const prev = bestByPath.get(h.path);
    if (!prev || h.score > prev.score) bestByPath.set(h.path, h);
  }
  const ordered = [...bestByPath.values()].sort((a, b) => b.score - a.score);

  const parts: string[] = [];
  const sources: ContextResult["sources"] = [];
  let used = 0;
  let truncated = false;
  for (const h of ordered) {
    const block = `## ${h.path} (L${h.lineStart}–${h.lineEnd})\n\n${h.snippet.trim()}\n`;
    const tokens = encode(block).length;
    if (used + tokens > budgetTokens && parts.length > 0) {
      truncated = true;
      break;
    }
    parts.push(block);
    sources.push({
      path: h.path,
      lineStart: h.lineStart,
      lineEnd: h.lineEnd,
      score: h.score,
    });
    used += tokens;
  }
  return { text: parts.join("\n"), sources, truncated, mode };
}

// ---------------- semantic outline ----------------

export interface OutlineCluster {
  headingTrail: string[];
  representative: string; // best chunk text in the cluster
  chunkCount: number;
  lineStart: number;
  lineEnd: number;
}

export async function semanticOutline(
  deps: RagDeps,
  path: string,
  threshold = 0.7,
): Promise<OutlineCluster[]> {
  assertEnabled(deps);
  // Folder-perm + OAuth-scope guard: outlining a note we can't read is
  // meaningless, and a write-only token must not get content this way.
  if (!principalMayReadAtAll(deps)) return [];
  const map = await permsMap(deps.vault);
  if (!mayReadPath(deps, path, map)) return [];

  let body = "";
  try {
    body = (await deps.vault.readNote(path)).content;
  } catch {
    return [];
  }
  const chunks = chunkNote(path, body);
  if (chunks.length === 0) return [];
  if (chunks.length === 1) {
    return [
      {
        headingTrail: chunks[0]!.headingTrail,
        representative: chunks[0]!.text,
        chunkCount: 1,
        lineStart: chunks[0]!.lineStart,
        lineEnd: chunks[0]!.lineEnd,
      },
    ];
  }

  const vecs = await semanticOrExplain(() =>
    deps.pipeline.embedDocuments(chunks.map((c) => ({ path, text: c.text }))),
  );

  // Online clustering: each cluster keeps a centroid; new chunk joins the
  // nearest centroid above threshold or starts a fresh cluster. Simple,
  // deterministic, no k tuning.
  const clusters: Array<{
    centroid: Float32Array;
    members: number[]; // indexes into chunks/vecs
  }> = [];

  for (let i = 0; i < vecs.length; i++) {
    const v = vecs[i]!;
    let bestIdx = -1;
    let bestSim = threshold;
    for (let c = 0; c < clusters.length; c++) {
      const sim = cosine(v, clusters[c]!.centroid);
      if (sim > bestSim) {
        bestSim = sim;
        bestIdx = c;
      }
    }
    if (bestIdx === -1) {
      clusters.push({ centroid: new Float32Array(v), members: [i] });
    } else {
      const cl = clusters[bestIdx]!;
      cl.members.push(i);
      // Update centroid = running mean.
      const n = cl.members.length;
      for (let d = 0; d < cl.centroid.length; d++) {
        cl.centroid[d] = (cl.centroid[d]! * (n - 1) + v[d]!) / n;
      }
    }
  }

  return clusters.map((cl) => {
    // Representative = member with highest cosine to centroid.
    let bestIdx = cl.members[0]!;
    let bestSim = -Infinity;
    for (const m of cl.members) {
      const sim = cosine(vecs[m]!, cl.centroid);
      if (sim > bestSim) {
        bestSim = sim;
        bestIdx = m;
      }
    }
    const ch = chunks[bestIdx]!;
    // Union the line span across members.
    const ls = cl.members.map((m) => chunks[m]!.lineStart);
    const le = cl.members.map((m) => chunks[m]!.lineEnd);
    return {
      headingTrail: ch.headingTrail,
      representative: ch.text,
      chunkCount: cl.members.length,
      lineStart: Math.min(...ls),
      lineEnd: Math.max(...le),
    };
  });
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dot += ai * bi;
    na += ai * ai;
    nb += bi * bi;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

// ---------------- orphans ----------------

export interface OrphanNote {
  path: string;
  isolation: number; // 1 = totally isolated, 0 = highly connected
  inboundLinks: number;
}

export async function orphans(
  deps: RagDeps,
  limit = 10,
  minIsolation = 0.35,
  scope?: Scope,
): Promise<OrphanNote[]> {
  assertEnabled(deps);
  if (!principalMayReadAtAll(deps)) return [];
  const map = await permsMap(deps.vault);
  const prefixes = normalizeScope(scope);
  const entries = deps.index.entries();
  const allPaths = entries.map((e) => e.path);

  // Count inbound backlinks for every note via the existing index.
  const inbound = new Map<string, number>();
  for (const p of allPaths) {
    inbound.set(p, deps.index.backlinks(p).length);
  }
  const noBacklinks = allPaths.filter(
    (p) =>
      (inbound.get(p) ?? 0) === 0 &&
      !deps.pipeline.isExcluded(p) &&
      mayReadPath(deps, p, map) &&
      inScope(p, prefixes),
  );
  if (noBacklinks.length === 0) return [];

  // For each candidate, find its max cosine sim to any OTHER note.
  // Cheap heuristic: embed the first chunk only.
  const seeds = await Promise.all(
    noBacklinks.map(async (p) => {
      const e = entries.find((x) => x.path === p);
      const body = e ? e.body : "";
      const chs = chunkNote(p, body);
      return chs[0]?.text ?? "";
    }),
  );
  const validIdx = seeds.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
  if (validIdx.length === 0) return [];

  const vecs = await semanticOrExplain(() =>
    deps.pipeline.embedDocuments(validIdx.map((i) => ({ path: noBacklinks[i]!, text: seeds[i]! }))),
  );
  const out: OrphanNote[] = [];
  for (let n = 0; n < validIdx.length; n++) {
    const p = noBacklinks[validIdx[n]!]!;
    const hits = await semanticOrExplain(() => deps.pipeline.search(vecs[n]!, 5));
    // Exclude self; the top remaining score is the closest neighbour.
    const others = hits.filter((h) => h.path !== p);
    const topSim = others[0]?.score ?? 0;
    const isolation = 1 - topSim;
    if (isolation >= minIsolation) {
      out.push({
        path: p,
        isolation,
        inboundLinks: inbound.get(p) ?? 0,
      });
    }
  }
  out.sort((a, b) => b.isolation - a.isolation);
  return out.slice(0, limit);
}

// ---------------- weekly digest ----------------

const DURATION_RE = /^(\d+)\s*(m|h|d|w)$/i;
function parseSince(since: string): number {
  const m = DURATION_RE.exec(since.trim());
  if (!m) return Date.now() - 7 * 24 * 3600 * 1000;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  const mult =
    unit === "m" ? 60 * 1000
    : unit === "h" ? 3600 * 1000
    : unit === "d" ? 24 * 3600 * 1000
    : 7 * 24 * 3600 * 1000;
  return Date.now() - n * mult;
}

export interface DigestCluster {
  topicLabel: string;
  paths: string[];
  representative: string;
}

export async function weeklyDigest(
  deps: RagDeps,
  since = "7d",
  threshold = 0.6,
  scope?: Scope,
): Promise<DigestCluster[]> {
  assertEnabled(deps);
  if (!principalMayReadAtAll(deps)) return [];
  const cutoff = parseSince(since);
  const map = await permsMap(deps.vault);
  const prefixes = normalizeScope(scope);
  const entries = deps.index.entries().filter((e) => {
    if (deps.pipeline.isExcluded(e.path)) return false;
    if (!mayReadPath(deps, e.path, map)) return false;
    if (!inScope(e.path, prefixes)) return false;
    return (e.mtime ?? 0) >= cutoff;
  });
  if (entries.length === 0) return [];

  const allChunks: Array<{ path: string; text: string }> = [];
  for (const e of entries) {
    const chs = chunkNote(e.path, e.body);
    for (const c of chs) allChunks.push({ path: e.path, text: c.text });
  }
  if (allChunks.length === 0) return [];

  const vecs = await semanticOrExplain(() => deps.pipeline.embedDocuments(allChunks));

  // Same online-clustering pass as outline; aggregate paths instead of lines.
  const clusters: Array<{
    centroid: Float32Array;
    members: number[];
  }> = [];
  for (let i = 0; i < vecs.length; i++) {
    const v = vecs[i]!;
    let bestIdx = -1;
    let bestSim = threshold;
    for (let c = 0; c < clusters.length; c++) {
      const sim = cosine(v, clusters[c]!.centroid);
      if (sim > bestSim) {
        bestSim = sim;
        bestIdx = c;
      }
    }
    if (bestIdx === -1) {
      clusters.push({ centroid: new Float32Array(v), members: [i] });
    } else {
      const cl = clusters[bestIdx]!;
      cl.members.push(i);
      const n = cl.members.length;
      for (let d = 0; d < cl.centroid.length; d++) {
        cl.centroid[d] = (cl.centroid[d]! * (n - 1) + v[d]!) / n;
      }
    }
  }

  return clusters
    .map((cl) => {
      // Representative = chunk text closest to centroid.
      let bestIdx = cl.members[0]!;
      let bestSim = -Infinity;
      for (const m of cl.members) {
        const sim = cosine(vecs[m]!, cl.centroid);
        if (sim > bestSim) {
          bestSim = sim;
          bestIdx = m;
        }
      }
      const rep = allChunks[bestIdx]!;
      const paths = Array.from(
        new Set(cl.members.map((m) => allChunks[m]!.path)),
      );
      // Cheap label = first ~80 chars of representative.
      const labelSrc = rep.text.split("\n")[0] ?? rep.text;
      return {
        topicLabel: labelSrc.slice(0, 80),
        paths,
        representative: rep.text,
      };
    })
    .sort((a, b) => b.paths.length - a.paths.length);
}

// ---------------- compare ----------------

export interface CompareResult {
  cosine: number;
  unifiedDiff: string;
  sharedHeadings: string[];
}

function unifiedDiffNaive(a: string, b: string): string {
  const A = a.split(/\r?\n/);
  const B = b.split(/\r?\n/);
  const out: string[] = [];
  const max = Math.max(A.length, B.length);
  for (let i = 0; i < max; i++) {
    const la = A[i];
    const lb = B[i];
    if (la === lb) continue;
    if (la !== undefined) out.push(`-${la}`);
    if (lb !== undefined) out.push(`+${lb}`);
  }
  return out.join("\n");
}

export async function compareNotes(
  deps: RagDeps,
  a: string,
  b: string,
): Promise<CompareResult> {
  assertEnabled(deps);
  if (!principalMayReadAtAll(deps)) throw new Error(`read denied for ${a} or ${b}`);
  const map = await permsMap(deps.vault);
  if (!mayReadPath(deps, a, map) || !mayReadPath(deps, b, map)) {
    throw new Error(`read denied for ${a} or ${b}`);
  }
  const [na, nb] = await Promise.all([
    deps.vault.readNote(a),
    deps.vault.readNote(b),
  ]);
  const ca = chunkNote(a, na.content);
  const cb = chunkNote(b, nb.content);
  const sharedHeadings: string[] = [];
  if (ca.length > 0 && cb.length > 0) {
    const headsA = new Set(ca.flatMap((c) => c.headingTrail));
    for (const h of cb.flatMap((c) => c.headingTrail)) {
      if (headsA.has(h)) sharedHeadings.push(h);
    }
  }

  let cos = 0;
  if (ca.length > 0 && cb.length > 0) {
    const [va, vb] = await semanticOrExplain(() => deps.pipeline.embedDocuments([
      { path: a, text: ca[0]!.text },
      { path: b, text: cb[0]!.text },
    ]));
    cos = cosine(va!, vb!);
  }

  return {
    cosine: Math.max(0, Math.min(1, cos)),
    unifiedDiff: unifiedDiffNaive(na.content, nb.content),
    sharedHeadings: Array.from(new Set(sharedHeadings)),
  };
}

// ---------------- similar tasks ----------------

export async function similarTasks(
  deps: RagDeps,
  query: string,
  k = 10,
  filter: TaskDoneFilter = "open",
  scope?: Scope,
): Promise<TaskHit[]> {
  assertEnabled(deps);
  if (query.trim() === "") return [];
  const prefixes = normalizeScope(scope);
  const fetchK = prefixes.length > 0 ? k + 50 : k + 5;
  let hits: TaskHit[];
  try {
    const [vec] = await deps.pipeline.embedQuery([query]);
    hits = await deps.pipeline.searchTasks(vec!, fetchK, filter);
  } catch (e) {
    if (semanticUnavailable(e)) return [];
    throw e;
  }
  const filtered = await filterReadable(deps, hits, prefixes);
  return filtered.slice(0, k);
}
