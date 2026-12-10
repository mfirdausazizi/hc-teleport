import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Hc, HcError } from "../../src/platform/hc.ts";
import { MachineError, type EntryKind, type ExecResult, type Machine } from "../../src/platform/machine.ts";
import {
  formatTeleportFrom,
  hasAnyCarriedLabels,
  isSecretLookingLabel,
  isValidLabelKey,
  isValidLabelValue,
  selectCarriedLabels,
} from "../../src/session/labels.ts";
import { planSession } from "../../src/session/index.ts";

describe("selectCarriedLabels policy", () => {
  it("carries user labels, defers name until source stops, records teleport.from, and drops runtime and cross-machine Herdr UI keys", () => {
    const plan = selectCarriedLabels(
      {
        name: "hc-teleport-throwaway",
        owner: "neo-grok",
        ticket: "WAB-1077",
        "team/role": "qa",
        "pi.session": "/Users/alice/.pi/agent/sessions/--x--/s.jsonl",
        "pi.manifest": "/Users/alice/.pi/agent/manifests/m.json",
        "pi.custom": "x",
        "claude.session": "old-claude-session",
        wake: '{"session_id":"abc"}',
        "herdr.seen": "1794280000",
        "herdr.space": "space-42",
        "herdr.tab": "tab-7",
        "herdr.window": "win-1",
        where: "fa-macbook / Pi",
      },
      { sourceMachine: "local", sourceTerminal: "t1x3", sameMachine: false, alwaysIncludeProvenance: true },
    );

    expect(plan.carry).toEqual({
      owner: "neo-grok",
      "team/role": "qa",
      "teleport.from": "local/t1x3",
      ticket: "WAB-1077",
    });
    expect(plan.deferred).toEqual({ name: "hc-teleport-throwaway" });
    expect(plan.dropped).toEqual([
      { key: "claude.session", reason: "runtime" },
      { key: "herdr.seen", reason: "runtime" },
      { key: "herdr.space", reason: "source_app_only" },
      { key: "herdr.tab", reason: "source_app_only" },
      { key: "herdr.window", reason: "runtime" },
      { key: "pi.custom", reason: "runtime" },
      { key: "pi.manifest", reason: "runtime" },
      { key: "pi.session", reason: "runtime" },
      { key: "wake", reason: "runtime" },
      { key: "where", reason: "runtime" },
    ]);
  });

  it("keeps herdr.space and herdr.tab only when source and destination are the same machine/app", () => {
    const same = selectCarriedLabels(
      {
        owner: "neo-grok",
        "herdr.space": "space-42",
        "herdr.tab": "tab-7",
        "herdr.seen": "123",
      },
      { sourceMachine: "local", sourceTerminal: "t1x3", sameMachine: true, alwaysIncludeProvenance: true },
    );

    expect(same.carry).toEqual({
      "herdr.space": "space-42",
      "herdr.tab": "tab-7",
      owner: "neo-grok",
      "teleport.from": "local/t1x3",
    });
    expect(same.dropped).toEqual([{ key: "herdr.seen", reason: "runtime" }]);
  });

  it("replaces previous teleport.from on return moves without double-prefixing remote addresses", () => {
    expect(formatTeleportFrom("local", "t1x3")).toBe("local/t1x3");
    expect(formatTeleportFrom("100.124.45.94", "100.124.45.94/t7")).toBe("100.124.45.94/t7");

    const plan = selectCarriedLabels(
      {
        owner: "neo-grok",
        "teleport.from": "local/t1x3",
      },
      { sourceMachine: "100.124.45.94", sourceTerminal: "100.124.45.94/t7", alwaysIncludeProvenance: true },
    );
    expect(plan.carry).toEqual({
      owner: "neo-grok",
      "teleport.from": "100.124.45.94/t7",
    });
    expect(plan.dropped).toEqual([]);
  });

  it("drops secret-looking keys and token-like values without retaining secret values in dropped entries", () => {
    const fakeSecretKey = "sk-ant-api03-FakeUnitTestTokenValue1234567890";
    const fakeGhToken = "ghp_1234567890abcdefABCDEF1234567890";
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3OCJ9", "testSignaturePayload1234567890abcdef"].join(".");
    const fakeOpaque = "AbC123XyZ789QwErTyUiOpAsDfGhJkLzXcVbNm01";
    const fakeHex = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

    const plan = selectCarriedLabels(
      {
        owner: "neo-grok",
        api_key: "plain-value",
        github_token: "plain-value",
        db_password: "plain-value",
        my_secret: "plain-value",
        service_credential: "plain-value",
        x_auth: "plain-value",
        session_cookie: "plain-value",
        note_sk: fakeSecretKey,
        note_gh: fakeGhToken,
        note_jwt: fakeJwt,
        note_bearer: "Bearer some-opaque-bearer-value",
        note_url: "https://alice:hunter2@example.internal/repo",
        note_opaque: fakeOpaque,
        note_hex: fakeHex,
        // Safe non-secret values must NOT be false-positived:
        ticket: "WAB-1077",
        correlation_id: "01a25ab6-de57-74e0-9514-f51c0b3f3f99",
        repo_url: "https://github.com/mfirdausazizi/hc-teleport",
        description: "hc-teleport-throwaway-integration-run",
      },
      { sourceMachine: "local", sourceTerminal: "t1", alwaysIncludeProvenance: false },
    );

    expect(plan.carry).toEqual({
      correlation_id: "01a25ab6-de57-74e0-9514-f51c0b3f3f99",
      description: "hc-teleport-throwaway-integration-run",
      owner: "neo-grok",
      repo_url: "https://github.com/mfirdausazizi/hc-teleport",
      "teleport.from": "local/t1",
      ticket: "WAB-1077",
    });

    const droppedReasons = Object.fromEntries(plan.dropped.map((d) => [d.key, d.reason]));
    for (const secretKey of [
      "api_key",
      "github_token",
      "db_password",
      "my_secret",
      "service_credential",
      "x_auth",
      "session_cookie",
      "note_sk",
      "note_gh",
      "note_jwt",
      "note_bearer",
      "note_url",
      "note_opaque",
      "note_hex",
    ]) {
      expect(droppedReasons[secretKey]).toBe("secret_suspected");
    }

    const serialized = JSON.stringify(plan);
    for (const secret of [fakeSecretKey, fakeGhToken, fakeJwt, fakeOpaque, fakeHex, "hunter2"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(isSecretLookingLabel("owner", "neo-grok")).toBe(false);
  });

  it("validates label keys and values against hc rules and drops invalid entries", () => {
    expect(isValidLabelKey("owner")).toBe(true);
    expect(isValidLabelKey("teleport.from")).toBe(true);
    expect(isValidLabelKey("org:team/role-1_a")).toBe(true);
    expect(isValidLabelKey("")).toBe(false);
    expect(isValidLabelKey("-flag")).toBe(false);
    expect(isValidLabelKey("bad=key")).toBe(false);
    expect(isValidLabelKey("has space")).toBe(false);

    expect(isValidLabelValue("hc-teleport-throwaway")).toBe(true);
    expect(isValidLabelValue("")).toBe(false);
    expect(isValidLabelValue("line1\nline2")).toBe(false);
    expect(isValidLabelValue("null\0byte")).toBe(false);

    const plan = selectCarriedLabels(
      {
        "-badflag": "x",
        "bad=key": "x",
        "space key": "x",
        empty_val: "",
        multiline: "a\nb",
        owner: "neo-grok",
      },
      { sourceMachine: "local", sourceTerminal: "t1", alwaysIncludeProvenance: false },
    );

    expect(plan.carry).toEqual({ owner: "neo-grok", "teleport.from": "local/t1" });
    expect(plan.dropped).toEqual([
      { key: "-badflag", reason: "invalid_label" },
      { key: "bad=key", reason: "invalid_label" },
      { key: "empty_val", reason: "invalid_label" },
      { key: "multiline", reason: "invalid_label" },
      { key: "space key", reason: "invalid_label" },
    ]);
  });

  it("reports hasAnyCarriedLabels false when Claude terminal only has runtime labels", () => {
    const plan = selectCarriedLabels(
      { where: "dev-fleet / Claude Code", wake: '{"session_id":"x"}' },
      { sourceMachine: "local", sourceTerminal: "t6c", alwaysIncludeProvenance: false },
    );
    expect(hasAnyCarriedLabels(plan)).toBe(false);
    expect(plan.carry).toEqual({});
    expect(plan.deferred).toEqual({});
  });
});

describe("Hc CLI argv construction for labels (run, label, list)", () => {
  it("passes repeatable --label=K=V argv elements via execFile before --, supports hc label and hc ls", async () => {
    const calls: { file: string; args: readonly string[] }[] = [];
    const hc = new Hc((file, args) => {
      calls.push({ file, args });
      if (args[0] === "run") return Promise.resolve(JSON.stringify({ address: "mini/t9" }));
      if (args[0] === "label") return Promise.resolve(JSON.stringify({ address: "mini/t9", labels: { name: "worker-1" } }));
      if (args[0] === "ls") {
        return Promise.resolve(
          JSON.stringify({
            terminals: [{ address: "mini/t4", state: "live", name: "existing-name" }],
            machines: [],
            hidden_finished: 0,
          }),
        );
      }
      return Promise.reject(new Error(`unexpected: ${args.join(" ")}`));
    });

    const address = await hc.run(["/opt/homebrew/bin/pi", "--session", "01a25ab6-de57-74e0-9514-f51c0b3f3f99"], {
      on: "mini",
      cwd: "/Users/bob/app",
      keep: true,
      labels: { ticket: "WAB-1077", owner: "neo-grok", "teleport.from": "local/t1x3" },
    });
    expect(address).toBe("mini/t9");
    expect(calls[0]).toEqual({
      file: "hc",
      args: [
        "run",
        "--json",
        "--bg",
        "--no-parent",
        "--on=mini",
        "--cwd=/Users/bob/app",
        "--keep",
        "--label=owner=neo-grok",
        "--label=teleport.from=local/t1x3",
        "--label=ticket=WAB-1077",
        "--",
        "/opt/homebrew/bin/pi",
        "--session",
        "01a25ab6-de57-74e0-9514-f51c0b3f3f99",
      ],
    });

    await hc.label("mini/t9", { name: "hc-teleport-throwaway" });
    expect(calls[1]).toEqual({
      file: "hc",
      args: ["label", "--json", "--", "mini/t9", "name=hc-teleport-throwaway"],
    });

    const listed = await hc.list({ labels: { name: "hc-teleport-throwaway" } });
    expect(calls[2]).toEqual({
      file: "hc",
      args: ["ls", "--json", "--label=name=hc-teleport-throwaway"],
    });
    expect(listed).toEqual([{ address: "mini/t4", state: "live", name: "existing-name" }]);

    // Invalid key/value rejected before spawning hc.
    await expect(hc.run(["/opt/homebrew/bin/pi"], { labels: { "bad=key": "v" } })).rejects.toBeInstanceOf(HcError);
    await expect(hc.label("mini/t9", { owner: "a\nb" })).rejects.toBeInstanceOf(HcError);
    expect(calls).toHaveLength(3);
  });
});

describe("planSession label carry on Claude path", () => {
  it("applies the same user-label carry and runtime/secret denylist when a Claude terminal has user labels", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "claude-labels-"));
    try {
      const home = join(scratch, "home");
      const fixture = JSON.parse(
        await readFile(join(import.meta.dirname, "..", "fixtures", "hc-get-claude-klock.json"), "utf8"),
      ) as Record<string, unknown>;
      const fg = fixture["foreground"] as { pid: number; cwd: string };
      await mkdir(join(home, ".claude", "sessions"), { recursive: true });
      await writeFile(
        join(home, ".claude", "sessions", `${String(fg.pid)}.json`),
        JSON.stringify({ pid: fg.pid, sessionId: "09e11b42-f5c1-4c38-99f1-dd1d8b00355c", cwd: fg.cwd, version: "2.1.321" }),
      );

      const hc = new Hc((_file, args) => {
        if (args[0] === "get") {
          return Promise.resolve(
            JSON.stringify({
              ...fixture,
              address: "t6c",
              argv: ["claude"],
              status: { state: "done" },
              labels: {
                where: "dev-fleet / Claude Code",
                "claude.session": "old-id",
                "herdr.tab": "tab-9",
                name: "claude-worker",
                owner: "neo-grok",
                auth_token: "secret-should-drop",
              },
            }),
          );
        }
        return Promise.resolve(JSON.stringify({ machines: [{ name: "dev-home", state: "connected" }] }));
      });

      const stubRemote: Machine = {
        name: "dev-home",
        exec: (): Promise<ExecResult> => Promise.resolve({ code: 1, stdout: "", stderr: "" }),
        home: () => Promise.resolve("/home/box"),
        readFile: () => Promise.reject(new MachineError("dev-home", "ENOENT", "nope")),
        kind: () => Promise.resolve(undefined as EntryKind | undefined),
        writeFile: () => Promise.reject(new Error("read-only")),
        realpath: () => Promise.reject(new Error("read-only")),
        entries: () => Promise.reject(new Error("read-only")),
        makeTempDir: () => Promise.reject(new Error("read-only")),
        remove: () => Promise.reject(new Error("read-only")),
      };

      const planned = await planSession({ terminal: "t6c", machine: "dev-home" }, { hc, home, machines: () => stubRemote });
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      expect(planned.plan.labels).toEqual({
        carry: { owner: "neo-grok", "teleport.from": "local/t6c" },
        deferred: { name: "claude-worker" },
        dropped: [
          { key: "auth_token", reason: "secret_suspected" },
          { key: "claude.session", reason: "runtime" },
          { key: "herdr.tab", reason: "source_app_only" },
          { key: "where", reason: "runtime" },
        ],
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
