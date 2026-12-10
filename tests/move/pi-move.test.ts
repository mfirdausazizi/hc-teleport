import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { carryGit } from "../../src/git-carry/carry.ts";
import { Hc, type HcExecOptions, type HcExecResult } from "../../src/platform/hc.ts";
import { HcMachine, LocalMachine } from "../../src/platform/machine.ts";
import { ProcessError, type Runner } from "../../src/platform/process.ts";
import { preflight } from "../../src/preflight/index.ts";
import type { AgentAdapter } from "../../src/session/agent-adapter.ts";
import type { SessionPlan } from "../../src/session/index.ts";
import { PiAdapter } from "../../src/session/pi-adapter.ts";
import { encodePiSessionDir, rewritePiSessionPath, rewritePiTranscript } from "../../src/session/pi-transcript.ts";
import type * as transcriptCarryModule from "../../src/transcript-carry/index.ts";
import { carryTranscript } from "../../src/transcript-carry/carry.ts";

const ID = "01a25ab6-de57-74e0-9514-f51c0b3f3f99";

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const execReply = (over: Record<string, unknown> = {}, stdout = "", stderr = ""): string =>
  JSON.stringify({ code: 0, ms: 1, signal: null, stderr: b64(stderr), stdout: b64(stdout), timed_out: false, truncated: false, ...over });

describe("Pi preflight with differing home paths", () => {
  it("resolves destination repo under destHome and resolves the absolute destination pi binary", async () => {
    const sourceCwd = "/Users/alice/GithubProjects/app/packages/web";
    const destCwd = "/Users/bob/GithubProjects/app/packages/web";
    const destTop = "/Users/bob/GithubProjects/app";
    const destPi = "/opt/homebrew/bin/pi";
    const argvs: string[][] = [];

    const hc: Pick<Hc, "exec"> = {
      exec: (argv: readonly string[]): Promise<HcExecResult> => {
        argvs.push([...argv]);
        if (argv[0] === "printenv" && argv[1] === "HOME") return Promise.resolve({ code: 0, stdout: "/Users/bob\n", stderr: "" });
        if (argv[0] === "git" && argv[2] === destCwd) return Promise.resolve({ code: 0, stdout: `${destTop}\n`, stderr: "" });
        if (argv[0] === "sh" && argv[1] === "-c" && argv[2] === 'command -v "$1"' && argv[4] === "pi") {
          return Promise.resolve({ code: 0, stdout: `${destPi}\n`, stderr: "" });
        }
        if (argv[0] === destPi && argv[1] === "--version") return Promise.resolve({ code: 0, stdout: "1.8.0\n", stderr: "" });
        if (argv[0] === "test" && argv[1] === "-d" && argv[2] === "/Users/bob/.pi/agent") {
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
      },
    };
    const run: Runner = (_file, args) => {
      if (args[1] === sourceCwd) return Promise.resolve("/Users/alice/GithubProjects/app\n");
      return Promise.reject(new Error("unexpected git"));
    };

    const adapter = new PiAdapter(new LocalMachine());
    const result = await preflight(
      {
        machine: "fa-mac-mini",
        plan: {
          terminal: "t1wz",
          source: "local",
          machine: "fa-mac-mini",
          cwd: sourceCwd,
          session: { id: ID, configDir: "/Users/alice/.pi/agent", version: "1.8.0" },
          transcript: { file: `/Users/alice/.pi/agent/sessions/${encodePiSessionDir(sourceCwd)}/2026-12-09_${ID}.jsonl` },
          resume: { argv: ["pi", "--session", ID] },
          relocate: false,
          adapter,
          agent: "pi",
          sourceHome: "/Users/alice",
        },
      },
      { hc, run, adapter },
    );

    expect(result).toEqual({
      ok: true,
      destination: {
        home: "/Users/bob",
        configDir: "/Users/bob/.pi/agent",
        version: "1.8.0",
        executable: destPi,
        cwd: destCwd,
        repoRoot: destTop,
      },
    });
    expect(argvs.some((argv) => argv[0] === "git" && argv[2] === destCwd)).toBe(true);
    expect(argvs).toContainEqual(["sh", "-c", 'command -v "$1"', "_", "pi"]);
    expect(argvs).toContainEqual([destPi, "--version"]);
  });

  it.each([
    { label: "unresolved", reply: { code: 1, stdout: "", stderr: "" } },
    { label: "relative path", reply: { code: 0, stdout: "./pi\n", stderr: "" } },
    { label: "bare name", reply: { code: 0, stdout: "pi\n", stderr: "" } },
  ])("refuses preflight when destination pi is $label", async ({ reply }) => {
    const sourceCwd = "/Users/alice/GithubProjects/app";
    const destCwd = "/Users/bob/GithubProjects/app";
    const hc: Pick<Hc, "exec"> = {
      exec: (argv: readonly string[]): Promise<HcExecResult> => {
        if (argv[0] === "printenv" && argv[1] === "HOME") return Promise.resolve({ code: 0, stdout: "/Users/bob\n", stderr: "" });
        if (argv[0] === "git" && argv[2] === destCwd) return Promise.resolve({ code: 0, stdout: `${destCwd}\n`, stderr: "" });
        if (argv[0] === "sh" && argv[1] === "-c" && argv[2] === 'command -v "$1"' && argv[4] === "pi") {
          return Promise.resolve(reply);
        }
        return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
      },
    };
    const run: Runner = () => Promise.resolve(`${sourceCwd}\n`);
    const adapter = new PiAdapter(new LocalMachine());

    const result = await preflight(
      {
        machine: "fa-mac-mini",
        plan: {
          terminal: "t1wz",
          source: "local",
          machine: "fa-mac-mini",
          cwd: sourceCwd,
          session: { id: ID, configDir: "/Users/alice/.pi/agent", version: "1.8.0" },
          transcript: { file: `/Users/alice/.pi/agent/sessions/${encodePiSessionDir(sourceCwd)}/2026-12-09_${ID}.jsonl` },
          resume: { argv: ["pi", "--session", ID] },
          relocate: false,
          adapter,
          agent: "pi",
          sourceHome: "/Users/alice",
        },
      },
      { hc, run, adapter },
    );

    expect(result).toMatchObject({ ok: false, refusal: { reason: "dest_executable_missing" } });
  });

  type SideKind = "git" | "non_git" | "missing";

  async function runPreflightMatrix(sourceKind: SideKind, destKind: SideKind, sessionOnly: boolean) {
    const sourceCwd = "/Users/alice/GithubProjects/workspace";
    const destCwd = "/Users/bob/GithubProjects/workspace";
    const destPi = "/opt/homebrew/bin/pi";

    const hc: Pick<Hc, "exec"> = {
      exec: (argv: readonly string[]): Promise<HcExecResult> => {
        if (argv[0] === "printenv" && argv[1] === "HOME") return Promise.resolve({ code: 0, stdout: "/Users/bob\n", stderr: "" });
        if (argv[0] === "git" && argv[2] === destCwd) {
          return destKind === "git"
            ? Promise.resolve({ code: 0, stdout: `${destCwd}\n`, stderr: "" })
            : Promise.resolve({ code: 128, stdout: "", stderr: destKind === "missing" ? "cannot change to dir" : "fatal: not a git repository" });
        }
        if (argv[0] === "test" && argv[1] === "-d" && argv[2] === destCwd) {
          return Promise.resolve({ code: destKind === "missing" ? 1 : 0, stdout: "", stderr: "" });
        }
        if (argv[0] === "sh" && argv[1] === "-c" && argv[2] === 'command -v "$1"' && argv[4] === "pi") {
          return Promise.resolve({ code: 0, stdout: `${destPi}\n`, stderr: "" });
        }
        if (argv[0] === destPi && argv[1] === "--version") return Promise.resolve({ code: 0, stdout: "1.8.0\n", stderr: "" });
        if (argv[0] === "test" && argv[1] === "-d" && argv[2] === "/Users/bob/.pi/agent") {
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
      },
    };

    const run: Runner = (file, args) => {
      if (file === "git" && args[1] === sourceCwd) {
        if (sourceKind === "git") return Promise.resolve(`${sourceCwd}\n`);
        return Promise.reject(new ProcessError("git", sourceKind === "missing" ? "cannot change to dir" : "fatal: not a git repository"));
      }
      if (file === "test" && args[0] === "-d" && args[1] === sourceCwd) {
        if (sourceKind === "missing") return Promise.reject(new ProcessError("test", "exit 1"));
        return Promise.resolve("");
      }
      return Promise.reject(new ProcessError(file, "unexpected"));
    };

    const adapter = new PiAdapter(new LocalMachine());
    return preflight(
      {
        machine: "fa-mac-mini",
        ...(sessionOnly ? { sessionOnly: true } : {}),
        plan: {
          terminal: "t1wz",
          source: "local",
          machine: "fa-mac-mini",
          cwd: sourceCwd,
          session: { id: ID, configDir: "/Users/alice/.pi/agent", version: "1.8.0" },
          transcript: { file: `/Users/alice/.pi/agent/sessions/${encodePiSessionDir(sourceCwd)}/2026-12-09_${ID}.jsonl` },
          resume: { argv: ["pi", "--session", ID] },
          relocate: false,
          adapter,
          agent: "pi",
          sourceHome: "/Users/alice",
        },
      },
      { hc, run, adapter },
    );
  }

  it.each<{
    label: string;
    source: SideKind;
    dest: SideKind;
    sessionOnly: boolean;
    expected: { ok: true } | { ok: false; reason: string; detailContains?: string };
  }>([
    { label: "git/git without --session-only -> ok", source: "git", dest: "git", sessionOnly: false, expected: { ok: true } },
    {
      label: "git/git with --session-only -> refused session_only_in_git_repo",
      source: "git",
      dest: "git",
      sessionOnly: true,
      expected: { ok: false, reason: "session_only_in_git_repo", detailContains: "without --session-only" },
    },
    {
      label: "non-git/non-git without --session-only -> refused not_a_repo naming --session-only",
      source: "non_git",
      dest: "non_git",
      sessionOnly: false,
      expected: { ok: false, reason: "not_a_repo", detailContains: "--session-only" },
    },
    { label: "non-git/non-git with --session-only -> ok", source: "non_git", dest: "non_git", sessionOnly: true, expected: { ok: true } },
    {
      label: "git/non-git without --session-only -> refused git_state_mismatch",
      source: "git",
      dest: "non_git",
      sessionOnly: false,
      expected: { ok: false, reason: "git_state_mismatch" },
    },
    {
      label: "git/non-git with --session-only -> refused git_state_mismatch",
      source: "git",
      dest: "non_git",
      sessionOnly: true,
      expected: { ok: false, reason: "git_state_mismatch" },
    },
    {
      label: "non-git/git without --session-only -> refused git_state_mismatch",
      source: "non_git",
      dest: "git",
      sessionOnly: false,
      expected: { ok: false, reason: "git_state_mismatch" },
    },
    {
      label: "non-git/git with --session-only -> refused git_state_mismatch",
      source: "non_git",
      dest: "git",
      sessionOnly: true,
      expected: { ok: false, reason: "git_state_mismatch" },
    },
    {
      label: "missing source without --session-only -> refused source_cwd_missing",
      source: "missing",
      dest: "non_git",
      sessionOnly: false,
      expected: { ok: false, reason: "source_cwd_missing" },
    },
    {
      label: "missing source with --session-only -> refused source_cwd_missing",
      source: "missing",
      dest: "non_git",
      sessionOnly: true,
      expected: { ok: false, reason: "source_cwd_missing" },
    },
    {
      label: "missing dest without --session-only -> refused dest_cwd_missing",
      source: "non_git",
      dest: "missing",
      sessionOnly: false,
      expected: { ok: false, reason: "dest_cwd_missing" },
    },
    {
      label: "missing dest with --session-only -> refused dest_cwd_missing",
      source: "non_git",
      dest: "missing",
      sessionOnly: true,
      expected: { ok: false, reason: "dest_cwd_missing" },
    },
  ])("flag matrix: $label", async ({ source, dest, sessionOnly, expected }) => {
    const result = await runPreflightMatrix(source, dest, sessionOnly);
    if (expected.ok) {
      expect(result.ok).toBe(true);
    } else {
      expect(result).toMatchObject({ ok: false, refusal: { reason: expected.reason } });
      if (expected.detailContains !== undefined && !result.ok) {
        expect(result.refusal.detail).toContain(expected.detailContains);
      }
    }
  });
});

describe("Pi transcript carry: path rewrite, no credentials copied, and macOS BSD dd fallback", () => {
  let scratch: string;
  let sourceHome: string;
  let sourceConfigDir: string;
  let sourceFile: string;
  let sourceCwd: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "pi-carry-"));
    sourceHome = join(scratch, "alice");
    sourceCwd = join(sourceHome, "GithubProjects", "app");
    sourceConfigDir = join(sourceHome, ".pi", "agent");
    const sessionDir = join(sourceConfigDir, "sessions", encodePiSessionDir(sourceCwd));
    sourceFile = join(sessionDir, `2026-12-09T12-11-03-640Z_${ID}.jsonl`);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sourceConfigDir, "auth.json"), JSON.stringify({ secret: "must-not-move" }));
    await writeFile(
      sourceFile,
      [
        JSON.stringify({ type: "session", version: 3, id: ID, cwd: sourceCwd }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, message: { role: "user", content: `Keep ${sourceHome} literal` } }),
      ].join("\n") + "\n",
    );
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it("rewrites header cwd and encoded folder name, never touches auth.json, and falls back when remote BSD dd rejects oflag=append", async () => {
    const destHome = "/Users/bob";
    const destConfigDir = "/Users/bob/.pi/agent";
    const destCwd = "/Users/bob/GithubProjects/app";
    const expectedDestFile = `/Users/bob/.pi/agent/sessions/${encodePiSessionDir(destCwd)}/2026-12-09T12-11-03-640Z_${ID}.jsonl`;

    const calls: { argv: readonly string[]; stdin?: string }[] = [];
    const writtenContent: string[] = [];

    const hc: Pick<Hc, "exec"> = {
      exec: (argv: readonly string[], options?: HcExecOptions): Promise<HcExecResult> => {
        const stdin = options?.stdin;
        calls.push({ argv: [...argv], ...(stdin === undefined ? {} : { stdin }) });
        if (argv[0] === "dd") {
          return Promise.resolve({ code: 1, stdout: "", stderr: "dd: unknown open flag append\n" });
        }
        if (argv[0] === "sh" && argv[1] === "-c" && argv[2] === 'exec cat >> "$1"') {
          if (stdin !== undefined) writtenContent.push(stdin);
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        if (argv[0] === "test") return Promise.resolve({ code: 1, stdout: "", stderr: "" });
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    };

    const result = await carryTranscript(
      {
        machine: "fa-mac-mini",
        transcript: { file: sourceFile },
        sourceConfigDir,
        sourceHome,
        destConfigDir,
        destHome,
        rewrite: rewritePiTranscript,
        destPathFor: (path) => rewritePiSessionPath(path, sourceConfigDir, destConfigDir, sourceCwd, sourceHome, destHome),
      },
      { hc },
    );

    expect(result.written).toEqual([expectedDestFile]);
    expect(result.written.some((p) => p.includes("auth.json"))).toBe(false);
    expect(calls.some((c) => c.argv.some((tok) => tok.includes("auth.json")))).toBe(false);
    expect(calls.some((c) => c.argv[0] === "sh" && c.argv[2] === 'exec cat >> "$1"')).toBe(true);

    const payload = writtenContent.join("");
    const [line1 = "", line2 = ""] = payload.trim().split("\n");
    expect((JSON.parse(line1) as { cwd: string }).cwd).toBe(destCwd);
    // Body line retains original text verbatim (no blind regex rewrite of message history).
    expect(line2).toContain(`Keep ${sourceHome} literal`);
    // Source file untouched on disk.
    expect(await readFile(sourceFile, "utf8")).toContain(sourceCwd);
  });
});

describe("HcMachine macOS BSD fallbacks", () => {
  it("falls back from GNU realpath/find to BSD realpath/stat when remote is macOS", async () => {
    const replies: string[] = [
      execReply({ code: 1 }, "", "realpath: illegal option -- e\n"),
      execReply({}, "/Users/bob/.pi/agent\n"),
      execReply({ code: 1 }, "", "find: -printf: unknown primary or operator\n"),
      execReply({}, "Regular File\n"),
      execReply({ code: 1 }, "", "find: -printf: unknown primary or operator\n"),
      execReply({}, "Directory\n"),
      execReply({}, "/Users/bob/.pi/agent/sessions/a.jsonl\0/Users/bob/.pi/agent/sessions/sub\0"),
      execReply({}, "Regular File\nDirectory\n"),
    ];
    let idx = 0;
    const seen: string[][] = [];
    const runner: Runner = (_file, args) => {
      seen.push([...args.slice(args.indexOf("--") + 1)]);
      return Promise.resolve(replies[idx++] ?? execReply());
    };

    const machine = new HcMachine("fa-mac-mini", new Hc(runner));
    expect(await machine.realpath("/Users/bob/.pi/agent")).toBe("/Users/bob/.pi/agent");
    expect(await machine.kind("/Users/bob/.pi/agent/sessions/a.jsonl")).toBe("file");
    expect(await machine.entries("/Users/bob/.pi/agent/sessions")).toEqual([
      { path: "/Users/bob/.pi/agent/sessions/a.jsonl", kind: "file" },
      { path: "/Users/bob/.pi/agent/sessions/sub", kind: "dir" },
    ]);

    expect(seen).toEqual([
      ["realpath", "-ez", "--", "/Users/bob/.pi/agent"],
      ["realpath", "--", "/Users/bob/.pi/agent"],
      ["find", "-P", "/Users/bob/.pi/agent/sessions/a.jsonl", "-maxdepth", "0", "-printf", "%y"],
      ["stat", "-f", "%HT", "--", "/Users/bob/.pi/agent/sessions/a.jsonl"],
      ["find", "-H", "/Users/bob/.pi/agent/sessions", "-printf", "%d\\0%y\\0%P\\0"],
      ["stat", "-L", "-f", "%HT", "--", "/Users/bob/.pi/agent/sessions"],
      ["find", "-H", "/Users/bob/.pi/agent/sessions", "-mindepth", "1", "-print0"],
      ["stat", "-f", "%HT", "--", "/Users/bob/.pi/agent/sessions/a.jsonl", "/Users/bob/.pi/agent/sessions/sub"],
    ]);
  });
});

describe("carryGit SSH target safety guard", () => {
  it.each(["-oProxyCommand=id", "user@host;id\n", "user@host extra"])(
    "refuses unsafe sshTarget %j as machine_without_ssh before invoking git",
    async (sshTarget) => {
      const runCalls: string[][] = [];
      const run: Runner = (file, args) => {
        runCalls.push([file, ...args]);
        return Promise.resolve("");
      };
      const hc: Pick<Hc, "exec" | "machines"> = {
        machines: () => Promise.resolve([{ name: "bad", state: "connected", sshTarget }]),
        exec: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
      };

      const outcome = await carryGit({ cwd: "/Users/alice/repo", machine: "bad", id: ID }, { hc, run });
      expect(outcome).toEqual({ status: "refused", reason: "machine_without_ssh" });
      expect(runCalls).toEqual([]);
    },
  );
});

describe("Pi moveSession orchestration with differing home paths and mid-move in-flight rollback", () => {
  const mocks = {
    planSession: vi.fn(),
    preflight: vi.fn(),
    scanNestedGitRepos: vi.fn(),
    preflightGitCarry: vi.fn(),
    carryGit: vi.fn(),
    undoGitCarry: vi.fn(),
    parkSource: vi.fn(),
    preflightTranscriptCarry: vi.fn(),
    carryTranscript: vi.fn(),
    undoTranscriptCarry: vi.fn(),
  };

  it("wires destCwd, destRoot, Pi transcript rewrite, sessionFile confirmation, and rolls back if a tool call goes in flight", async () => {
    vi.resetModules();
    vi.doMock("../../src/session/index.ts", () => ({ planSession: mocks.planSession }));
    vi.doMock("../../src/preflight/index.ts", () => ({
      preflight: mocks.preflight,
      scanNestedGitRepos: mocks.scanNestedGitRepos,
    }));
    vi.doMock("../../src/git-carry/index.ts", () => ({
      preflightGitCarry: mocks.preflightGitCarry,
      carryGit: mocks.carryGit,
      undoGitCarry: mocks.undoGitCarry,
      parkSource: mocks.parkSource,
    }));
    vi.doMock("../../src/transcript-carry/index.ts", async () => {
      const actual = await vi.importActual<typeof transcriptCarryModule>("../../src/transcript-carry/index.ts");
      return {
        ...actual,
        preflightTranscriptCarry: mocks.preflightTranscriptCarry,
        carryTranscript: mocks.carryTranscript,
        undoTranscriptCarry: mocks.undoTranscriptCarry,
      };
    });

    const { moveSession } = await import("../../src/move/index.ts");

    const sourceCwd = "/Users/alice/GithubProjects/app";
    const destCwd = "/Users/bob/GithubProjects/app";
    const destPi = "/opt/homebrew/bin/pi";
    const sourceFile = `/Users/alice/.pi/agent/sessions/${encodePiSessionDir(sourceCwd)}/2026-12-09_${ID}.jsonl`;
    const destFile = `/Users/bob/.pi/agent/sessions/${encodePiSessionDir(destCwd)}/2026-12-09_${ID}.jsonl`;

    const confirmResumed = vi.fn().mockResolvedValue({ ok: true });
    const checkSourceIdle = vi.fn().mockResolvedValue({ ok: true });
    const adapter = { agent: "pi", confirmResumed, checkSourceIdle } as unknown as AgentAdapter;

    const plan: SessionPlan = {
      terminal: "t1wz",
      source: "local",
      machine: "fa-mac-mini",
      cwd: sourceCwd,
      session: { id: ID, configDir: "/Users/alice/.pi/agent", version: "1.8.0" },
      transcript: { file: sourceFile },
      resume: { argv: ["pi", "--model", "anthropic/claude-sonnet-4-5", "--session", ID] },
      relocate: false,
      adapter,
      agent: "pi",
      sourceHome: "/Users/alice",
    };

    const carriedGit = {
      status: "carried" as const,
      machine: "fa-mac-mini",
      source: "local",
      id: ID,
      cwd: destCwd,
      sourceCwd,
      refs: [`refs/hc-teleport/${ID}/head`],
      branch: "main",
      carried: { head: "a", staged: "b", worktree: "c" },
    };
    const carriedTranscript = {
      sourceMachine: "local",
      machine: "fa-mac-mini",
      destConfigDir: "/Users/bob/.pi/agent",
      written: [destFile],
      replaced: [],
      destHomeCount: 0,
    };

    mocks.planSession.mockResolvedValue({ ok: true, plan });
    mocks.preflight.mockResolvedValue({
      ok: true,
      destination: {
        home: "/Users/bob",
        configDir: "/Users/bob/.pi/agent",
        version: "1.8.0",
        executable: destPi,
        cwd: destCwd,
        repoRoot: destCwd,
      },
    });
    mocks.scanNestedGitRepos.mockResolvedValue([]);
    mocks.preflightGitCarry.mockResolvedValue({ ok: true });
    mocks.preflightTranscriptCarry.mockResolvedValue({ ok: true, warnings: [] });
    mocks.carryGit.mockResolvedValue(carriedGit);
    mocks.carryTranscript.mockResolvedValue(carriedTranscript);
    mocks.undoGitCarry.mockResolvedValue(undefined);
    mocks.undoTranscriptCarry.mockResolvedValue(undefined);
    mocks.parkSource.mockResolvedValue({ parked: true });

    // Simulate hc's template capture: any bare argv[0] matching an hc template name (`pi`) fails the test.
    const templates = new Set(["pi"]);
    let templateCaptured = false;
    let launchedArgv: readonly string[] | undefined;

    const hc = {
      terminal: vi.fn((address: string) =>
        Promise.resolve(
          address === "t1wz"
            ? { address, state: "live", status: { state: "idle", app: "pi" } }
            : {
                address,
                argv: launchedArgv ?? [],
                cwd: destCwd,
                state: "live",
                status: { state: "idle", app: "pi" },
                foreground: { argv: ["/opt/homebrew/opt/node/bin/node", destPi], cwd: destCwd, pid: 70 },
              },
        ),
      ),
      run: vi.fn((argv: readonly string[]) => {
        launchedArgv = argv;
        if (templates.has(argv[0] ?? "")) {
          templateCaptured = true;
          return Promise.reject(new Error(`hc template ${argv[0] ?? ""} captured resume launch`));
        }
        return Promise.resolve("fa-mac-mini/t9");
      }),
      wait: vi.fn().mockResolvedValue({ kind: "stopped", status: "idle" }),
      kill: vi.fn().mockResolvedValue({ address: "t1wz", state: "finished" }),
      exec: vi.fn(),
    };

    const outcome = await moveSession(
      { terminal: "t1wz", machine: "fa-mac-mini", timeoutSeconds: 120 },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/alice" },
    );

    expect(outcome).toEqual({ status: "moved", plan, destination: "fa-mac-mini/t9", parked: { parked: true } });
    expect(templateCaptured).toBe(false);
    expect(mocks.carryGit).toHaveBeenCalledWith(
      { cwd: sourceCwd, destCwd, destRoot: destCwd, machine: "fa-mac-mini", id: ID },
      expect.anything(),
    );
    expect(mocks.carryTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        machine: "fa-mac-mini",
        sourceHome: "/Users/alice",
        destHome: "/Users/bob",
        rewrite: expect.any(Function) as unknown,
        destPathFor: expect.any(Function) as unknown,
      }),
      expect.anything(),
    );
    const carryCall = mocks.carryTranscript.mock.calls[0]?.[0] as {
      destPathFor: (sourcePath: string) => string;
      rewrite: (text: string, from: string, to: string) => { text: string; existing: number };
    };
    expect(carryCall.destPathFor(sourceFile)).toBe(destFile);
    const sampleRewritten = carryCall.rewrite(
      `${JSON.stringify({ type: "session", version: 3, id: ID, cwd: sourceCwd })}\n`,
      "/Users/alice",
      "/Users/bob",
    );
    expect(JSON.parse(sampleRewritten.text.trim())).toMatchObject({ cwd: destCwd });
    expect(hc.run).toHaveBeenCalledWith([destPi, "--model", "anthropic/claude-sonnet-4-5", "--session", ID], {
      on: "fa-mac-mini",
      cwd: destCwd,
      keep: true,
    });
    expect(launchedArgv?.[0]?.startsWith("/")).toBe(true);
    expect(confirmResumed).toHaveBeenCalledWith(
      expect.objectContaining({ address: "fa-mac-mini/t9" }),
      { sessionId: ID, configDir: "/Users/bob/.pi/agent", sessionFile: destFile },
      expect.objectContaining({ machine: "fa-mac-mini" }),
    );
    expect(checkSourceIdle).toHaveBeenCalledTimes(1);

    // Defense in depth: missing or relative executable refuses before calling hc.run and rolls back cleanly.
    hc.run.mockClear();
    mocks.preflight.mockResolvedValueOnce({
      ok: true,
      destination: { home: "/Users/bob", configDir: "/Users/bob/.pi/agent", version: "1.8.0", executable: "./pi", cwd: destCwd, repoRoot: destCwd },
    });
    const refusedRelative = await moveSession(
      { terminal: "t1wz", machine: "fa-mac-mini", timeoutSeconds: 120 },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/alice" },
    );
    expect(refusedRelative).toMatchObject({ status: "rolled_back", reason: "dest_executable_missing" });
    expect(hc.run).not.toHaveBeenCalled();

    // Shared-disk relocate + backToSource rollback resolves absolute pi paths on BOTH destination and source.
    hc.run.mockClear();
    const sourcePi = "/Users/alice/.local/bin/pi";
    const relocatePlan: SessionPlan = { ...plan, relocate: true };
    mocks.planSession.mockResolvedValueOnce({ ok: true, plan: relocatePlan });
    mocks.preflight.mockResolvedValueOnce({
      ok: true,
      destination: { home: "/Users/bob", configDir: "/Users/bob/.pi/agent", version: "1.8.0", executable: destPi },
    });
    confirmResumed.mockResolvedValueOnce({ ok: false, refusal: { reason: "session_mismatch", detail: "wrong id" } });
    confirmResumed.mockResolvedValueOnce({ ok: true });
    hc.exec.mockImplementation((argv: readonly string[], options?: HcExecOptions) => {
      if (argv[0] === "herdr-wake") return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      if (argv[0] === "sh" && argv[2] === 'command -v "$1"' && argv[4] === "pi" && options?.on === undefined) {
        return Promise.resolve({ code: 0, stdout: `${sourcePi}\n`, stderr: "" });
      }
      return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
    });

    const relocatedRollback = await moveSession(
      { terminal: "t1wz", machine: "fa-mac-mini", timeoutSeconds: 120 },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/alice" },
    );
    expect(relocatedRollback).toMatchObject({ status: "rolled_back", reason: "not_resumed" });
    expect(hc.run).toHaveBeenNthCalledWith(1, [destPi, "--model", "anthropic/claude-sonnet-4-5", "--session", ID], {
      on: "fa-mac-mini",
      cwd: sourceCwd,
      keep: true,
    });
    expect(hc.run).toHaveBeenNthCalledWith(2, [sourcePi, "--model", "anthropic/claude-sonnet-4-5", "--session", ID], {
      cwd: sourceCwd,
      keep: true,
    });
    expect(templateCaptured).toBe(false);

    // Mid-move in-flight tool call triggers full rollback and leaves source running.
    hc.kill.mockClear();
    mocks.parkSource.mockClear();
    checkSourceIdle.mockResolvedValueOnce({
      ok: false,
      refusal: { reason: "tool_call_in_flight", detail: 'bash (c1) would replay as "No result provided"' },
    });

    const rolled = await moveSession(
      { terminal: "t1wz", machine: "fa-mac-mini", timeoutSeconds: 120 },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/alice" },
    );
    expect(rolled).toEqual({
      status: "rolled_back",
      reason: "tool_call_in_flight",
      detail: 'bash (c1) would replay as "No result provided"',
    });
    expect(hc.kill).toHaveBeenCalledWith("fa-mac-mini/t9");
    expect(hc.kill).not.toHaveBeenCalledWith("t1wz");
    expect(mocks.undoTranscriptCarry).toHaveBeenCalledWith(carriedTranscript, expect.anything());
    expect(mocks.undoGitCarry).toHaveBeenCalledWith(carriedGit, expect.anything());
    expect(mocks.parkSource).not.toHaveBeenCalled();

    vi.doUnmock("../../src/session/index.ts");
    vi.doUnmock("../../src/preflight/index.ts");
    vi.doUnmock("../../src/git-carry/index.ts");
    vi.doUnmock("../../src/transcript-carry/index.ts");
  });

  it("carries immediate labels on hc run, applies deferred name after source stops, handles live name collisions, and never rolls back on label failures", async () => {
    vi.resetModules();
    vi.doMock("../../src/session/index.ts", () => ({ planSession: mocks.planSession }));
    vi.doMock("../../src/preflight/index.ts", () => ({
      preflight: mocks.preflight,
      scanNestedGitRepos: mocks.scanNestedGitRepos,
    }));
    vi.doMock("../../src/git-carry/index.ts", () => ({
      preflightGitCarry: mocks.preflightGitCarry,
      carryGit: mocks.carryGit,
      undoGitCarry: mocks.undoGitCarry,
      parkSource: mocks.parkSource,
    }));
    vi.doMock("../../src/transcript-carry/index.ts", async () => {
      const actual = await vi.importActual<typeof transcriptCarryModule>("../../src/transcript-carry/index.ts");
      return {
        ...actual,
        preflightTranscriptCarry: mocks.preflightTranscriptCarry,
        carryTranscript: mocks.carryTranscript,
        undoTranscriptCarry: mocks.undoTranscriptCarry,
      };
    });

    const { moveSession } = await import("../../src/move/index.ts");
    const { HcError: FreshHcError } = await import("../../src/platform/hc.ts");

    const sourceCwd = "/Users/alice/GithubProjects/app";
    const destCwd = "/Users/bob/GithubProjects/app";
    const destPi = "/opt/homebrew/bin/pi";
    const sourceFile = `/Users/alice/.pi/agent/sessions/${encodePiSessionDir(sourceCwd)}/2026-12-09_${ID}.jsonl`;
    const destFile = `/Users/bob/.pi/agent/sessions/${encodePiSessionDir(destCwd)}/2026-12-09_${ID}.jsonl`;

    const confirmResumed = vi.fn().mockResolvedValue({ ok: true });
    const checkSourceIdle = vi.fn().mockResolvedValue({ ok: true });
    const adapter = { agent: "pi", confirmResumed, checkSourceIdle } as unknown as AgentAdapter;

    const labeledPlan: SessionPlan = {
      terminal: "t1wz",
      source: "local",
      machine: "fa-mac-mini",
      cwd: sourceCwd,
      session: { id: ID, configDir: "/Users/alice/.pi/agent", version: "1.8.0" },
      transcript: { file: sourceFile },
      resume: { argv: ["pi", "--session", ID] },
      relocate: false,
      adapter,
      agent: "pi",
      sourceHome: "/Users/alice",
      labels: {
        carry: { owner: "neo-grok", "teleport.from": "local/t1wz", ticket: "none" },
        deferred: { name: "hc-teleport-throwaway" },
        dropped: [
          { key: "herdr.tab", reason: "source_app_only" },
          { key: "pi.session", reason: "runtime" },
        ],
      },
    };

    const carriedGit = {
      status: "carried" as const,
      machine: "fa-mac-mini",
      source: "local",
      id: ID,
      cwd: destCwd,
      sourceCwd,
      refs: [`refs/hc-teleport/${ID}/head`],
      branch: "main",
      carried: { head: "a", staged: "b", worktree: "c" },
    };
    const carriedTranscript = {
      sourceMachine: "local",
      machine: "fa-mac-mini",
      destConfigDir: "/Users/bob/.pi/agent",
      written: [destFile],
      replaced: [],
      destHomeCount: 0,
    };

    mocks.planSession.mockResolvedValue({ ok: true, plan: labeledPlan });
    mocks.preflight.mockResolvedValue({
      ok: true,
      destination: {
        home: "/Users/bob",
        configDir: "/Users/bob/.pi/agent",
        version: "1.8.0",
        executable: destPi,
        cwd: destCwd,
        repoRoot: destCwd,
      },
    });
    mocks.scanNestedGitRepos.mockResolvedValue([]);
    mocks.preflightGitCarry.mockResolvedValue({ ok: true });
    mocks.preflightTranscriptCarry.mockResolvedValue({ ok: true, warnings: [] });
    mocks.carryGit.mockResolvedValue(carriedGit);
    mocks.carryTranscript.mockResolvedValue(carriedTranscript);
    mocks.undoGitCarry.mockResolvedValue(undefined);
    mocks.undoTranscriptCarry.mockResolvedValue(undefined);
    mocks.parkSource.mockResolvedValue({ parked: true });

    const events: string[] = [];
    const hc = {
      terminal: vi.fn((address: string) =>
        Promise.resolve(
          address === "t1wz"
            ? { address, state: "live", status: { state: "idle", app: "pi" } }
            : {
                address,
                argv: [destPi, "--session", ID],
                cwd: destCwd,
                state: "live",
                status: { state: "idle", app: "pi" },
                foreground: { argv: ["/opt/homebrew/opt/node/bin/node", destPi], cwd: destCwd, pid: 70 },
              },
        ),
      ),
      run: vi.fn((_argv: readonly string[], options?: { labels?: Readonly<Record<string, string>> }) => {
        events.push(`run:${Object.keys(options?.labels ?? {}).join(",")}`);
        return Promise.resolve("fa-mac-mini/t9");
      }),
      wait: vi.fn().mockResolvedValue({ kind: "stopped", status: "idle" }),
      kill: vi.fn((address: string) => {
        events.push(`kill:${address}`);
        return Promise.resolve({ address, state: "finished" });
      }),
      list: vi.fn().mockResolvedValue([]),
      label: vi.fn((address: string, labels: Readonly<Record<string, string>>) => {
        events.push(`label:${address}:${Object.keys(labels).join(",")}`);
        return Promise.resolve();
      }),
      exec: vi.fn(),
    };

    // 1. Happy path: immediate labels go to hc.run, deferred `name` is set strictly AFTER hc.kill(source).
    const moved = await moveSession(
      { terminal: "t1wz", machine: "fa-mac-mini", timeoutSeconds: 120 },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/alice" },
    );
    expect(moved).toEqual({
      status: "moved",
      plan: labeledPlan,
      destination: "fa-mac-mini/t9",
      parked: { parked: true },
      labels: {
        applied: {
          name: "hc-teleport-throwaway",
          owner: "neo-grok",
          "teleport.from": "local/t1wz",
          ticket: "none",
        },
        warnings: [],
      },
    });
    expect(hc.run).toHaveBeenCalledWith([destPi, "--session", ID], {
      on: "fa-mac-mini",
      cwd: destCwd,
      keep: true,
      labels: { owner: "neo-grok", "teleport.from": "local/t1wz", ticket: "none" },
    });
    expect(hc.label).toHaveBeenCalledWith("fa-mac-mini/t9", { name: "hc-teleport-throwaway" });
    expect(events).toEqual([
      "run:owner,teleport.from,ticket",
      "kill:t1wz",
      "label:fa-mac-mini/t9:name",
    ]);

    // 2. Collision handling: another live terminal on destination already uses `name` -> skip with warning, still moved.
    hc.label.mockClear();
    hc.list.mockResolvedValueOnce([{ address: "fa-mac-mini/t4", state: "live" }]);
    const collided = await moveSession(
      { terminal: "t1wz", machine: "fa-mac-mini", timeoutSeconds: 120 },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/alice" },
    );
    expect(collided.status).toBe("moved");
    if (collided.status === "moved") {
      expect(collided.labels?.applied).toEqual({
        owner: "neo-grok",
        "teleport.from": "local/t1wz",
        ticket: "none",
      });
      expect(collided.labels?.warnings[0]).toContain("fa-mac-mini/t4");
    }
    expect(hc.label).not.toHaveBeenCalled();

    // 3. hc.label failure after source stops NEVER rolls back the move; warning is reported.
    hc.list.mockResolvedValue([]);
    hc.label.mockRejectedValueOnce(new FreshHcError('hc label failed: {"error":{"kind":"invalid_params"}}'));
    mocks.undoGitCarry.mockClear();
    mocks.undoTranscriptCarry.mockClear();
    const labelFailed = await moveSession(
      { terminal: "t1wz", machine: "fa-mac-mini", timeoutSeconds: 120 },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/alice" },
    );
    expect(labelFailed.status).toBe("moved");
    if (labelFailed.status === "moved") {
      expect(labelFailed.labels?.warnings[0]).toContain("failed to set label name");
    }
    expect(mocks.undoGitCarry).not.toHaveBeenCalled();
    expect(mocks.undoTranscriptCarry).not.toHaveBeenCalled();

    // 4. hc.run rejecting labels (invalid_params) retries without labels, applies valid ones individually, and NEVER rolls back.
    hc.run.mockClear();
    hc.label.mockClear();
    hc.run
      .mockRejectedValueOnce(new FreshHcError('hc run rejected: {"error":{"kind":"invalid_params"}}'))
      .mockResolvedValueOnce("fa-mac-mini/t9");
    // Batch hc.label fails, then per-label succeeds for owner/name/teleport.from and fails only for ticket.
    hc.label
      .mockRejectedValueOnce(new FreshHcError("batch label error"))
      .mockImplementation((_addr: string, pair: Readonly<Record<string, string>>) =>
        "ticket" in pair ? Promise.reject(new FreshHcError("bad ticket")) : Promise.resolve(),
      );

    const retried = await moveSession(
      { terminal: "t1wz", machine: "fa-mac-mini", timeoutSeconds: 120 },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/alice" },
    );
    expect(retried.status).toBe("moved");
    expect(hc.run).toHaveBeenCalledTimes(2);
    expect(hc.run).toHaveBeenNthCalledWith(2, [destPi, "--session", ID], {
      on: "fa-mac-mini",
      cwd: destCwd,
      keep: true,
    });
    if (retried.status === "moved") {
      expect(retried.labels?.applied).toEqual({
        name: "hc-teleport-throwaway",
        owner: "neo-grok",
        "teleport.from": "local/t1wz",
      });
      expect(retried.labels?.warnings.length).toBeGreaterThanOrEqual(2);
      expect(retried.labels?.warnings.some((w) => w.includes("retried launch without labels"))).toBe(true);
      expect(retried.labels?.warnings.some((w) => w.includes("failed to set label ticket"))).toBe(true);
    }
    expect(mocks.undoGitCarry).not.toHaveBeenCalled();

    vi.doUnmock("../../src/session/index.ts");
    vi.doUnmock("../../src/preflight/index.ts");
    vi.doUnmock("../../src/git-carry/index.ts");
    vi.doUnmock("../../src/transcript-carry/index.ts");
  });

  it("supports --session-only: skips git carry and parking, carries transcript/labels, surfaces nested-repo warnings, rolls back cleanly without git undo, and refuses Claude", async () => {
    vi.resetModules();
    vi.doMock("../../src/session/index.ts", () => ({ planSession: mocks.planSession }));
    vi.doMock("../../src/preflight/index.ts", () => ({
      preflight: mocks.preflight,
      scanNestedGitRepos: mocks.scanNestedGitRepos,
    }));
    vi.doMock("../../src/git-carry/index.ts", () => ({
      preflightGitCarry: mocks.preflightGitCarry,
      carryGit: mocks.carryGit,
      undoGitCarry: mocks.undoGitCarry,
      parkSource: mocks.parkSource,
    }));
    vi.doMock("../../src/transcript-carry/index.ts", async () => {
      const actual = await vi.importActual<typeof transcriptCarryModule>("../../src/transcript-carry/index.ts");
      return {
        ...actual,
        preflightTranscriptCarry: mocks.preflightTranscriptCarry,
        carryTranscript: mocks.carryTranscript,
        undoTranscriptCarry: mocks.undoTranscriptCarry,
      };
    });

    const { moveSession } = await import("../../src/move/index.ts");

    const sourceCwd = "/Users/alice/GithubProjects/wabot-v4-master";
    const destCwd = "/Users/bob/GithubProjects/wabot-v4-master";
    const destPi = "/opt/homebrew/bin/pi";
    const sourceFile = `/Users/alice/.pi/agent/sessions/${encodePiSessionDir(sourceCwd)}/2026-12-09_${ID}.jsonl`;
    const destFile = `/Users/bob/.pi/agent/sessions/${encodePiSessionDir(destCwd)}/2026-12-09_${ID}.jsonl`;

    const confirmResumed = vi.fn().mockResolvedValue({ ok: true });
    const checkSourceIdle = vi.fn().mockResolvedValue({ ok: true });
    const adapter = { agent: "pi", confirmResumed, checkSourceIdle } as unknown as AgentAdapter;

    const plan: SessionPlan = {
      terminal: "t1b",
      source: "fa-mac-mini",
      machine: "local",
      cwd: sourceCwd,
      session: { id: ID, configDir: "/Users/alice/.pi/agent", version: "1.8.0" },
      transcript: { file: sourceFile },
      resume: { argv: ["pi", "--session", ID] },
      relocate: false,
      adapter,
      agent: "pi",
      sourceHome: "/Users/alice",
      labels: {
        carry: { owner: "firdaus", "teleport.from": "fa-mac-mini/t1b" },
        deferred: { name: "wabot-root" },
        dropped: [],
      },
    };
    const carriedTranscript = {
      sourceMachine: "fa-mac-mini",
      machine: "local",
      destConfigDir: "/Users/bob/.pi/agent",
      written: [destFile],
      replaced: [],
      destHomeCount: 0,
    };

    for (const fn of Object.values(mocks)) fn.mockReset();
    mocks.planSession.mockResolvedValue({ ok: true, plan });
    mocks.preflight.mockResolvedValue({
      ok: true,
      destination: {
        home: "/Users/bob",
        configDir: "/Users/bob/.pi/agent",
        version: "1.8.0",
        executable: destPi,
        cwd: destCwd,
      },
    });
    mocks.preflightTranscriptCarry.mockResolvedValue({ ok: true, warnings: [] });
    mocks.scanNestedGitRepos.mockResolvedValue([
      "nested git repo wabot-v4 on fa-mac-mini has uncommitted changes (will NOT be carried by --session-only)",
    ]);
    mocks.carryTranscript.mockResolvedValue(carriedTranscript);
    mocks.undoTranscriptCarry.mockResolvedValue(undefined);

    const hc = {
      terminal: vi.fn((address: string) =>
        Promise.resolve(
          address === "fa-mac-mini/t1b"
            ? { address, state: "live", status: { state: "idle", app: "pi" } }
            : {
                address,
                argv: [destPi, "--session", ID],
                cwd: destCwd,
                state: "live",
                status: { state: "idle", app: "pi" },
                foreground: { argv: ["pi"], cwd: destCwd, pid: 70 },
              },
        ),
      ),
      run: vi.fn().mockResolvedValue("t42"),
      wait: vi.fn().mockResolvedValue({ kind: "stopped", status: "idle" }),
      kill: vi.fn().mockResolvedValue({ address: "fa-mac-mini/t1b", state: "finished" }),
      list: vi.fn().mockResolvedValue([]),
      label: vi.fn().mockResolvedValue(undefined),
      exec: vi.fn(),
    };

    // 1. Happy path: skips git preflight, git carry, and source parking; carries transcript & labels; reports warnings.
    const moved = await moveSession(
      { terminal: "fa-mac-mini/t1b", machine: "local", timeoutSeconds: 120, sessionOnly: true },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/bob" },
    );
    expect(moved).toEqual({
      status: "moved",
      plan,
      destination: "t42",
      sessionOnly: true,
      warnings: [
        "nested git repo wabot-v4 on fa-mac-mini has uncommitted changes (will NOT be carried by --session-only)",
      ],
      labels: {
        applied: { name: "wabot-root", owner: "firdaus", "teleport.from": "fa-mac-mini/t1b" },
        warnings: [],
      },
    });
    expect(mocks.preflightGitCarry).not.toHaveBeenCalled();
    expect(mocks.carryGit).not.toHaveBeenCalled();
    expect(mocks.parkSource).not.toHaveBeenCalled();
    expect(mocks.carryTranscript).toHaveBeenCalledTimes(1);
    expect(hc.kill).toHaveBeenCalledWith("fa-mac-mini/t1b");
    expect(hc.label).toHaveBeenCalledWith("t42", { name: "wabot-root" });

    // 2. Rollback in session-only mode: kills destination terminal & undoes transcript, NEVER calls undoGitCarry or parkSource.
    hc.kill.mockClear();
    mocks.undoTranscriptCarry.mockClear();
    mocks.undoGitCarry.mockClear();
    checkSourceIdle.mockResolvedValueOnce({
      ok: false,
      refusal: { reason: "tool_call_in_flight", detail: "bash (c1) in flight" },
    });

    const rolled = await moveSession(
      { terminal: "fa-mac-mini/t1b", machine: "local", timeoutSeconds: 120, sessionOnly: true },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/bob" },
    );
    expect(rolled).toEqual({
      status: "rolled_back",
      reason: "tool_call_in_flight",
      detail: "bash (c1) in flight",
    });
    expect(hc.kill).toHaveBeenCalledWith("t42");
    expect(hc.kill).not.toHaveBeenCalledWith("fa-mac-mini/t1b");
    expect(mocks.undoTranscriptCarry).toHaveBeenCalledWith(carriedTranscript, expect.anything());
    expect(mocks.undoGitCarry).not.toHaveBeenCalled();
    expect(mocks.parkSource).not.toHaveBeenCalled();

    // 3. Claude terminal with --session-only refuses session_only_unsupported before preflight or any mutation.
    mocks.preflight.mockClear();
    const claudePlan: SessionPlan = { ...plan };
    delete claudePlan.agent;
    mocks.planSession.mockResolvedValueOnce({ ok: true, plan: claudePlan });
    const claudeRefused = await moveSession(
      { terminal: "t6c", machine: "fa-mac-mini", timeoutSeconds: 120, sessionOnly: true },
      { hc: hc as unknown as Hc, run: vi.fn(), home: "/Users/bob" },
    );
    expect(claudeRefused).toMatchObject({
      status: "refused",
      refusal: { reason: "session_only_unsupported" },
    });
    expect(mocks.preflight).not.toHaveBeenCalled();

    vi.doUnmock("../../src/session/index.ts");
    vi.doUnmock("../../src/preflight/index.ts");
    vi.doUnmock("../../src/git-carry/index.ts");
    vi.doUnmock("../../src/transcript-carry/index.ts");
  });
});
