import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
let sessionFile: string;

async function script(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

function cli(...args: string[]): Promise<Run> {
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, FAKE_STATE: state };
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
  scratch = await mkdtemp(join(tmpdir(), "pi-dry-run-"));
  home = join(scratch, "macbook");
  remoteHome = join(scratch, "macmini");
  bin = join(scratch, "bin");
  state = join(scratch, "state");
  cwd = join(home, "GithubProjects", "wabot-v4-master");
  const sessionDir = join(home, ".pi", "agent", "sessions", encodePiSessionDir(cwd));
  sessionFile = join(sessionDir, `2026-12-09T12-11-03-640Z_${SESSION_ID}.jsonl`);

  await Promise.all([
    mkdir(sessionDir, { recursive: true }),
    mkdir(join(remoteHome, ".pi", "agent"), { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(bin, { recursive: true }),
    mkdir(state, { recursive: true }),
  ]);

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

  // Fake `hc` answering get, machine ls, server status, and `exec --on=fa-mac-mini` (printenv HOME, stat, command -v pi).
  const remoteHandler = `
const args = process.argv.slice(2);
const rest = args.slice(args.indexOf("--") + 1);
const b64 = (s) => Buffer.from(s).toString("base64");
const reply = (code, out, err) => process.stdout.write(JSON.stringify({ code, stdout: b64(out), stderr: b64(err), timed_out: false, truncated: false }) + "\\n");
if (rest[0] === "printenv" && rest[1] === "HOME") {
  reply(0, ${JSON.stringify(`${remoteHome}\n`)}, "");
} else if (rest[0] === "sh" && rest[1] === "-c" && rest[2] === 'command -v "$1"' && rest[4] === "pi") {
  const destPi = process.env.FAKE_DEST_PI ?? "/opt/homebrew/bin/pi";
  if (destPi === "") reply(1, "", "");
  else reply(0, destPi + "\\n", "");
} else if (rest[0] === "stat") {
  reply(1, "", "stat: No such file or directory\\n");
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
  "exec --json") "${process.execPath}" "${join(bin, "remote.mjs")}" "$@" ;;
  *) echo "unexpected hc call: $*" >&2; exit 2 ;;
esac`,
  );
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("Pi --dry-run CLI", () => {
  it("prints the full Pi plan with rewritten destination paths (text and JSON) and writes nothing", async () => {
    const beforeHome = await tree(home);
    const beforeRemote = await tree(remoteHome);

    const textRun = await cli("t1wz", "fa-mac-mini", "--dry-run");
    expect(textRun.code).toBe(0);
    expect(textRun.stderr).toBe("");
    expect(textRun.stdout).toContain("agent       pi");
    expect(textRun.stdout).toContain(`session     ${SESSION_ID} (Pi 1.8.0)`);
    expect(textRun.stdout).toContain(`dest cwd    ${join(remoteHome, "GithubProjects", "wabot-v4-master")}`);
    expect(textRun.stdout).toContain(encodePiSessionDir(join(remoteHome, "GithubProjects", "wabot-v4-master")));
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

    const jsonRun = await cli("t1wz", "fa-mac-mini", "--dry-run", "--json");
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
      cwd: join(remoteHome, "GithubProjects", "wabot-v4-master"),
      configDir: join(remoteHome, ".pi", "agent"),
      executable: "/opt/homebrew/bin/pi",
      transcriptFile: join(
        remoteHome,
        ".pi",
        "agent",
        "sessions",
        encodePiSessionDir(join(remoteHome, "GithubProjects", "wabot-v4-master")),
        `2026-12-09T12-11-03-640Z_${SESSION_ID}.jsonl`,
      ),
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

    const run = await cli("t1wz", "fa-mac-mini", "--dry-run", "--json");
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout) as { resume: { argv: string[] } };
    expect(parsed.resume.argv).toEqual(["/opt/homebrew/bin/pi", "--session", SESSION_ID]);
  });

  it("still prints a readable fallback resume command when destination preview cannot resolve pi yet", async () => {
    const run = await new Promise<Run>((resolve) => {
      const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, FAKE_STATE: state, FAKE_DEST_PI: "" };
      execFile(process.execPath, [CLI, "t1wz", "fa-mac-mini", "--dry-run"], { env }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resolve({ code, stdout, stderr });
      });
    });
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`resume      pi --model antigravity/gemini-4-neon --thinking xhigh --session ${SESSION_ID}`);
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

    const run = await cli("t1wz", "fa-mac-mini", "--dry-run", "--json");
    expect(run.code).toBe(3);
    const parsed = JSON.parse(run.stdout) as { refused: { reason: string; detail: string } };
    expect(parsed.refused.reason).toBe("tool_call_in_flight");
    expect(parsed.refused.detail).toContain("No result provided");
  });
});
