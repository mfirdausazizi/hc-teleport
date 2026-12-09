import { lstat, readdir } from "node:fs/promises";
import { posix } from "node:path";
import type { Hc } from "../platform/hc.ts";
import { ProcessError, type Runner } from "../platform/process.ts";

export const DEFAULT_MAX_NESTED_REPOS = 30;
const DEFAULT_PER_COMMAND_TIMEOUT_MS = 2_000;
const DEFAULT_TOTAL_BUDGET_MS = 8_000;

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".next",
  "dist",
  "build",
  "vendor",
  ".venv",
  "__pycache__",
  ".git",
]);

export type NestedRepoScanDeps = {
  hc: Pick<Hc, "exec">;
  run: Runner;
};

export type NestedRepoScanOptions = {
  maxRepos?: number;
  perCommandTimeoutMs?: number;
  totalBudgetMs?: number;
  now?: () => number;
};

type ExecReply =
  | { kind: "ok"; stdout: string }
  | { kind: "nonzero"; stdout: string }
  | { kind: "timeout" }
  | { kind: "error" };

const TIMEOUT_PATTERN = /timed out|timeout|ETIMEDOUT|SIGTERM|SIGKILL/i;
const AHEAD_PATTERN = /\[(?:[^\]]*,\s*)?ahead (\d+)\]/;

function isTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TIMEOUT_PATTERN.test(message);
}

async function runOnSource(
  source: string | undefined,
  argv: readonly string[],
  timeoutMs: number,
  deps: NestedRepoScanDeps,
): Promise<ExecReply> {
  const effectiveMs = Math.max(250, timeoutMs);
  try {
    if (source === undefined || source === "local") {
      const [file = "", ...args] = argv;
      const stdout = await deps.run(file, args, { timeoutMs: effectiveMs });
      return { kind: "ok", stdout };
    }
    const timeoutSeconds = Math.max(1, Math.ceil(effectiveMs / 1000));
    const reply = await deps.hc.exec(argv, { on: source, timeout: timeoutSeconds });
    return reply.code === 0 ? { kind: "ok", stdout: reply.stdout } : { kind: "nonzero", stdout: reply.stdout };
  } catch (error) {
    if (isTimeoutError(error)) return { kind: "timeout" };
    if (error instanceof ProcessError) return { kind: "nonzero", stdout: "" };
    return { kind: "error" };
  }
}

async function hasGitEntryLocal(dir: string): Promise<boolean> {
  try {
    await lstat(posix.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function discoverLocal(
  cwd: string,
  deadline: number,
  now: () => number,
): Promise<{ repos: string[]; timedOut: boolean }> {
  const repos: string[] = [];
  const readDirs = async (parent: string): Promise<string[]> => {
    try {
      const entries = await readdir(parent, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !IGNORED_DIRS.has(entry.name))
        .map((entry) => posix.join(parent, entry.name))
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  };

  const level1 = await readDirs(cwd);
  for (const child of level1) {
    if (now() >= deadline) return { repos, timedOut: true };
    if (await hasGitEntryLocal(child)) {
      repos.push(child);
      continue;
    }
    const level2 = await readDirs(child);
    for (const grandchild of level2) {
      if (now() >= deadline) return { repos, timedOut: true };
      if (await hasGitEntryLocal(grandchild)) repos.push(grandchild);
    }
  }
  return { repos, timedOut: false };
}

async function discoverRemote(
  cwd: string,
  source: string,
  timeoutMs: number,
  deps: NestedRepoScanDeps,
): Promise<{ repos: string[]; timedOut: boolean; failed: boolean }> {
  const argv = [
    "find",
    cwd,
    "-maxdepth",
    "3",
    "(",
    "-name",
    "node_modules",
    "-o",
    "-name",
    ".next",
    "-o",
    "-name",
    "dist",
    "-o",
    "-name",
    "build",
    "-o",
    "-name",
    "vendor",
    "-o",
    "-name",
    ".venv",
    "-o",
    "-name",
    "__pycache__",
    ")",
    "-prune",
    "-o",
    "-name",
    ".git",
    "-print0",
    "-prune",
  ];
  const reply = await runOnSource(source, argv, timeoutMs, deps);
  if (reply.kind === "timeout") return { repos: [], timedOut: true, failed: false };
  if (reply.kind === "error") return { repos: [], timedOut: false, failed: true };
  const normalizedCwd = posix.resolve(cwd);
  const found = new Set<string>();
  for (const raw of reply.stdout.split("\0")) {
    if (raw === "") continue;
    const repo = posix.resolve(posix.dirname(raw));
    if (repo === normalizedCwd) continue;
    const rel = posix.relative(normalizedCwd, repo);
    if (rel === "" || rel.startsWith("..") || posix.isAbsolute(rel)) continue;
    const depth = rel.split("/").length;
    if (depth >= 1 && depth <= 2) found.add(repo);
  }
  return { repos: [...found].sort((a, b) => a.localeCompare(b)), timedOut: false, failed: false };
}

type RepoInspection =
  | { kind: "ok"; dirty: boolean; unpushed: number; noUpstream: boolean }
  | { kind: "timeout" }
  | { kind: "error" };

async function inspectRepo(
  repo: string,
  source: string | undefined,
  perCommandTimeoutMs: number,
  deadline: number,
  now: () => number,
  deps: NestedRepoScanDeps,
): Promise<RepoInspection> {
  const remaining = deadline - now();
  if (remaining <= 0) return { kind: "timeout" };
  const status = await runOnSource(
    source,
    ["git", "-C", repo, "--no-optional-locks", "status", "--porcelain", "--branch"],
    Math.min(perCommandTimeoutMs, remaining),
    deps,
  );
  if (status.kind === "timeout") return { kind: "timeout" };
  if (status.kind !== "ok") return { kind: "error" };

  const lines = status.stdout.split(/\r?\n/).filter((line) => line !== "");
  const first = lines[0] ?? "";
  const hasHeader = first.startsWith("## ");
  const bodyLines = hasHeader ? lines.slice(1) : lines;
  const dirty = bodyLines.length > 0;

  let unpushed = 0;
  let noUpstream = false;
  if (hasHeader) {
    const aheadMatch = AHEAD_PATTERN.exec(first);
    if (aheadMatch?.[1] !== undefined) {
      unpushed = Number(aheadMatch[1]);
    } else if (
      !first.includes("...") &&
      !first.startsWith("## No commits yet on ") &&
      !first.startsWith("## Initial commit on ")
    ) {
      const rem2 = deadline - now();
      if (rem2 <= 0) return { kind: "timeout" };
      const revList = await runOnSource(
        source,
        ["git", "-C", repo, "--no-optional-locks", "rev-list", "--count", "HEAD", "--not", "--remotes"],
        Math.min(perCommandTimeoutMs, rem2),
        deps,
      );
      if (revList.kind === "timeout") return { kind: "timeout" };
      if (revList.kind === "ok") {
        const count = Number(revList.stdout.trim());
        if (Number.isInteger(count) && count > 0) {
          unpushed = count;
          noUpstream = true;
        }
      }
    }
  }
  return { kind: "ok", dirty, unpushed, noUpstream };
}

/**
 * Best-effort, read-only scan of nested git repositories (1-2 levels under `cwd`) on the source
 * machine. Warns about uncommitted changes or unpushed commits that will NOT move during
 * `--session-only`. Bounded by a repo cap and short timeouts; never throws or fails a move.
 */
export async function scanNestedGitRepos(
  cwd: string,
  source: string | undefined,
  deps: NestedRepoScanDeps,
  options: NestedRepoScanOptions = {},
): Promise<string[]> {
  const maxRepos = options.maxRepos ?? DEFAULT_MAX_NESTED_REPOS;
  const perCommandTimeoutMs = options.perCommandTimeoutMs ?? DEFAULT_PER_COMMAND_TIMEOUT_MS;
  const totalBudgetMs = options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
  const now = options.now ?? Date.now;
  const sourceName = source ?? "local";
  const deadline = now() + totalBudgetMs;
  const warnings: string[] = [];

  try {
    let repos: string[];
    if (source === undefined || source === "local") {
      const discovered = await discoverLocal(cwd, deadline, now);
      repos = discovered.repos;
      if (discovered.timedOut) {
        warnings.push(
          `nested-repo scan timed out while listing ${cwd} on ${sourceName}; some nested git repos may have uncommitted changes or unpushed commits that will not move`,
        );
        return warnings;
      }
    } else {
      const remaining = deadline - now();
      if (remaining <= 0) {
        warnings.push(
          `nested-repo scan timed out while listing ${cwd} on ${sourceName}; some nested git repos may have uncommitted changes or unpushed commits that will not move`,
        );
        return warnings;
      }
      const discovered = await discoverRemote(cwd, source, Math.min(perCommandTimeoutMs, remaining), deps);
      if (discovered.timedOut) {
        warnings.push(
          `nested-repo scan timed out while listing ${cwd} on ${sourceName}; some nested git repos may have uncommitted changes or unpushed commits that will not move`,
        );
        return warnings;
      }
      if (discovered.failed) {
        warnings.push(
          `nested-repo scan could not inspect ${cwd} on ${sourceName}; check nested git repos manually since their files will not move`,
        );
        return warnings;
      }
      repos = discovered.repos;
    }

    const total = repos.length;
    const toInspect = repos.slice(0, maxRepos);
    const normalizedCwd = posix.resolve(cwd);
    let checked = 0;
    let timedOut = false;

    for (const repo of toInspect) {
      if (now() >= deadline) {
        timedOut = true;
        break;
      }
      const result = await inspectRepo(repo, source, perCommandTimeoutMs, deadline, now, deps);
      if (result.kind === "timeout") {
        timedOut = true;
        break;
      }
      checked += 1;
      if (result.kind !== "ok") continue;

      const reasons: string[] = [];
      if (result.dirty) reasons.push("uncommitted changes");
      if (result.unpushed > 0) {
        const noun = result.unpushed === 1 ? "commit" : "commits";
        const suffix = result.noUpstream ? " (no upstream)" : "";
        reasons.push(`${String(result.unpushed)} unpushed ${noun}${suffix}`);
      }
      if (reasons.length > 0) {
        const rel = posix.relative(normalizedCwd, repo) || repo;
        warnings.push(
          `nested git repo ${rel} on ${sourceName} has ${reasons.join(" and ")} (will NOT be carried by --session-only)`,
        );
      }
    }

    if (timedOut) {
      warnings.push(
        `nested-repo scan timed out under ${cwd} on ${sourceName} after checking ${String(checked)} of ${String(toInspect.length)} repos; some nested repos may have uncommitted changes or unpushed commits that will not move`,
      );
    }
    if (total > maxRepos) {
      warnings.push(
        `nested-repo scan capped at ${String(maxRepos)} of ${String(total)} nested repos under ${cwd} on ${sourceName}; remaining nested repos were not checked`,
      );
    }
  } catch {
    warnings.push(
      `nested-repo scan could not complete under ${cwd} on ${sourceName}; check nested git repos manually since their files will not move`,
    );
  }
  return warnings;
}
