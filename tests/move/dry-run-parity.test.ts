import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dryRunSession, moveSession, type PiPreMutationRefusalReason } from "../../src/move/index.ts";
import { HcError, type Hc, type HcExecOptions, type HcExecResult, type HcMachine, type HcTerminal } from "../../src/platform/hc.ts";
import { LocalMachine } from "../../src/platform/machine.ts";
import { processRunner, type Runner } from "../../src/platform/process.ts";
import { PiAdapter } from "../../src/session/pi-adapter.ts";
import { encodePiSessionDir } from "../../src/session/pi-transcript.ts";
import { carryTranscript, preflightTranscriptCarry, TranscriptCarryError } from "../../src/transcript-carry/index.ts";

const SESSION_ID = "01a25ab6-de57-74e0-9514-f51c0b3f3f99";
const OTHER_ID = "01a25ab6-de57-74e0-9514-f51c0b3f3f00";

type Harness = {
  scratch: string;
  sourceHome: string;
  destHome: string;
  sourceCwd: string;
  destCwd: string;
  sessionDir: string;
  sessionFile: string;
  destSessionFile: string;
  terminalArg: string;
  machineArg: string;
  sessionOnly: boolean;
  terminal: HcTerminal;
  machines: HcMachine[];
  destPi: string | null;
  destPiVersion: string;
  sourcePiVersion: string | null;
  destSpawnFailGit: boolean;
  mutations: string[];
  makeDeps(): { hc: Hc; run: Runner; home: string };
};

function gitIn(dir: string, home: string, args: readonly string[]): void {
  execFileSync("git", ["-C", dir, ...args], {
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "ignore",
  });
}

async function createHarness(): Promise<Harness> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "parity-")));
  const sourceHome = join(scratch, "macbook");
  const destHome = join(scratch, "macmini");
  const sourceCwd = join(sourceHome, "GithubProjects", "demo");
  const destCwd = join(destHome, "GithubProjects", "demo");
  const sessionDir = join(sourceHome, ".pi", "agent", "sessions", encodePiSessionDir(sourceCwd));
  const sessionFile = join(sessionDir, `2026-12-09T12-11-03-640Z_${SESSION_ID}.jsonl`);
  const destSessionFile = join(
    destHome,
    ".pi",
    "agent",
    "sessions",
    encodePiSessionDir(destCwd),
    `2026-12-09T12-11-03-640Z_${SESSION_ID}.jsonl`,
  );

  await Promise.all([
    mkdir(sessionDir, { recursive: true }),
    mkdir(join(destHome, ".pi", "agent"), { recursive: true }),
    mkdir(sourceCwd, { recursive: true }),
  ]);

  gitIn(sourceCwd, sourceHome, ["init", "-q", "-b", "main"]);
  await writeFile(join(sourceCwd, "README.md"), "hello\n");
  gitIn(sourceCwd, sourceHome, ["add", "-A"]);
  gitIn(sourceCwd, sourceHome, ["commit", "-q", "-m", "initial"]);

  execFileSync("git", ["clone", "-q", sourceCwd, destCwd], {
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: sourceHome, GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "ignore",
  });

  await writeFile(
    sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: SESSION_ID, cwd: sourceCwd }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "hi" } }),
    ].join("\n") + "\n",
  );

  const harness: Harness = {
    scratch,
    sourceHome,
    destHome,
    sourceCwd,
    destCwd,
    sessionDir,
    sessionFile,
    destSessionFile,
    terminalArg: "t1",
    machineArg: "fa-mac-mini",
    sessionOnly: false,
    terminal: {
      address: "t1",
      argv: ["pi", "--model", "anthropic/claude-sonnet-4-5"],
      cwd: sourceCwd,
      state: "live",
      exit_code: undefined,
      status: { app: "pi", state: "done" },
      foreground: { argv: ["pi"], cwd: sourceCwd, pid: 12345 },
      labels: { "pi.session": sessionFile },
    },
    machines: [{ name: "fa-mac-mini", state: "connected", sshTarget: "firdaus@100.124.45.94" }],
    destPi: "/opt/homebrew/bin/pi",
    destPiVersion: "1.8.0",
    sourcePiVersion: "1.8.0",
    destSpawnFailGit: false,
    mutations: [],
    makeDeps() {
      const realRun = processRunner();
      const run: Runner = async (file, args, options) => {
        if (file === "git" && (args.includes("push") || args.includes("fetch") || args.includes("update-ref") || args.includes("commit-tree"))) {
          harness.mutations.push(`local:${file} ${args.join(" ")}`);
        }
        return realRun(file, args, options);
      };

      const execRemote = async (argv: readonly string[], options?: HcExecOptions): Promise<HcExecResult> => {
        const [program = "", ...rest] = argv;
        const on = options?.on;
        if (program === "dd" || program === "mv" || program === "rm" || program === "mkdir" || program === "ln") {
          harness.mutations.push(`remote:${argv.join(" ")}`);
        }
        if (program === "printenv" && rest[0] === "HOME") {
          const home = on === "box-a" ? harness.sourceHome : harness.destHome;
          return { code: 0, stdout: `${home}\n`, stderr: "" };
        }
        if (program === "sh" && rest[0] === "-c" && rest[1] === 'command -v "$1"' && rest[3] === "pi") {
          return harness.destPi === null
            ? { code: 1, stdout: "", stderr: "" }
            : { code: 0, stdout: `${harness.destPi}\n`, stderr: "" };
        }
        if (harness.destPi !== null && program === harness.destPi && rest[0] === "--version") {
          return { code: 0, stdout: `${harness.destPiVersion}\n`, stderr: "" };
        }
        if (program === "pi" && rest[0] === "--version") {
          return harness.sourcePiVersion === null
            ? { code: 1, stdout: "", stderr: "pi: not found\n" }
            : { code: 0, stdout: `${harness.sourcePiVersion}\n`, stderr: "" };
        }
        if (program === "stat") {
          // Different disks unless overridden; BSD stat -f %HT is used by HcMachine.kind() on macOS.
          if (rest[0] === "-f" && rest[1] === "%HT") {
            try {
              const stdout = await realRun(program, rest);
              return { code: 0, stdout, stderr: "" };
            } catch (error) {
              return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
            }
          }
          return { code: 1, stdout: "", stderr: "stat: No such file or directory\n" };
        }
        if (program === "git" && harness.destSpawnFailGit) {
          throw new HcError('hc exec git: {"error":{"kind":"spawn_failed","message":"cannot start git"}}');
        }
        if (program === "git" || program === "test" || program === "realpath" || program === "find") {
          try {
            const stdout = await realRun(program, rest);
            return { code: 0, stdout, stderr: "" };
          } catch (error) {
            return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
          }
        }
        return { code: 1, stdout: "", stderr: `unexpected remote command: ${argv.join(" ")}` };
      };

      const hc = {
        terminal: () => Promise.resolve(harness.terminal),
        machines: () => Promise.resolve(harness.machines),
        list: () => Promise.resolve([]),
        exec: (argv: readonly string[], options?: HcExecOptions): Promise<HcExecResult> => execRemote(argv, options),
        readFile: (path: string) => new LocalMachine().readFile(path),
        writeFile: (path: string) => {
          harness.mutations.push(`hc.writeFile:${path}`);
          return Promise.resolve();
        },
        run: (argv: readonly string[]) => {
          harness.mutations.push(`hc.run:${argv.join(" ")}`);
          return Promise.resolve("fa-mac-mini/t99");
        },
        kill: (address: string) => {
          harness.mutations.push(`hc.kill:${address}`);
          return Promise.resolve({ address, state: "finished" });
        },
        label: (address: string) => {
          harness.mutations.push(`hc.label:${address}`);
          return Promise.resolve();
        },
        wait: () => {
          harness.mutations.push("hc.wait");
          return Promise.resolve({ kind: "stopped" as const, status: "idle" as const });
        },
      } as unknown as Hc;

      // Intercept LocalMachine.exec for `pi --version` on the source machine so tests do not depend on installed host `pi`.
      vi.spyOn(LocalMachine.prototype, "exec").mockImplementation(async function (
        this: LocalMachine,
        argv: readonly string[],
        options,
      ) {
        if (argv[0] === "pi" && argv[1] === "--version") {
          return harness.sourcePiVersion === null
            ? { code: 1, stdout: "", stderr: "pi: not found\n" }
            : { code: 0, stdout: `${harness.sourcePiVersion}\n`, stderr: "" };
        }
        const [program = "", ...rest] = argv;
        try {
          const stdout = await realRun(program, rest, {
            ...(options?.timeoutSeconds === undefined ? {} : { timeoutMs: options.timeoutSeconds * 1000 }),
          });
          return { code: 0, stdout, stderr: "" };
        } catch (error) {
          return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
        }
      });

      return { hc, run, home: harness.sourceHome };
    },
  };
  return harness;
}

type EndToEndCase = {
  kind: "e2e";
  setup(h: Harness): Promise<void> | void;
};

type DefenseInDepthCase = {
  kind: "defense";
  /** Exercises a refusal that is normally shadowed by earlier adapter validation, proving dry-run and real carry agree. */
  verify(h: Harness): Promise<void>;
};

type ParityCase = EndToEndCase | DefenseInDepthCase;

/**
 * Compile-time exhaustive registry of EVERY pre-mutation refusal reason in `src/` for Pi moves.
 * Adding a new refusal code to `SessionRefusal`, `PreflightRefusalReason`, `GitCarryRefusal`, or
 * `TranscriptPreflightRefusalReason` fails `npm run typecheck` until it is added here and verified
 * to behave identically in `--dry-run` and `moveSession`.
 */
const PARITY_CASES = {
  terminal_not_running: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, state: "exited", exit_code: 0 };
    },
  },
  not_idle: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, status: { app: "pi", state: "working" } };
    },
  },
  unknown_machine: {
    kind: "e2e",
    setup: (h) => {
      h.machineArg = "ghost-box";
    },
  },
  machine_unreachable: {
    kind: "e2e",
    setup: (h) => {
      h.machines = [{ name: "fa-mac-mini", state: "unreachable", sshTarget: "firdaus@100.124.45.94" }];
    },
  },
  same_machine: {
    kind: "e2e",
    setup: (h) => {
      h.machineArg = "local";
    },
  },
  mac_not_an_end: {
    kind: "e2e",
    setup: (h) => {
      h.terminalArg = "box-a/t1";
      h.machineArg = "box-b";
      h.terminal = { ...h.terminal, address: "box-a/t1" };
      h.machines = [
        { name: "box-a", state: "connected", sshTarget: "u@a" },
        { name: "box-b", state: "connected", sshTarget: "u@b" },
      ];
    },
  },
  local_name_taken: {
    kind: "e2e",
    setup: (h) => {
      h.machines = [...h.machines, { name: "local", state: "connected" }];
    },
  },
  not_claude: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, status: { state: "idle" }, foreground: { argv: ["vim"], cwd: h.sourceCwd, pid: 12 } };
    },
  },
  not_pi: {
    kind: "defense",
    verify: async (h) => {
      const adapter = new PiAdapter(new LocalMachine());
      const result = await adapter.findSession({
        ...h.terminal,
        foreground: { argv: ["vim"], cwd: h.sourceCwd, pid: 12 },
      });
      expect(result).toMatchObject({ ok: false, refusal: { reason: "not_pi" } });
    },
  },
  no_session: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, argv: ["pi", "--no-session"] };
    },
  },
  session_ambiguous: {
    kind: "e2e",
    setup: async (h) => {
      await writeFile(
        join(h.sessionDir, `2026-12-09T12-12-00-000Z_${OTHER_ID}.jsonl`),
        `${JSON.stringify({ type: "session", version: 3, id: OTHER_ID, cwd: h.sourceCwd })}\n`,
      );
      const withoutLabels: HcTerminal = { ...h.terminal };
      delete withoutLabels.labels;
      h.terminal = withoutLabels;
    },
  },
  session_label_unreadable: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, labels: { "pi.session": join(h.sourceHome, ".pi", "agent", "auth.json") } };
    },
  },
  session_registry_unreadable: {
    kind: "e2e",
    setup: async (h) => {
      await writeFile(h.sessionFile, "{not valid json\n");
    },
  },
  session_registry_stale: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, foreground: { argv: ["pi"], cwd: "/elsewhere", pid: 12345 } };
    },
  },
  session_unreadable: {
    kind: "e2e",
    setup: async (h) => {
      const link = join(h.sessionDir, `2026-12-09T12-13-00-000Z_${OTHER_ID}.jsonl`);
      await symlink(h.sessionFile, link);
      h.terminal = { ...h.terminal, labels: { "pi.session": link } };
    },
  },
  session_mismatch: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, resume: { argv: ["pi", "--session", OTHER_ID] } };
    },
  },
  tool_call_in_flight: {
    kind: "e2e",
    setup: async (h) => {
      await writeFile(
        h.sessionFile,
        [
          JSON.stringify({ type: "session", version: 3, id: SESSION_ID, cwd: h.sourceCwd }),
          JSON.stringify({
            type: "message",
            id: "a1",
            parentId: null,
            message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "bash" }] },
          }),
        ].join("\n") + "\n",
      );
    },
  },
  flag_not_allowed: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, argv: ["pi", "--api-key", "sk-nope"] };
    },
  },
  flag_missing_value: {
    kind: "e2e",
    setup: (h) => {
      h.terminal = { ...h.terminal, argv: ["pi", "--model"] };
    },
  },
  session_only_unsupported: {
    kind: "e2e",
    setup: async (h) => {
      h.sessionOnly = true;
      const claudeDir = join(h.sourceHome, ".claude", "sessions");
      await mkdir(claudeDir, { recursive: true });
      await writeFile(
        join(claudeDir, "12345.json"),
        JSON.stringify({ pid: 12345, sessionId: SESSION_ID, cwd: h.sourceCwd, version: "2.1.321" }),
      );
      h.terminal = {
        ...h.terminal,
        argv: ["claude"],
        status: { app: "claude-code", state: "done" },
        foreground: { argv: ["claude"], cwd: h.sourceCwd, pid: 12345 },
        labels: {},
      };
    },
  },
  source_cwd_missing: {
    kind: "e2e",
    setup: async (h) => {
      await rm(h.sourceCwd, { recursive: true, force: true });
    },
  },
  dest_cwd_missing: {
    kind: "e2e",
    setup: async (h) => {
      await rm(h.destCwd, { recursive: true, force: true });
    },
  },
  not_a_repo: {
    kind: "e2e",
    setup: async (h) => {
      await rm(join(h.sourceCwd, ".git"), { recursive: true, force: true });
      await rm(join(h.destCwd, ".git"), { recursive: true, force: true });
    },
  },
  git_state_mismatch: {
    kind: "e2e",
    setup: async (h) => {
      await rm(join(h.destCwd, ".git"), { recursive: true, force: true });
    },
  },
  session_only_in_git_repo: {
    kind: "e2e",
    setup: (h) => {
      h.sessionOnly = true;
    },
  },
  dest_repo_missing: {
    kind: "e2e",
    setup: (h) => {
      h.destSpawnFailGit = true;
    },
  },
  dest_executable_missing: {
    kind: "e2e",
    setup: (h) => {
      h.destPi = null;
    },
  },
  dest_profile_missing: {
    kind: "e2e",
    setup: async (h) => {
      await rm(join(h.destHome, ".pi", "agent"), { recursive: true, force: true });
    },
  },
  dest_agent_older: {
    kind: "e2e",
    setup: (h) => {
      h.destPiVersion = "1.7.9";
    },
  },
  dest_agent_version_unknown: {
    kind: "e2e",
    setup: (h) => {
      h.destPiVersion = "unknown";
    },
  },
  machine_without_ssh: {
    kind: "e2e",
    setup: (h) => {
      h.machines = [{ name: "fa-mac-mini", state: "connected" }];
    },
  },
  source_detached: {
    kind: "e2e",
    setup: (h) => {
      gitIn(h.sourceCwd, h.sourceHome, ["checkout", "-q", "--detach", "HEAD"]);
    },
  },
  source_no_commit: {
    kind: "e2e",
    setup: async (h) => {
      await rm(join(h.sourceCwd, ".git"), { recursive: true, force: true });
      gitIn(h.sourceCwd, h.sourceHome, ["init", "-q", "-b", "main"]);
    },
  },
  dest_dirty: {
    kind: "e2e",
    setup: async (h) => {
      await writeFile(join(h.destCwd, "uncommitted.txt"), "dirty\n");
    },
  },
  dest_diverged: {
    kind: "e2e",
    setup: async (h) => {
      await writeFile(join(h.destCwd, "dest-only.txt"), "ahead\n");
      gitIn(h.destCwd, h.destHome, ["add", "-A"]);
      gitIn(h.destCwd, h.destHome, ["commit", "-q", "-m", "dest-only"]);
    },
  },
  transcript_line_too_long: {
    kind: "e2e",
    setup: async (h) => {
      const huge = "x".repeat(7 * 1024 * 1024 + 64);
      await writeFile(
        h.sessionFile,
        [
          JSON.stringify({ type: "session", version: 3, id: SESSION_ID, cwd: h.sourceCwd }),
          JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: huge } }),
        ].join("\n") + "\n",
      );
    },
  },
  dest_transcript_conflict: {
    kind: "e2e",
    setup: async (h) => {
      await mkdir(h.destSessionFile, { recursive: true });
    },
  },
  transcript_outside_config: {
    kind: "defense",
    verify: async (h) => {
      const req = {
        machine: "fa-mac-mini",
        transcript: { file: join(h.sourceHome, "escape.jsonl") },
        sourceConfigDir: join(h.sourceHome, ".pi", "agent"),
        sourceHome: h.sourceHome,
        destConfigDir: join(h.destHome, ".pi", "agent"),
        destHome: h.destHome,
      };
      const deps = h.makeDeps();
      const pre = await preflightTranscriptCarry(req, { hc: deps.hc });
      expect(pre).toMatchObject({ ok: false, refusal: { reason: "transcript_outside_config" } });
      await expect(carryTranscript(req, { hc: deps.hc })).rejects.toThrow(TranscriptCarryError);
    },
  },
  transcript_missing: {
    kind: "defense",
    verify: async (h) => {
      await rm(h.sessionFile);
      const req = {
        machine: "fa-mac-mini",
        transcript: { file: h.sessionFile },
        sourceConfigDir: join(h.sourceHome, ".pi", "agent"),
        sourceHome: h.sourceHome,
        destConfigDir: join(h.destHome, ".pi", "agent"),
        destHome: h.destHome,
      };
      const deps = h.makeDeps();
      const pre = await preflightTranscriptCarry(req, { hc: deps.hc });
      expect(pre).toMatchObject({ ok: false, refusal: { reason: "transcript_missing" } });
      await expect(carryTranscript(req, { hc: deps.hc })).rejects.toThrow(TranscriptCarryError);
    },
  },
  transcript_not_text: {
    kind: "defense",
    verify: async (h) => {
      await writeFile(h.sessionFile, Buffer.from([0xff, 0xfe, 0x00, 0x80]));
      const req = {
        machine: "fa-mac-mini",
        transcript: { file: h.sessionFile },
        sourceConfigDir: join(h.sourceHome, ".pi", "agent"),
        sourceHome: h.sourceHome,
        destConfigDir: join(h.destHome, ".pi", "agent"),
        destHome: h.destHome,
      };
      const deps = h.makeDeps();
      const pre = await preflightTranscriptCarry(req, { hc: deps.hc });
      expect(pre).toMatchObject({ ok: false, refusal: { reason: "transcript_not_text" } });
      await expect(carryTranscript(req, { hc: deps.hc })).rejects.toThrow(TranscriptCarryError);
    },
  },
} satisfies Record<PiPreMutationRefusalReason, ParityCase>;

const ALL_REASONS = Object.keys(PARITY_CASES) as PiPreMutationRefusalReason[];

let harness: Harness;

beforeEach(async () => {
  harness = await createHarness();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(harness.scratch, { recursive: true, force: true });
});

describe("Pi dry-run vs real move pre-mutation refusal parity", () => {
  it.each(ALL_REASONS)("dry-run and moveSession agree on refusal %s with zero mutations", async (reason) => {
    const scenario = PARITY_CASES[reason];
    if (scenario.kind === "defense") {
      await scenario.verify(harness);
      expect(harness.mutations).toEqual([]);
      return;
    }

    await scenario.setup(harness);
    const deps = harness.makeDeps();
    const request = {
      terminal: harness.terminalArg,
      machine: harness.machineArg,
      ...(harness.sessionOnly ? { sessionOnly: true } : {}),
    };

    const dry = await dryRunSession(request, deps);
    const move = await moveSession({ ...request, timeoutSeconds: 120 }, deps);

    expect(dry.ok).toBe(false);
    expect(move.status).toBe("refused");
    if (!dry.ok && move.status === "refused") {
      expect(dry.refusal.reason).toBe(reason);
      expect(move.refusal.reason).toBe(reason);
      expect(dry.refusal.detail).toBe(move.refusal.detail);
    }
    expect(harness.mutations).toEqual([]);
  });

  it("dry-run emits destination file collision warning without mutating either side", async () => {
    await mkdir(dirname(harness.destSessionFile), { recursive: true });
    await writeFile(
      harness.destSessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: SESSION_ID, cwd: harness.destCwd })}\n`,
    );
    const deps = harness.makeDeps();

    const dry = await dryRunSession({ terminal: harness.terminalArg, machine: harness.machineArg }, deps);
    expect(dry.ok).toBe(true);
    if (dry.ok) {
      expect(dry.warnings.some((w) => w.includes("destination session file already exists"))).toBe(true);
    }
    expect(harness.mutations).toEqual([]);
  });
});

describe("dest_dirty refusal names the dirty entries, in dry-run and in the real move", () => {
  const request = () => ({ terminal: harness.terminalArg, machine: harness.machineArg });

  it("lists the status code and path of each entry, capped at 10 with +N more", async () => {
    await writeFile(join(harness.destCwd, ".hc-dirty-probe"), "probe\n");
    for (let i = 1; i <= 12; i++) {
      await writeFile(join(harness.destCwd, `u${String(i).padStart(2, "0")}.txt`), "x\n");
    }
    const deps = harness.makeDeps();

    const dry = await dryRunSession(request(), deps);
    const move = await moveSession({ ...request(), timeoutSeconds: 120 }, deps);

    expect(dry.ok).toBe(false);
    expect(move.status).toBe("refused");
    if (dry.ok || move.status !== "refused") return;
    expect(dry.refusal).toEqual(move.refusal);
    expect(dry.refusal.reason).toBe("dest_dirty");
    expect(dry.refusal.detail).toBe(
      "the destination checkout has uncommitted changes: ? .hc-dirty-probe, ? u01.txt, ? u02.txt, ? u03.txt, ? u04.txt, ? u05.txt, ? u06.txt, ? u07.txt, ? u08.txt, ? u09.txt, +3 more; commit, stash, or ignore these",
    );
    expect(dry.refusal).toMatchObject({
      dirty: [
        { code: "?", path: ".hc-dirty-probe" },
        ...Array.from({ length: 9 }, (_, i) => ({ code: "?", path: `u${String(i + 1).padStart(2, "0")}.txt` })),
      ],
      dirtyMore: 3,
    });
    expect(JSON.stringify(dry.refusal)).not.toContain("probe\\n");
    expect(harness.mutations).toEqual([]);
  });

  it("reports a modified tracked file with its porcelain code", async () => {
    await writeFile(join(harness.destCwd, "README.md"), "changed\n");
    const deps = harness.makeDeps();

    const dry = await dryRunSession(request(), deps);

    expect(dry.ok).toBe(false);
    if (dry.ok) return;
    expect(dry.refusal.detail).toBe(
      "the destination checkout has uncommitted changes: .M README.md; commit, stash, or ignore these",
    );
  });

  it("a clean destination is not refused and carries no dirty detail", async () => {
    const deps = harness.makeDeps();

    const dry = await dryRunSession(request(), deps);

    expect(dry.ok).toBe(true);
    expect(JSON.stringify(dry)).not.toContain("dirty");
  });
});
