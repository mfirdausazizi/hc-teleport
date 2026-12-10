import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HcError, type Hc, type HcExecResult } from "../../src/platform/hc.ts";
import { ProcessError, processRunner, type Runner } from "../../src/platform/process.ts";
import { scanNestedGitRepos } from "../../src/preflight/nested-repos.ts";

let scratch: string;
let workspace: string;

function git(dir: string, args: readonly string[]): void {
  execFileSync("git", ["-C", dir, ...args], {
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: scratch,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "ignore",
  });
}

async function initRepoWithOrigin(dir: string, originDir: string): Promise<void> {
  await mkdir(originDir, { recursive: true });
  git(originDir, ["init", "--bare", "-q", "-b", "main"]);
  await mkdir(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  await writeFile(join(dir, "README.md"), "base\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  git(dir, ["remote", "add", "origin", originDir]);
  git(dir, ["push", "-q", "-u", "origin", "main"]);
}

const unusedHc: Pick<Hc, "exec"> = {
  exec: () => Promise.reject(new Error("hc.exec not expected for local scan")),
};

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "nested-repos-")));
  workspace = join(scratch, "workspace");
  await mkdir(workspace, { recursive: true });
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("scanNestedGitRepos (local)", () => {
  it("warns on dirty and unpushed nested repos at depth 1 and 2 while ignoring clean, node_modules, and depth-3 repos", async () => {
    const origins = join(scratch, "origins");
    // Depth 1: clean repo (synced with origin) -> no warning.
    await initRepoWithOrigin(join(workspace, "clean-repo"), join(origins, "clean.git"));

    // Depth 1: dirty repo -> uncommitted changes warning.
    const dirty = join(workspace, "dirty-repo");
    await initRepoWithOrigin(dirty, join(origins, "dirty.git"));
    await writeFile(join(dirty, "changed.ts"), "dirty\n");

    // Depth 2: unpushed commits ahead of origin -> unpushed commits warning.
    const nestedUnpushed = join(workspace, "services", "api");
    await initRepoWithOrigin(nestedUnpushed, join(origins, "api.git"));
    await writeFile(join(nestedUnpushed, "a.txt"), "1\n");
    git(nestedUnpushed, ["add", "-A"]);
    git(nestedUnpushed, ["commit", "-q", "-m", "local 1"]);
    await writeFile(join(nestedUnpushed, "b.txt"), "2\n");
    git(nestedUnpushed, ["add", "-A"]);
    git(nestedUnpushed, ["commit", "-q", "-m", "local 2"]);

    // Depth 1: both dirty AND unpushed commits with no upstream branch.
    const both = join(workspace, "both-repo");
    await initRepoWithOrigin(both, join(origins, "both.git"));
    git(both, ["checkout", "-q", "-b", "feat/unpushed"]);
    await writeFile(join(both, "f.txt"), "feat\n");
    git(both, ["add", "-A"]);
    git(both, ["commit", "-q", "-m", "feat commit"]);
    await writeFile(join(both, "wip.txt"), "wip\n");

    // Ignored: inside node_modules.
    const inNodeModules = join(workspace, "node_modules", "pkg");
    await initRepoWithOrigin(inNodeModules, join(origins, "pkg.git"));
    await writeFile(join(inNodeModules, "dirty.txt"), "ignored\n");

    // Ignored: depth 3.
    const tooDeep = join(workspace, "a", "b", "deep-repo");
    await initRepoWithOrigin(tooDeep, join(origins, "deep.git"));
    await writeFile(join(tooDeep, "dirty.txt"), "ignored\n");

    const warnings = await scanNestedGitRepos(workspace, "local", { hc: unusedHc, run: processRunner() });

    expect(warnings.some((w) => w.includes("clean-repo"))).toBe(false);
    expect(warnings.some((w) => w.includes("node_modules"))).toBe(false);
    expect(warnings.some((w) => w.includes("deep-repo"))).toBe(false);
    expect(warnings).toContain(
      "nested git repo dirty-repo on local has uncommitted changes (will NOT be carried by --session-only)",
    );
    expect(warnings).toContain(
      "nested git repo services/api on local has 2 unpushed commits (will NOT be carried by --session-only)",
    );
    expect(warnings).toContain(
      "nested git repo both-repo on local has uncommitted changes and 1 unpushed commit (no upstream) (will NOT be carried by --session-only)",
    );
  });

  it("enforces the repo cap and warns when more nested repos exist than the cap", async () => {
    for (const name of ["r1", "r2", "r3", "r4", "r5"]) {
      const dir = join(workspace, name);
      await mkdir(join(dir, ".git"), { recursive: true });
    }
    const inspected: string[] = [];
    const run: Runner = (_file, args) => {
      const repo = args[1] ?? "";
      inspected.push(repo);
      return Promise.resolve("## main...origin/main\n M file.ts\n");
    };

    const warnings = await scanNestedGitRepos(workspace, "local", { hc: unusedHc, run }, { maxRepos: 3 });

    expect(inspected).toHaveLength(3);
    expect(warnings.filter((w) => w.startsWith("nested git repo "))).toHaveLength(3);
    expect(warnings.some((w) => w.includes("capped at 3 of 5"))).toBe(true);
  });

  it("reports a timeout warning and never throws when a git status command times out or total budget expires", async () => {
    for (const name of ["r1", "r2"]) {
      await mkdir(join(workspace, name, ".git"), { recursive: true });
    }
    const runTimeout: Runner = () => Promise.reject(new ProcessError("git status", "Command failed: ETIMEDOUT"));
    const w1 = await scanNestedGitRepos(workspace, "local", { hc: unusedHc, run: runTimeout });
    expect(w1.some((w) => w.includes("timed out"))).toBe(true);

    // Budget exhaustion between repos.
    let clock = 1_000;
    const runSlow: Runner = () => {
      clock += 5_000;
      return Promise.resolve("## main...origin/main\n");
    };
    const w2 = await scanNestedGitRepos(
      workspace,
      "local",
      { hc: unusedHc, run: runSlow },
      { totalBudgetMs: 1_000, now: () => clock },
    );
    expect(w2.some((w) => w.includes("timed out") && w.includes("1 of 2"))).toBe(true);
  });
});

describe("scanNestedGitRepos (remote via hc exec)", () => {
  it("parses NUL-delimited remote find output, inspects dirty/unpushed repos, and handles remote timeout without failing", async () => {
    const remoteRoot = "/Users/mini/GithubProjects/wabot-v4-master";
    const hc: Pick<Hc, "exec"> = {
      exec: (argv: readonly string[]): Promise<HcExecResult> => {
        if (argv[0] === "find") {
          return Promise.resolve({
            code: 0,
            stdout: `${remoteRoot}/wabot-v4/.git\0${remoteRoot}/wabot-backend/.git\0${remoteRoot}/.git\0`,
            stderr: "",
          });
        }
        if (argv[0] === "git" && argv[2] === `${remoteRoot}/wabot-v4`) {
          return Promise.resolve({ code: 0, stdout: "## main...origin/main [ahead 3]\n M app/page.tsx\n", stderr: "" });
        }
        if (argv[0] === "git" && argv[2] === `${remoteRoot}/wabot-backend`) {
          return Promise.resolve({ code: 0, stdout: "## main...origin/main\n", stderr: "" });
        }
        return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
      },
    };

    const warnings = await scanNestedGitRepos(remoteRoot, "100.124.45.94", {
      hc,
      run: () => Promise.reject(new Error("local runner not expected")),
    });
    expect(warnings).toEqual([
      "nested git repo wabot-v4 on 100.124.45.94 has uncommitted changes and 3 unpushed commits (will NOT be carried by --session-only)",
    ]);

    // Remote find timeout produces a warning instead of throwing.
    const timedOutHc: Pick<Hc, "exec"> = {
      exec: () => Promise.reject(new HcError("hc exec find on 100.124.45.94: timed out after 2s")),
    };
    const timeoutWarnings = await scanNestedGitRepos(remoteRoot, "100.124.45.94", {
      hc: timedOutHc,
      run: () => Promise.reject(new Error("local runner not expected")),
    });
    expect(timeoutWarnings).toHaveLength(1);
    expect(timeoutWarnings[0]).toContain("timed out");
  });
});
