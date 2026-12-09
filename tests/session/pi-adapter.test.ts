import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HcTerminal } from "../../src/platform/hc.ts";
import { LocalMachine, type ExecResult } from "../../src/platform/machine.ts";
import type { RemoteRun } from "../../src/session/agent-adapter.ts";
import { PiAdapter } from "../../src/session/pi-adapter.ts";
import { encodePiSessionDir } from "../../src/session/pi-transcript.ts";

const ID = "01a25ab6-de57-74e0-9514-f51c0b3f3f99";
const OTHER_ID = "09e11b42-f5c1-4c38-99f1-dd1d8b00355c";

class FakePiMachine extends LocalMachine {
  readonly #home: string;
  readonly #piVersion: string | undefined;

  constructor(home: string, piVersion: string | undefined = "1.8.0") {
    super();
    this.#home = home;
    this.#piVersion = piVersion;
  }

  override home(): Promise<string> {
    return Promise.resolve(this.#home);
  }

  override exec(argv: readonly string[]): Promise<ExecResult> {
    if (argv[1] === "--version" && (argv[0] === "pi" || argv[0]?.endsWith("/pi") === true)) {
      return Promise.resolve(
        this.#piVersion === undefined
          ? { code: 127, stdout: "", stderr: "pi: not found" }
          : { code: 0, stdout: `${this.#piVersion}\n`, stderr: "" },
      );
    }
    return super.exec(argv);
  }
}

function piTerminal(overrides: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: "t1wz",
    argv: ["pi", "--model", "antigravity/gemini-4-neon"],
    cwd: "/Users/alice/GithubProjects/app",
    state: "live",
    exit_code: undefined,
    status: { state: "idle", app: "pi" },
    foreground: {
      argv: ["pi", "", ""],
      cwd: "/Users/alice/GithubProjects/app",
      pid: 84463,
    },
    ...overrides,
  };
}

function sessionJsonl(cwd: string, lines: readonly Record<string, unknown>[] = [], id: string = ID): string {
  const header = { type: "session", version: 3, id, timestamp: "2026-12-09T12:11:03.640Z", cwd };
  return [header, ...lines].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

let scratch: string;
let home: string;
let cwd: string;
let configDir: string;
let sessionDir: string;
let sessionFile: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "pi-adapter-"));
  home = join(scratch, "home");
  cwd = join(home, "GithubProjects", "app");
  configDir = join(home, ".pi", "agent");
  sessionDir = join(configDir, "sessions", encodePiSessionDir(cwd));
  sessionFile = join(sessionDir, `2026-12-09T12-11-03-640Z_${ID}.jsonl`);
  await mkdir(sessionDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  // Place realistic credential/config siblings that must never be selected or carried.
  await writeFile(join(configDir, "auth.json"), JSON.stringify({ xai: { token: "secret" } }));
  await writeFile(join(configDir, "models.json"), "{}");
  await writeFile(join(configDir, "settings.json"), "{}");
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("PiAdapter.recognizes", () => {
  it("recognizes pi by foreground basename or node + OSC 7501 app=pi", () => {
    const adapter = new PiAdapter(new FakePiMachine(home));
    expect(adapter.recognizes(piTerminal())).toBe(true);
    expect(
      adapter.recognizes(
        piTerminal({ foreground: { argv: ["/Users/alice/.local/bin/pi"], cwd, pid: 1 }, status: { state: "idle" } }),
      ),
    ).toBe(true);
    expect(
      adapter.recognizes(
        piTerminal({ foreground: { argv: ["node", "/opt/pi/cli.js"], cwd, pid: 1 }, status: { state: "idle", app: "pi" } }),
      ),
    ).toBe(true);
  });

  it("does not recognize claude, plain shells, or unrelated node processes", () => {
    const adapter = new PiAdapter(new FakePiMachine(home));
    expect(adapter.recognizes(piTerminal({ foreground: { argv: ["claude"], cwd, pid: 1 }, status: { state: "idle", app: "claude-code" } }))).toBe(false);
    expect(adapter.recognizes(piTerminal({ foreground: { argv: ["/bin/zsh"], cwd, pid: 1 }, status: undefined }))).toBe(false);
    expect(adapter.recognizes(piTerminal({ foreground: { argv: ["node", "server.js"], cwd, pid: 1 }, status: { state: "idle" } }))).toBe(false);
    expect(adapter.recognizes(piTerminal({ foreground: undefined }))).toBe(false);
  });
});

describe("PiAdapter.findSession", () => {
  it("discovers the session from OSC 7577 resume metadata", async () => {
    await writeFile(sessionFile, sessionJsonl(cwd));
    await writeFile(join(sessionDir, `2026-12-08T00-00-00-000Z_${OTHER_ID}.jsonl`), sessionJsonl(cwd, [], OTHER_ID));

    const adapter = new PiAdapter(new FakePiMachine(home));
    const result = await adapter.findSession(
      piTerminal({ cwd, foreground: { argv: ["pi"], cwd, pid: 10 }, resume: { argv: ["pi", "--session", ID] } }),
    );

    expect(result).toEqual({
      ok: true,
      session: { id: ID, configDir, version: "1.8.0", transcript: { file: sessionFile } },
    });
  });

  it("discovers the session from the pi.session terminal label", async () => {
    await writeFile(sessionFile, sessionJsonl(cwd));
    const adapter = new PiAdapter(new FakePiMachine(home));

    const result = await adapter.findSession(
      piTerminal({ cwd, foreground: { argv: ["pi"], cwd, pid: 10 }, labels: { "pi.session": sessionFile } }),
    );

    expect(result).toEqual({
      ok: true,
      session: { id: ID, configDir, version: "1.8.0", transcript: { file: sessionFile } },
    });
  });

  it("discovers the session from explicit --session in unwrapped Herdr App argv", async () => {
    await writeFile(sessionFile, sessionJsonl(cwd));
    const adapter = new PiAdapter(new FakePiMachine(home));

    const result = await adapter.findSession(
      piTerminal({
        cwd,
        argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "pi", "--session", ID],
        foreground: { argv: ["pi"], cwd, pid: 10 },
      }),
    );

    expect(result.ok && result.session.id).toBe(ID);
    expect(result.ok && result.session.transcript).toEqual({ file: sessionFile });
  });

  it("discovers the only session file when no explicit label or selector is present, and refuses ambiguity when multiple exist", async () => {
    await writeFile(sessionFile, sessionJsonl(cwd));
    const adapter = new PiAdapter(new FakePiMachine(home));
    const baseTerminal = piTerminal({ cwd, argv: ["pi"], foreground: { argv: ["pi"], cwd, pid: 10 } });

    const single = await adapter.findSession(baseTerminal);
    expect(single.ok && single.session.id).toBe(ID);

    await writeFile(join(sessionDir, `2026-12-08T00-00-00-000Z_${OTHER_ID}.jsonl`), sessionJsonl(cwd, [], OTHER_ID));
    const ambiguous = await adapter.findSession(baseTerminal);
    expect(ambiguous).toMatchObject({ ok: false, refusal: { reason: "session_ambiguous" } });
  });

  it("refuses tool_call_in_flight when a tool call has no toolResult, and allows planning when requireIdle is false", async () => {
    const inFlight = sessionJsonl(cwd, [
      {
        type: "message",
        id: "a1",
        parentId: null,
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "call_99", name: "bash", arguments: { command: "sleep 30" } }],
        },
      },
    ]);
    await writeFile(sessionFile, inFlight);
    const adapter = new PiAdapter(new FakePiMachine(home));
    const terminal = piTerminal({ cwd, foreground: { argv: ["pi"], cwd, pid: 10 }, labels: { "pi.session": sessionFile } });

    const refused = await adapter.findSession(terminal);
    expect(refused).toMatchObject({
      ok: false,
      refusal: {
        reason: "tool_call_in_flight",
        detail: expect.stringContaining("No result provided") as string,
      },
    });
    if (!refused.ok) expect(refused.refusal.detail).toContain("bash (call_99)");

    const detachedPlan = await adapter.findSession(terminal, { requireIdle: false });
    expect(detachedPlan.ok).toBe(true);
  });

  it("re-checks in-flight tool calls via checkSourceIdle right before stopping source", async () => {
    await writeFile(sessionFile, sessionJsonl(cwd));
    const adapter = new PiAdapter(new FakePiMachine(home));
    const terminal = piTerminal({ cwd, foreground: { argv: ["pi"], cwd, pid: 10 }, labels: { "pi.session": sessionFile } });

    expect(await adapter.checkSourceIdle(terminal, { id: ID, transcriptFile: sessionFile })).toEqual({ ok: true });

    await writeFile(
      sessionFile,
      sessionJsonl(cwd, [
        {
          type: "message",
          id: "a1",
          parentId: null,
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "call_live", name: "edit" }],
          },
        },
      ]),
    );
    expect(await adapter.checkSourceIdle(terminal, { id: ID, transcriptFile: sessionFile })).toMatchObject({
      ok: false,
      refusal: { reason: "tool_call_in_flight" },
    });
  });

  it("refuses credential files and symlinks in pi.session label", async () => {
    const adapter = new PiAdapter(new FakePiMachine(home));
    const authLabel = piTerminal({
      cwd,
      foreground: { argv: ["pi"], cwd, pid: 10 },
      labels: { "pi.session": join(configDir, "auth.json") },
    });
    expect(await adapter.findSession(authLabel)).toMatchObject({
      ok: false,
      refusal: { reason: "session_label_unreadable" },
    });

    const symlinkFile = join(sessionDir, `2026-12-09T12-11-03-640Z_${ID}.jsonl`);
    await symlink(join(configDir, "auth.json"), symlinkFile);
    const linkLabel = piTerminal({
      cwd,
      foreground: { argv: ["pi"], cwd, pid: 10 },
      labels: { "pi.session": symlinkFile },
    });
    expect(await adapter.findSession(linkLabel)).toMatchObject({
      ok: false,
      refusal: { reason: "session_unreadable" },
    });
  });

  it("refuses stale session cwd, --no-session, and mismatched session IDs", async () => {
    await writeFile(sessionFile, sessionJsonl("/Users/alice/other-repo"));
    const adapter = new PiAdapter(new FakePiMachine(home));
    const stale = await adapter.findSession(
      piTerminal({ cwd, foreground: { argv: ["pi"], cwd, pid: 10 }, labels: { "pi.session": sessionFile } }),
    );
    expect(stale).toMatchObject({ ok: false, refusal: { reason: "session_registry_stale" } });

    const ephemeral = await adapter.findSession(
      piTerminal({ cwd, argv: ["pi", "--no-session"], foreground: { argv: ["pi"], cwd, pid: 10 } }),
    );
    expect(ephemeral).toMatchObject({ ok: false, refusal: { reason: "no_session" } });

    await writeFile(sessionFile, sessionJsonl(cwd, [], OTHER_ID));
    const mismatch = await adapter.findSession(
      piTerminal({
        cwd,
        argv: ["pi", "--session", ID],
        foreground: { argv: ["pi"], cwd, pid: 10 },
      }),
    );
    expect(mismatch).toMatchObject({ ok: false, refusal: { reason: "session_mismatch" } });
  });
});

describe("PiAdapter.checkDestination and confirmResumed", () => {
  function fakeRemote(handler: (argv: readonly string[]) => { code: number; stdout: string; stderr: string }): RemoteRun {
    return { machine: "mini", run: (argv) => Promise.resolve(handler(argv)) };
  }

  const isCommandV = (argv: readonly string[], name = "pi"): boolean =>
    argv[0] === "sh" && argv[1] === "-c" && argv[2] === 'command -v "$1"' && argv[4] === name;

  it("resolves bare pi to an absolute binary path and accepts matching or newer pi with ~/.pi/agent", async () => {
    const adapter = new PiAdapter(new FakePiMachine(home));
    const seen: string[][] = [];
    const remote = fakeRemote((argv) => {
      seen.push([...argv]);
      if (isCommandV(argv, "pi")) return { code: 0, stdout: "/opt/homebrew/bin/pi\n", stderr: "" };
      if (argv[0] === "/opt/homebrew/bin/pi" && argv[1] === "--version") return { code: 0, stdout: "1.8.0\n", stderr: "" };
      if (argv[0] === "test" && argv[1] === "-d" && argv[2] === "/Users/bob/.pi/agent") return { code: 0, stdout: "", stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    });

    expect(await adapter.checkDestination({ executable: "pi", home: "/Users/bob", sourceVersion: "1.8.0" }, remote)).toEqual({
      ok: true,
      configDir: "/Users/bob/.pi/agent",
      version: "1.8.0",
      executable: "/opt/homebrew/bin/pi",
    });
    // Version check uses the resolved absolute path, never bare `pi`.
    expect(seen).toContainEqual(["/opt/homebrew/bin/pi", "--version"]);
    expect(seen).not.toContainEqual(["pi", "--version"]);
  });

  it("refuses unresolved, relative, bare, or malformed pi paths so hc run cannot match a template", async () => {
    const adapter = new PiAdapter(new FakePiMachine(home));

    const unresolved = fakeRemote((argv) =>
      isCommandV(argv, "pi") ? { code: 1, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "unexpected" },
    );
    expect(await adapter.checkDestination({ executable: "pi", home: "/Users/bob", sourceVersion: "1.8.0" }, unresolved)).toMatchObject({
      ok: false,
      refusal: { reason: "dest_executable_missing" },
    });

    for (const badResolved of ["./pi\n", "pi\n", "bin/pi\n", "\n", "/opt/homebrew/bin/pi\nextra\n", "/opt/homebrew/bin/\n"]) {
      const badRemote = fakeRemote((argv) =>
        isCommandV(argv, "pi") ? { code: 0, stdout: badResolved, stderr: "" } : { code: 0, stdout: "1.8.0\n", stderr: "" },
      );
      expect(await adapter.checkDestination({ executable: "pi", home: "/Users/bob", sourceVersion: "1.8.0" }, badRemote)).toMatchObject({
        ok: false,
        refusal: { reason: "dest_executable_missing" },
      });
    }

    // Relative request executable is refused without executing it.
    const called: string[][] = [];
    const neverExec = fakeRemote((argv) => {
      called.push([...argv]);
      return { code: 0, stdout: "1.8.0\n", stderr: "" };
    });
    expect(await adapter.checkDestination({ executable: "./pi", home: "/Users/bob", sourceVersion: "1.8.0" }, neverExec)).toMatchObject({
      ok: false,
      refusal: { reason: "dest_executable_missing" },
    });
    expect(called).toEqual([]);
  });

  it("refuses older pi, broken pi executable, or missing ~/.pi/agent on destination", async () => {
    const adapter = new PiAdapter(new FakePiMachine(home));
    const older = fakeRemote((argv) => {
      if (isCommandV(argv, "pi")) return { code: 0, stdout: "/opt/homebrew/bin/pi\n", stderr: "" };
      if (argv[0] === "/opt/homebrew/bin/pi") return { code: 0, stdout: "1.7.0\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    });
    expect(await adapter.checkDestination({ executable: "pi", home: "/Users/bob", sourceVersion: "1.8.0" }, older)).toMatchObject({
      ok: false,
      refusal: { reason: "dest_agent_older" },
    });

    const brokenBin = fakeRemote((argv) => {
      if (isCommandV(argv, "pi")) return { code: 0, stdout: "/opt/homebrew/bin/pi\n", stderr: "" };
      return { code: 127, stdout: "", stderr: "pi: not found" };
    });
    expect(await adapter.checkDestination({ executable: "pi", home: "/Users/bob", sourceVersion: "1.8.0" }, brokenBin)).toMatchObject({
      ok: false,
      refusal: { reason: "dest_executable_missing" },
    });

    const missingDir = fakeRemote((argv) => {
      if (isCommandV(argv, "pi")) return { code: 0, stdout: "/opt/homebrew/bin/pi\n", stderr: "" };
      if (argv[0] === "/opt/homebrew/bin/pi") return { code: 0, stdout: "1.8.0\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    });
    expect(await adapter.checkDestination({ executable: "pi", home: "/Users/bob", sourceVersion: "1.8.0" }, missingDir)).toMatchObject({
      ok: false,
      refusal: { reason: "dest_profile_missing" },
    });
  });

  it("confirms a resumed Pi terminal launched with an absolute pi path, node foreground, and OSC 7501 app=pi", async () => {
    const adapter = new PiAdapter(new FakePiMachine(home));
    const destCwd = "/Users/bob/GithubProjects/app";
    const destConfigDir = "/Users/bob/.pi/agent";
    const destFile = `${destConfigDir}/sessions/${encodePiSessionDir(destCwd)}/2026-12-09T12-11-03-640Z_${ID}.jsonl`;
    const headerLine = JSON.stringify({ type: "session", version: 3, id: ID, cwd: destCwd });

    const remote = fakeRemote((argv) => {
      if (argv[0] === "head" && argv[4] === destFile) return { code: 0, stdout: `${headerLine}\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "not found" };
    });

    const destTerminal = piTerminal({
      address: "mini/t9",
      argv: ["/opt/homebrew/bin/pi", "--model", "anthropic/claude-sonnet-4-5", "--session", ID],
      cwd: destCwd,
      status: { app: "pi", state: "idle" },
      foreground: { argv: ["/opt/homebrew/opt/node/bin/node", "/opt/homebrew/bin/pi"], cwd: destCwd, pid: 55 },
    });

    expect(
      await adapter.confirmResumed(destTerminal, { sessionId: ID, configDir: destConfigDir, sessionFile: destFile }, remote),
    ).toEqual({ ok: true });

    // Also succeeds when the destination terminal carries the live pi.session label.
    const labeledDest = piTerminal({
      ...destTerminal,
      labels: { "pi.session": destFile },
    });
    expect(
      await adapter.confirmResumed(labeledDest, { sessionId: ID, configDir: destConfigDir, sessionFile: destFile }, remote),
    ).toEqual({ ok: true });

    // Mismatched session id in header fails confirmation.
    const wrongRemote = fakeRemote(() => ({
      code: 0,
      stdout: `${JSON.stringify({ type: "session", version: 3, id: OTHER_ID, cwd: destCwd })}\n`,
      stderr: "",
    }));
    expect(
      await adapter.confirmResumed(destTerminal, { sessionId: ID, configDir: destConfigDir, sessionFile: destFile }, wrongRemote),
    ).toMatchObject({ ok: false, refusal: { reason: "session_mismatch" } });
  });

  it("prefers live pi.session label over stale launch argv after in-session /new or /resume, but refuses live OSC 7577 disagreement", async () => {
    await writeFile(sessionFile, sessionJsonl(cwd));
    const adapter = new PiAdapter(new FakePiMachine(home));

    const switched = await adapter.findSession(
      piTerminal({
        cwd,
        argv: ["pi", "--session", OTHER_ID],
        foreground: { argv: ["pi"], cwd, pid: 1 },
        labels: { "pi.session": sessionFile },
      }),
    );
    expect(switched).toMatchObject({ ok: true, session: { id: ID, transcript: { file: sessionFile } } });

    const conflictingOsc = await adapter.findSession(
      piTerminal({
        cwd,
        argv: ["pi"],
        foreground: { argv: ["pi"], cwd, pid: 1 },
        labels: { "pi.session": sessionFile },
        resume: { argv: ["pi", "--session", OTHER_ID], cwd },
      }),
    );
    expect(conflictingOsc).toMatchObject({ ok: false, refusal: { reason: "session_mismatch" } });
  });
});
