import { posix } from "node:path";
import { z } from "zod";

const sessionHeaderSchema = z.object({
  type: z.literal("session"),
  id: z.uuid(),
  cwd: z.string().refine((dir) => posix.isAbsolute(dir), "cwd must be an absolute path"),
  version: z.number().int().optional(),
  timestamp: z.string().optional(),
  parentSession: z.string().optional(),
});

export type PiSessionHeader = z.infer<typeof sessionHeaderSchema>;

export type InFlightToolCall = {
  id: string;
  name: string;
};

export type PiTranscriptInspection =
  | {
      ok: true;
      header: PiSessionHeader;
      inFlightToolCalls: readonly InFlightToolCall[];
    }
  | {
      ok: false;
      detail: string;
    };

/**
 * Encodes a working directory into Pi's session folder name under `~/.pi/agent/sessions/`.
 * Mirrors `@earendil-works/pi-coding-agent` `getDefaultSessionDirPath`:
 * `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`.
 */
export function encodePiSessionDir(cwd: string): string {
  if (!posix.isAbsolute(cwd)) {
    throw new RangeError(`cwd must be an absolute path, got ${JSON.stringify(cwd)}`);
  }
  const resolved = posix.resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function assertHome(home: string, role: string): void {
  if (!home.startsWith("/") || home.length < 2 || home.endsWith("/")) {
    throw new RangeError(`the ${role} home must be an absolute path without a trailing slash, got ${JSON.stringify(home)}`);
  }
}

/** Rewrites an absolute path when it equals `fromHome` or sits underneath `${fromHome}/`. */
export function rewritePathPrefix(targetPath: string, fromHome: string, toHome: string): string {
  assertHome(fromHome, "source");
  assertHome(toHome, "destination");
  if (fromHome === toHome) return targetPath;
  if (targetPath === fromHome) return toHome;
  if (targetPath.startsWith(`${fromHome}/`)) return `${toHome}${targetPath.slice(fromHome.length)}`;
  return targetPath;
}

const FORBIDDEN_CREDENTIAL_BASENAMES: ReadonlySet<string> = new Set([
  "auth.json",
  ".env",
  ".credentials.json",
  "credentials.json",
  "models.json",
  "mcp.json",
  "settings.json",
  "trust.json",
]);

/** True when a path looks like a Pi credential or config file that must never be copied. */
export function isForbiddenCredentialPath(filePath: string): boolean {
  const base = posix.basename(filePath).toLowerCase();
  if (FORBIDDEN_CREDENTIAL_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (base.endsWith(".key") || base.endsWith(".pem") || base.endsWith(".token")) return true;
  return false;
}

/**
 * Checks that `filePath` is a `.jsonl` session file strictly inside `<configDir>/sessions/`
 * and never a credential or configuration file.
 */
export function isAllowedPiSessionFile(configDir: string, filePath: string): boolean {
  if (!posix.isAbsolute(configDir) || !posix.isAbsolute(filePath)) return false;
  if (isForbiddenCredentialPath(filePath)) return false;
  if (!filePath.endsWith(".jsonl")) return false;
  const sessionsRoot = posix.resolve(configDir, "sessions");
  const resolved = posix.resolve(filePath);
  const rel = posix.relative(sessionsRoot, resolved);
  if (rel === "" || rel === ".." || rel.startsWith("../") || posix.isAbsolute(rel)) return false;
  return true;
}

/**
 * Computes the destination path for a Pi session JSONL file, rewriting the encoded
 * `--<cwd-encoded>--` directory name when source and destination home paths differ.
 */
export function rewritePiSessionPath(
  sourceFile: string,
  sourceConfigDir: string,
  destConfigDir: string,
  sourceCwd: string,
  sourceHome: string,
  destHome: string,
): string {
  assertHome(sourceHome, "source");
  assertHome(destHome, "destination");
  if (!isAllowedPiSessionFile(sourceConfigDir, sourceFile)) {
    throw new RangeError(`${sourceFile} is not an allowed Pi session file under ${sourceConfigDir}/sessions`);
  }
  const destCwd = rewritePathPrefix(sourceCwd, sourceHome, destHome);
  const encodedDestDir = encodePiSessionDir(destCwd);
  return posix.join(destConfigDir, "sessions", encodedDestDir, posix.basename(sourceFile));
}

export function parsePiHeader(line: string): { ok: true; header: PiSessionHeader } | { ok: false; detail: string } {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return { ok: false, detail: "session header line is not valid JSON" };
  }
  const parsed = sessionHeaderSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, detail: `session header has an unexpected shape: ${parsed.error.message}` };
  }
  return { ok: true, header: parsed.data };
}

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function activeBranch(entries: readonly RawRecord[]): readonly RawRecord[] {
  const byId = new Map<string, RawRecord>();
  let leafId: string | undefined;
  let hasTreeIds = false;
  for (const entry of entries) {
    if (typeof entry["id"] === "string" && entry["id"] !== "") {
      hasTreeIds = true;
      byId.set(entry["id"], entry);
      leafId = entry["id"];
    }
  }
  if (!hasTreeIds || leafId === undefined) return entries;

  const path: RawRecord[] = [];
  const visited = new Set<string>();
  let currentId: string | null | undefined = leafId;
  while (typeof currentId === "string" && currentId !== "" && !visited.has(currentId)) {
    visited.add(currentId);
    const entry = byId.get(currentId);
    if (entry === undefined) break;
    path.push(entry);
    const parent = entry["parentId"];
    currentId = typeof parent === "string" ? parent : null;
  }
  path.reverse();

  // Honor compaction boundaries the same way Pi's buildContextEntries does.
  let latestCompaction = -1;
  for (let i = path.length - 1; i >= 0; i -= 1) {
    if (path[i]?.["type"] === "compaction") {
      latestCompaction = i;
      break;
    }
  }
  if (latestCompaction === -1) return path;
  const compaction = path[latestCompaction];
  const firstKeptId = typeof compaction?.["firstKeptEntryId"] === "string" ? compaction["firstKeptEntryId"] : undefined;
  const keptIndex = firstKeptId === undefined ? -1 : path.findIndex((entry) => entry["id"] === firstKeptId);
  const startIndex = keptIndex >= 0 && keptIndex <= latestCompaction ? keptIndex : latestCompaction;
  return path.slice(startIndex);
}

function extractToolCalls(content: unknown): InFlightToolCall[] {
  if (!Array.isArray(content)) return [];
  const calls: InFlightToolCall[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block["type"] !== "toolCall") continue;
    const id = block["id"];
    const name = block["name"];
    if (typeof id === "string" && id !== "") {
      calls.push({ id, name: typeof name === "string" && name !== "" ? name : "unknown" });
    }
  }
  return calls;
}

/**
 * Inspects a Pi session JSONL file: validates the header and every line (catching torn writes),
 * reconstructs the active tree branch, and detects any tool calls that have no matching
 * `toolResult` yet (which Pi would replay as `"No result provided"`).
 */
export function inspectPiTranscript(text: string): PiTranscriptInspection {
  const rawLines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const firstLine = rawLines[0];
  if (firstLine === undefined) {
    return { ok: false, detail: "session file is empty" };
  }
  const headerParsed = parsePiHeader(firstLine);
  if (!headerParsed.ok) return headerParsed;

  const entries: RawRecord[] = [];
  for (let i = 1; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, detail: `line ${String(i + 1)} of session file is not valid JSON (possible write in progress)` };
    }
    if (!isRecord(parsed)) {
      return { ok: false, detail: `line ${String(i + 1)} of session file is not a JSON object` };
    }
    entries.push(parsed);
  }

  const branch = activeBranch(entries);
  let pendingToolCalls: InFlightToolCall[] = [];
  let resolvedToolCallIds = new Set<string>();

  for (const entry of branch) {
    if (entry["type"] === "branch_summary") {
      pendingToolCalls = [];
      resolvedToolCallIds = new Set();
      continue;
    }
    if (entry["type"] !== "message") continue;
    const message = entry["message"];
    if (!isRecord(message)) continue;
    const role = message["role"];
    if (role === "assistant") {
      const stopReason = message["stopReason"];
      // Pi's transform-messages skips errored/aborted assistant messages on replay.
      if (stopReason === "error" || stopReason === "aborted") continue;
      pendingToolCalls = extractToolCalls(message["content"]);
      resolvedToolCallIds = new Set();
    } else if (role === "toolResult") {
      const toolCallId = message["toolCallId"];
      if (typeof toolCallId === "string" && toolCallId !== "") {
        resolvedToolCallIds.add(toolCallId);
      }
    }
  }

  const inFlightToolCalls = pendingToolCalls.filter((call) => !resolvedToolCallIds.has(call.id));
  return { ok: true, header: headerParsed.header, inFlightToolCalls };
}

/**
 * Rewrites the absolute `cwd` (and `parentSession`, if present under `sourceHome`) in the
 * JSONL header line when `sourceHome` and `destHome` differ, leaving every message line untouched.
 */
export function rewritePiTranscript(
  text: string,
  sourceHome: string,
  destHome: string,
): { text: string; existing: number } {
  assertHome(sourceHome, "source");
  assertHome(destHome, "destination");

  const newlineIdx = text.indexOf("\n");
  const firstRaw = newlineIdx === -1 ? text : text.slice(0, newlineIdx);
  const hasCarriageReturn = firstRaw.endsWith("\r");
  const headerLine = hasCarriageReturn ? firstRaw.slice(0, -1) : firstRaw;
  const rest = newlineIdx === -1 ? "" : text.slice(newlineIdx);

  let parsed: unknown;
  try {
    parsed = JSON.parse(headerLine);
  } catch {
    throw new RangeError("cannot rewrite Pi session transcript: line 1 is not valid JSON");
  }
  const checked = sessionHeaderSchema.safeParse(parsed);
  if (!checked.success || !isRecord(parsed)) {
    throw new RangeError(`cannot rewrite Pi session transcript: invalid session header (${checked.success ? "not object" : checked.error.message})`);
  }

  const existing = checked.data.cwd === destHome || checked.data.cwd.startsWith(`${destHome}/`) ? 1 : 0;
  if (sourceHome === destHome) return { text, existing };

  const updated: RawRecord = { ...parsed };
  const newCwd = rewritePathPrefix(checked.data.cwd, sourceHome, destHome);
  updated["cwd"] = newCwd;

  if (typeof checked.data.parentSession === "string") {
    const rewrittenParent = rewritePathPrefix(checked.data.parentSession, sourceHome, destHome);
    const oldEncoded = encodePiSessionDir(checked.data.cwd);
    const newEncoded = encodePiSessionDir(newCwd);
    updated["parentSession"] =
      oldEncoded !== newEncoded && rewrittenParent.includes(`/sessions/${oldEncoded}/`)
        ? rewrittenParent.replace(`/sessions/${oldEncoded}/`, `/sessions/${newEncoded}/`)
        : rewrittenParent;
  }

  const serialized = `${JSON.stringify(updated)}${hasCarriageReturn ? "\r" : ""}${rest}`;
  return { text: serialized, existing };
}
