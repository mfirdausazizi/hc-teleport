import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodePiSessionDir } from "../../src/session/pi-transcript.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const CLI = join(ROOT, "src", "app", "cli.ts");
const SESSION_ID = "01a25ab6-de57-74e0-9514-f51c0b3f3f99";

type Run = { code: number; stdout: string; stderr: string };

let scratch: string;
let home: string;
let remoteHome: string;
let bin: string;
let state: string;
let cwd: string;
let remoteCwd: string;
let sessionFile: string;
let destSessionFile: string;

async function script(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

function gitIn(dir: string, args: readonly string[]): void {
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

async function initRepo(dir: string, fileName = "README.md", content = "hello\n"): Promise<void> {
  await mkdir(dir, { recursive: true });
  gitIn(dir, ["init", "-q", "-b", "main"]);
  await writeFile(join(dir, fileName), content);
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", "-q", "-m", "initial"]);
}

function cli(args: readonly string[], extraEnv: Record<string, string> = {}): Promise<Run> {
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, FAKE_STATE: state, ...extraEnv };
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

async function tree(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).sort();
}

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-dry-run-")));
  home = join(scratch, "macbook");
  remoteHome = join(scratch, "macmini");
  bin = join(scratch, "bin");
  state = join(scratch, "state");
  cwd = join(home, "GithubProjects", "demo-app");
  remoteCwd = join(remoteHome, "GithubProjects", "demo-app");
  const sessionDir = join(home, ".pi", "agent", "sessions", encodePiSessionDir(cwd));
  sessionFile = join(sessionDir, `2026-12-09T12-11-03-640Z_${SESSION_ID}.jsonl`);
  destSessionFile = join(
    remoteHome,
    ".pi",
    "agent",
    "sessions",
    encodePiSessionDir(remoteCwd),
    `2026-12-09T12-11-03-640Z_${SESSION_ID}.jsonl`,
  );

  await Promise.all([
    mkdir(sessionDir, { recursive: true }),
    mkdir(join(remoteHome, ".pi", "agent"), { recursive: true }),
    mkdir(bin, { recursive: true }),
    mkdir(state, { recursive: true }),
  ]);
  await initRepo(cwd);
  // Clone source into remote so both sides share the initial commit and start clean.
  execFileSync("git", ["clone", "-q", cwd, remoteCwd], {
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "ignore",
  });

  const configPath = join(home, ".config", "hc-teleport", "config.json");
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ v: 1, allowed: ["local", "fa-mac-mini"] }));
  await writeFile(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ xai: { key: "never-copy" } }));

  await writeFile(
    sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: "2026-12-09T12:11:03.640Z", cwd }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        message: { role: "user", content: "status?" },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Idle." }] },
      }),
    ].join("\n") + "\n",
  );

  await writeFile(
    join(state, "server.json"),
    JSON.stringify({ core: { id: "core-macbook", name: "fa-macbook" }, version: "0.1.23" }),
  );
  await writeFile(
    join(state, "machines.json"),
    JSON.stringify({
      machines: [
        { name: "fa-mac-mini", state: "connected", target: "firdausazizi@100.124.45.94", via: false },
      ],
    }),
  );
  await writeFile(join(state, "ls.json"), JSON.stringify({ terminals: [] }));

  await writeFile(
    join(state, "get.json"),
    JSON.stringify({
      address: "t1wz",
      argv: [
        "/bin/zsh",
        "-lic",
        '"$@"; exec "$0" -li',
        "/bin/zsh",
        "pi",
        "--model",
        "antigravity/gemini-4-neon",
        "--thinking",
        "xhigh",
        "Initial prompt that must be dropped",
      ],
      cwd,
      state: "live",
      exit_code: null,
      status: { app: "pi", state: "done" },
      foreground: { argv: ["pi", "", "", ""], cwd, pid: 84463 },
      labels: {
        name: "hc-teleport-throwaway",
        owner: "neo-grok",
        ticket: "none",
        "pi.session": sessionFile,
        "pi.manifest": join(home, ".pi", "agent", "manifests", "m.json"),
        "herdr.seen": "1794280000",
        "herdr.space": "space-1",
        "herdr.tab": "tab-2",
        where: "fa-macbook / Pi",
        api_token: "super-secret-value-must-never-appear",
      },
    }),
  );

  await script(join(bin, "pi"), '[ "$1" = "--version" ] && echo "1.8.0"; exit 0');

  const remoteHandler = `
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const rest = args.slice(args.indexOf("--") + 1);
const b64 = (s) => Buffer.from(s).toString("base64");
const reply = (code, out, err) => process.stdout.write(JSON.stringify({ code, stdout: b64(out), stderr: b64(err), timed_out: false, truncated: false }) + "\\n");
const destPi = process.env.FAKE_DEST_PI ?? "/opt/homebrew/bin/pi";
const destPiVersion = process.env.FAKE_DEST_PI_VERSION ?? "1.8.0";
if (rest[0] === "printenv" && rest[1] === "HOME") {
  reply(0, ${JSON.stringify(`${remoteHome}\n`)}, "");
} else if (rest[0] === "sh" && rest[1] === "-c" && rest[2] === 'command -v "$1"' && rest[4] === "pi") {
  if (destPi === "") reply(1, "", "");
  else reply(0, destPi + "\\n", "");
} else if (rest[0] === destPi && rest[1] === "--version") {
  reply(0, destPiVersion + "\\n", "");
} else if (rest[0] === "stat") {
  reply(1, "", "stat: No such file or directory\\n");
} else if (rest[0] === "git" || rest[0] === "test" || rest[0] === "find") {
  const ran = spawnSync(rest[0], rest.slice(1), { encoding: "utf8" });
  reply(ran.status ?? 1, ran.stdout ?? "", ran.stderr ?? "");
} else {
  reply(1, "", "unexpected remote command: " + rest.join(" ") + "\\n");
}
`;
  await writeFile(join(bin, "remote.mjs"), remoteHandler);

  await script(
    join(bin, "hc"),
    `case "$1 $2" in
  "server status") cat "$FAKE_STATE/server.json" ;;
  "machine ls") cat "$FAKE_STATE/machines.json" ;;
  "get --json") cat "$FAKE_STATE/get.json" ;;
  "ls --json") cat "$FAKE_STATE/ls.json" ;;
  "exec --json") "${process.execPath}" "${join(bin, "remote.mjs")}" "$@" ;;
  *) echo "unexpected hc call: $*" >&2; exit 2 ;;
esac`,
  );
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function switchTerminalCwd(newSourceCwd: string, opts: { labels?: Record<string, string> } = {}): Promise<void> {
  const newSessionDir = join(home, ".pi", "agent", "sessions", encodePiSessionDir(newSourceCwd));
  await mkdir(newSessionDir, { recursive: true });
  const newSessionFile = join(newSessionDir, `2026-12-09T12-11-03-640Z_${SESSION_ID}.jsonl`);
  await writeFile(
    newSessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: "2026-12-09T12:11:03.640Z", cwd: newSourceCwd }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "hi" } }),
    ].join("\n") + "\n",
  );
  await writeFile(
    join(state, "get.json"),
    JSON.stringify({
      address: "t1wz",
      argv: ["pi", "--model", "antigravity/gemini-4-neon"],
      cwd: newSourceCwd,
      state: "live",
      exit_code: null,
      status: { app: "pi", state: "done" },
      foreground: { argv: ["pi", "", ""], cwd: newSourceCwd, pid: 84463 },
      labels: { "pi.session": newSessionFile, ...(opts.labels ?? {}) },
    }),
  );
}

describe("Pi --dry-run CLI", () => {
  it("prints the full Pi plan with rewritten destination paths (text and JSON) and writes nothing", async () => {
    const beforeHome = await tree(home);
    const beforeRemote = await tree(remoteHome);

    const textRun = await cli(["t1wz", "fa-mac-mini", "--dry-run"]);
    expect(textRun.code).toBe(0);
    expect(textRun.stderr).toBe("");
    expect(textRun.stdout).toContain("agent       pi");
    expect(textRun.stdout).toContain(`session     ${SESSION_ID} (Pi 1.8.0)`);
    expect(textRun.stdout).toContain(`dest cwd    ${remoteCwd}`);
    expect(textRun.stdout).toContain(encodePiSessionDir(remoteCwd));
    expect(textRun.stdout).toContain("credentials not copied");
    expect(textRun.stdout).toContain(
      "labels      owner=neo-grok, teleport.from=local/t1wz, ticket=none, name=hc-teleport-throwaway (after source stops)",
    );
    expect(textRun.stdout).toContain(
      "dropped     api_token (secret_suspected), herdr.seen (runtime), herdr.space (source_app_only), herdr.tab (source_app_only), pi.manifest (runtime), pi.session (runtime), where (runtime)",
    );
    expect(textRun.stdout).not.toContain("super-secret-value-must-never-appear");
    expect(textRun.stdout).toContain(
      `resume      /opt/homebrew/bin/pi --model antigravity/gemini-4-neon --thinking xhigh --session ${SESSION_ID}`,
    );
    expect(textRun.stdout).not.toContain("--continue");
    expect(textRun.stdout).toContain("steps");

    const jsonRun = await cli(["t1wz", "fa-mac-mini", "--dry-run", "--json"]);
    expect(jsonRun.code).toBe(0);
    expect(jsonRun.stdout).not.toContain("super-secret-value-must-never-appear");
    const parsed = JSON.parse(jsonRun.stdout) as {
      agent: string;
      credentialsCopied: boolean;
      resume: { argv: string[] };
      destination: { home: string; cwd: string; configDir: string; transcriptFile: string; executable?: string };
      labels: {
        carry: Record<string, string>;
        deferred: Record<string, string>;
        dropped: { key: string; reason: string }[];
      };
      steps: string[];
    };
    expect(parsed.agent).toBe("pi");
    expect(parsed.credentialsCopied).toBe(false);
    expect(parsed.labels).toEqual({
      carry: { owner: "neo-grok", "teleport.from": "local/t1wz", ticket: "none" },
      deferred: { name: "hc-teleport-throwaway" },
      dropped: [
        { key: "api_token", reason: "secret_suspected" },
        { key: "herdr.seen", reason: "runtime" },
        { key: "herdr.space", reason: "source_app_only" },
        { key: "herdr.tab", reason: "source_app_only" },
        { key: "pi.manifest", reason: "runtime" },
        { key: "pi.session", reason: "runtime" },
        { key: "where", reason: "runtime" },
      ],
    });
    expect(parsed.resume.argv).toEqual([
      "/opt/homebrew/bin/pi",
      "--model",
      "antigravity/gemini-4-neon",
      "--thinking",
      "xhigh",
      "--session",
      SESSION_ID,
    ]);
    expect(parsed.destination).toEqual({
      home: remoteHome,
      cwd: remoteCwd,
      configDir: join(remoteHome, ".pi", "agent"),
      executable: "/opt/homebrew/bin/pi",
      transcriptFile: destSessionFile,
    });
    expect(parsed.steps.length).toBeGreaterThan(0);

    // Dry-run touches nothing on either machine.
    expect(await tree(home)).toEqual(beforeHome);
    expect(await tree(remoteHome)).toEqual(beforeRemote);
  });

  it("plans a Pi session started interactively inside a plain shell terminal", async () => {
    await writeFile(
      join(state, "get.json"),
      JSON.stringify({
        address: "t1wz",
        argv: ["/bin/zsh", "-l"],
        cwd,
        state: "live",
        exit_code: null,
        status: { app: "pi", state: "idle" },
        foreground: { argv: ["pi", "", ""], cwd, pid: 84463 },
        labels: { "pi.session": sessionFile },
      }),
    );

    const run = await cli(["t1wz", "fa-mac-mini", "--dry-run", "--json"]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout) as { resume: { argv: string[] } };
    expect(parsed.resume.argv).toEqual(["/opt/homebrew/bin/pi", "--session", SESSION_ID]);
  });

  it("refuses in dry-run with dest_executable_missing (exit 3) when destination pi cannot be resolved", async () => {
    const run = await cli(["t1wz", "fa-mac-mini", "--dry-run", "--json"], { FAKE_DEST_PI: "" });
    expect(run.code).toBe(3);
    expect(JSON.parse(run.stdout)).toEqual({
      refused: { reason: "dest_executable_missing", detail: expect.stringContaining("fa-mac-mini") as unknown },
    });
  });

  it("refuses in dry-run with dest_agent_older (exit 3) when destination pi is older than source", async () => {
    const run = await cli(["t1wz", "fa-mac-mini", "--dry-run", "--json"], { FAKE_DEST_PI_VERSION: "1.7.0" });
    expect(run.code).toBe(3);
    expect(JSON.parse(run.stdout)).toMatchObject({ refused: { reason: "dest_agent_older" } });
  });

  it("refuses in dry-run with dest_dirty (exit 3) when destination git checkout has uncommitted changes", async () => {
    await writeFile(join(remoteCwd, "uncommitted.txt"), "dirty\n");
    const run = await cli(["t1wz", "fa-mac-mini", "--dry-run", "--json"]);
    expect(run.code).toBe(3);
    expect(JSON.parse(run.stdout)).toMatchObject({ refused: { reason: "dest_dirty" } });
  });

  it("flags existing destination session file and live destination name collision as warnings in dry-run", async () => {
    await mkdir(dirname(destSessionFile), { recursive: true });
    await writeFile(destSessionFile, `${JSON.stringify({ type: "session", version: 3, id: SESSION_ID, cwd: remoteCwd })}\n`);
    await writeFile(
      join(state, "ls.json"),
      JSON.stringify({
        terminals: [{ address: "fa-mac-mini/t4", state: "live", labels: { name: "hc-teleport-throwaway" } }],
      }),
    );

    const textRun = await cli(["t1wz", "fa-mac-mini", "--dry-run"]);
    expect(textRun.code).toBe(0);
    expect(textRun.stdout).toContain("warnings");
    expect(textRun.stdout).toContain("destination session file already exists");
    expect(textRun.stdout).toContain("fa-mac-mini/t4");

    const jsonRun = await cli(["t1wz", "fa-mac-mini", "--dry-run", "--json"]);
    expect(jsonRun.code).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout) as { warnings: string[] };
    expect(parsed.warnings.some((w) => w.includes("destination session file already exists"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("fa-mac-mini/t4"))).toBe(true);
  });

  it("refuses tool_call_in_flight with exit 3 even if hc status says idle", async () => {
    await writeFile(
      sessionFile,
      [
        JSON.stringify({ type: "session", version: 3, id: SESSION_ID, cwd }),
        JSON.stringify({
          type: "message",
          id: "a1",
          parentId: null,
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "call_7", name: "bash" }],
          },
        }),
      ].join("\n") + "\n",
    );

    const run = await cli(["t1wz", "fa-mac-mini", "--dry-run", "--json"]);
    expect(run.code).toBe(3);
    const parsed = JSON.parse(run.stdout) as { refused: { reason: string; detail: string } };
    expect(parsed.refused.reason).toBe("tool_call_in_flight");
    expect(parsed.refused.detail).toContain("No result provided");
  });
});

describe("Pi --session-only CLI dry-run & flag matrix", () => {
  it("refuses non-git/non-git without --session-only, naming --session-only in the refusal detail", async () => {
    const srcRoot = join(home, "GithubProjects", "wabot-v4-master");
    const dstRoot = join(remoteHome, "GithubProjects", "wabot-v4-master");
    await Promise.all([mkdir(srcRoot, { recursive: true }), mkdir(dstRoot, { recursive: true })]);
    await switchTerminalCwd(srcRoot);

    const run = await cli(["t1wz", "fa-mac-mini", "--dry-run", "--json"]);
    expect(run.code).toBe(3);
    const parsed = JSON.parse(run.stdout) as { refused: { reason: string; detail: string } };
    expect(parsed.refused.reason).toBe("not_a_repo");
    expect(parsed.refused.detail).toContain("--session-only");
    expect(parsed.refused.detail).toContain("NOT be carried");
  });

  it("plans --session-only on non-git/non-git with prominent warning, skipped git steps, nested-repo warnings, and JSON fields", async () => {
    const srcRoot = join(home, "GithubProjects", "wabot-v4-master");
    const dstRoot = join(remoteHome, "GithubProjects", "wabot-v4-master");
    await Promise.all([mkdir(srcRoot, { recursive: true }), mkdir(dstRoot, { recursive: true })]);
    // Create a nested dirty git repo inside the workspace root.
    const nested = join(srcRoot, "wabot-v4");
    await initRepo(nested);
    await writeFile(join(nested, "dirty.ts"), "export const x = 1;\n");
    await switchTerminalCwd(srcRoot, { labels: { owner: "firdaus", name: "wabot-main" } });

    const beforeHome = await tree(home);
    const beforeRemote = await tree(remoteHome);

    const textRun = await cli(["t1wz", "fa-mac-mini", "--session-only", "--dry-run"]);
    expect(textRun.code).toBe(0);
    expect(textRun.stdout).toContain("mode        session-only (WARNING: git and working-tree state will NOT be carried; source files stay untouched)");
    expect(textRun.stdout).not.toContain("carry git commits");
    expect(textRun.stdout).not.toContain("park source checkout");
    expect(textRun.stdout).toContain("source working files stay untouched");
    expect(textRun.stdout).toContain("warnings");
    expect(textRun.stdout).toContain("wabot-v4");
    expect(textRun.stdout).toContain("uncommitted changes");

    const jsonRun = await cli(["t1wz", "fa-mac-mini", "--session-only", "--dry-run", "--json"]);
    expect(jsonRun.code).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout) as {
      sessionOnly: boolean;
      warnings: string[];
      steps: string[];
      credentialsCopied: boolean;
    };
    expect(parsed.sessionOnly).toBe(true);
    expect(parsed.credentialsCopied).toBe(false);
    expect(parsed.warnings.some((w) => w.includes("wabot-v4") && w.includes("uncommitted changes"))).toBe(true);
    expect(parsed.steps.some((s) => s.includes("carry git"))).toBe(false);
    expect(parsed.steps.some((s) => s.includes("park source"))).toBe(false);

    // Strictly non-mutating.
    expect(await tree(home)).toEqual(beforeHome);
    expect(await tree(remoteHome)).toEqual(beforeRemote);
  });

  it("refuses --session-only when both sides are git work trees", async () => {
    const run = await cli(["t1wz", "fa-mac-mini", "--session-only", "--dry-run", "--json"]);
    expect(run.code).toBe(3);
    const parsed = JSON.parse(run.stdout) as { refused: { reason: string; detail: string } };
    expect(parsed.refused.reason).toBe("session_only_in_git_repo");
    expect(parsed.refused.detail).toContain("without --session-only");
  });

  it("refuses git/non-git and non-git/git with git_state_mismatch both with and without --session-only", async () => {
    // Source is git, destination is non-git directory.
    await rm(join(remoteCwd, ".git"), { recursive: true, force: true });
    for (const flags of [["--dry-run", "--json"], ["--session-only", "--dry-run", "--json"]]) {
      const run = await cli(["t1wz", "fa-mac-mini", ...flags]);
      expect(run.code).toBe(3);
      expect(JSON.parse(run.stdout)).toMatchObject({ refused: { reason: "git_state_mismatch" } });
    }

    // Source is non-git directory, destination is git.
    await initRepo(remoteCwd);
    await rm(join(cwd, ".git"), { recursive: true, force: true });
    for (const flags of [["--dry-run", "--json"], ["--session-only", "--dry-run", "--json"]]) {
      const run = await cli(["t1wz", "fa-mac-mini", ...flags]);
      expect(run.code).toBe(3);
      expect(JSON.parse(run.stdout)).toMatchObject({ refused: { reason: "git_state_mismatch" } });
    }
  });

  it("refuses missing destination cwd with dest_cwd_missing both with and without --session-only", async () => {
    await rm(remoteCwd, { recursive: true, force: true });
    for (const flags of [["--dry-run", "--json"], ["--session-only", "--dry-run", "--json"]]) {
      const run = await cli(["t1wz", "fa-mac-mini", ...flags]);
      expect(run.code).toBe(3);
      expect(JSON.parse(run.stdout)).toMatchObject({ refused: { reason: "dest_cwd_missing" } });
    }
  });

  it("refuses --session-only on a Claude terminal with session_only_unsupported", async () => {
    const claudeDir = join(home, ".claude");
    await mkdir(join(claudeDir, "sessions"), { recursive: true });
    await writeFile(
      join(claudeDir, "sessions", "84463.json"),
      JSON.stringify({ pid: 84463, sessionId: SESSION_ID, cwd, version: "2.1.321" }),
    );
    await writeFile(
      join(state, "get.json"),
      JSON.stringify({
        address: "t1wz",
        argv: ["claude"],
        cwd,
        state: "live",
        exit_code: null,
        status: { app: "claude-code", state: "done" },
        foreground: { argv: ["claude"], cwd, pid: 84463 },
      }),
    );

    const run = await cli(["t1wz", "fa-mac-mini", "--session-only", "--dry-run", "--json"]);
    expect(run.code).toBe(3);
    expect(JSON.parse(run.stdout)).toMatchObject({ refused: { reason: "session_only_unsupported" } });
  });

  it.each([
    ["status", ["status", "--session-only"]],
    ["init", ["init", "--session-only"]],
    ["doctor", ["doctor", "--session-only"]],
  ])("refuses --session-only on %s with usage error exit 2", async (_label, args) => {
    const run = await cli(args);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("--session-only");
  });
});
