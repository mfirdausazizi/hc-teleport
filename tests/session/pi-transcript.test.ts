import { describe, expect, it } from "vitest";
import {
  encodePiSessionDir,
  inspectPiTranscript,
  isAllowedPiSessionFile,
  isForbiddenCredentialPath,
  rewritePathPrefix,
  rewritePiSessionPath,
  rewritePiTranscript,
} from "../../src/session/pi-transcript.ts";

const ID = "01a25ab6-de57-74e0-9514-f51c0b3f3f99";

function header(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "session",
    version: 3,
    id: ID,
    timestamp: "2026-12-09T12:11:03.640Z",
    cwd: "/Users/alice/GithubProjects/wabot-v4-master",
    ...overrides,
  });
}

function msg(id: string, parentId: string | null, message: Record<string, unknown>): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-09T12:11:05.000Z",
    message,
  });
}

describe("encodePiSessionDir", () => {
  it("matches Pi's exact --<cwd-encoded>-- folder format", () => {
    expect(encodePiSessionDir("/Users/firdausazizi/GithubProjects/wabot-v4-master")).toBe(
      "--Users-firdausazizi-GithubProjects-wabot-v4-master--",
    );
    expect(encodePiSessionDir("/Users/alice/my_project.v2/")).toBe("--Users-alice-my_project.v2--");
  });

  it("rejects relative paths", () => {
    expect(() => encodePiSessionDir("relative/dir")).toThrow(RangeError);
  });
});

describe("rewritePathPrefix and rewritePiSessionPath", () => {
  it("rewrites matching home prefixes without clobbering sibling usernames", () => {
    expect(rewritePathPrefix("/Users/alice/GithubProjects/app", "/Users/alice", "/Users/bob")).toBe(
      "/Users/bob/GithubProjects/app",
    );
    expect(rewritePathPrefix("/Users/alice", "/Users/alice", "/Users/bob")).toBe("/Users/bob");
    expect(rewritePathPrefix("/Users/alice-work/app", "/Users/alice", "/Users/bob")).toBe("/Users/alice-work/app");
    expect(rewritePathPrefix("/Volumes/Dev/app", "/Users/alice", "/Users/bob")).toBe("/Volumes/Dev/app");
  });

  it("rewrites the encoded session directory when home paths differ", () => {
    const sourceFile = `/Users/alice/.pi/agent/sessions/--Users-alice-GithubProjects-app--/2026-12-09T12-11-03-640Z_${ID}.jsonl`;
    const destFile = rewritePiSessionPath(
      sourceFile,
      "/Users/alice/.pi/agent",
      "/Users/bob/.pi/agent",
      "/Users/alice/GithubProjects/app",
      "/Users/alice",
      "/Users/bob",
    );
    expect(destFile).toBe(
      `/Users/bob/.pi/agent/sessions/--Users-bob-GithubProjects-app--/2026-12-09T12-11-03-640Z_${ID}.jsonl`,
    );
  });

  it("preserves the path when home directories are identical", () => {
    const sourceFile = `/Users/firdausazizi/.pi/agent/sessions/--Users-firdausazizi-GithubProjects-app--/2026-12-09T12-11-03-640Z_${ID}.jsonl`;
    expect(
      rewritePiSessionPath(
        sourceFile,
        "/Users/firdausazizi/.pi/agent",
        "/Users/firdausazizi/.pi/agent",
        "/Users/firdausazizi/GithubProjects/app",
        "/Users/firdausazizi",
        "/Users/firdausazizi",
      ),
    ).toBe(sourceFile);
  });

  it("refuses credential paths in rewritePiSessionPath", () => {
    expect(() =>
      rewritePiSessionPath(
        "/Users/alice/.pi/agent/auth.json",
        "/Users/alice/.pi/agent",
        "/Users/bob/.pi/agent",
        "/Users/alice/app",
        "/Users/alice",
        "/Users/bob",
      ),
    ).toThrow(RangeError);
  });
});

describe("rewritePiTranscript", () => {
  it("rewrites header cwd and parentSession when homes differ, leaving message lines byte-for-byte untouched", () => {
    const parent = `/Users/alice/.pi/agent/sessions/--Users-alice-GithubProjects-wabot-v4-master--/2026-12-08T10-00-00-000Z_${ID}.jsonl`;
    const bodyLine = msg("e1", null, {
      role: "assistant",
      content: [{ type: "text", text: "Keep literal /Users/alice/notes in history untouched" }],
      stopReason: "stop",
    });
    const sourceText = `${header({ parentSession: parent })}\n${bodyLine}\n`;

    const forward = rewritePiTranscript(sourceText, "/Users/alice", "/Users/bob");
    const forwardLines = forward.text.split("\n");
    const parsedHeader = JSON.parse(forwardLines[0] ?? "") as { cwd: string; parentSession: string };
    expect(parsedHeader.cwd).toBe("/Users/bob/GithubProjects/wabot-v4-master");
    expect(parsedHeader.parentSession).toBe(
      `/Users/bob/.pi/agent/sessions/--Users-bob-GithubProjects-wabot-v4-master--/2026-12-08T10-00-00-000Z_${ID}.jsonl`,
    );
    expect(forwardLines[1]).toBe(bodyLine);

    // Round-trip back to the original Mac restores exact header and body.
    const back = rewritePiTranscript(forward.text, "/Users/bob", "/Users/alice");
    expect(back.text).toBe(sourceText);
  });

  it("returns the transcript unchanged when source and destination homes match", () => {
    const sourceText = `${header()}\n${msg("e1", null, { role: "user", content: "hi" })}\n`;
    expect(rewritePiTranscript(sourceText, "/Users/alice", "/Users/alice")).toEqual({ text: sourceText, existing: 1 });
  });
});

describe("inspectPiTranscript", () => {
  it("treats a header-only or completed tool-call session as idle", () => {
    expect(inspectPiTranscript(`${header()}\n`)).toMatchObject({ ok: true, inFlightToolCalls: [] });

    const completed = [
      header(),
      msg("u1", null, { role: "user", content: "check status" }),
      msg("a1", "u1", {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "git status" } }],
      }),
      msg("t1", "a1", { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [], isError: false }),
      msg("a2", "t1", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Clean." }] }),
    ].join("\n");
    expect(inspectPiTranscript(completed)).toMatchObject({ ok: true, inFlightToolCalls: [] });
  });

  it("detects a single unresolved tool call in flight", () => {
    const inFlight = [
      header(),
      msg("u1", null, { role: "user", content: "run build" }),
      msg("a1", "u1", {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call_42", name: "bash", arguments: { command: "npm run build" } }],
      }),
    ].join("\n");
    expect(inspectPiTranscript(inFlight)).toMatchObject({
      ok: true,
      inFlightToolCalls: [{ id: "call_42", name: "bash" }],
    });
  });

  it("detects only the remaining unresolved tool calls in a parallel batch", () => {
    const partial = [
      header(),
      msg("a1", null, {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "c1", name: "read" },
          { type: "toolCall", id: "c2", name: "grep" },
          { type: "toolCall", id: "c3", name: "bash" },
        ],
      }),
      msg("t1", "a1", { role: "toolResult", toolCallId: "c1", toolName: "read" }),
      msg("t2", "t1", { role: "toolResult", toolCallId: "c2", toolName: "grep" }),
    ].join("\n");
    expect(inspectPiTranscript(partial)).toMatchObject({
      ok: true,
      inFlightToolCalls: [{ id: "c3", name: "bash" }],
    });
  });

  it("ignores unresolved tool calls on an abandoned branch when the active branch is idle", () => {
    const branched = [
      header(),
      msg("u1", null, { role: "user", content: "try A" }),
      // Abandoned branch with an orphaned tool call
      msg("a_old", "u1", {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "orphan_1", name: "bash" }],
      }),
      // New active branch rooted at u1
      msg("a_new", "u1", {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Answered without tools" }],
      }),
    ].join("\n");
    expect(inspectPiTranscript(branched)).toMatchObject({ ok: true, inFlightToolCalls: [] });
  });

  it("ignores aborted or errored assistant messages that Pi skips on replay", () => {
    const aborted = [
      header(),
      msg("a1", null, {
        role: "assistant",
        stopReason: "aborted",
        content: [{ type: "toolCall", id: "c_abort", name: "bash" }],
      }),
    ].join("\n");
    expect(inspectPiTranscript(aborted)).toMatchObject({ ok: true, inFlightToolCalls: [] });
  });

  it("rejects torn/truncated JSON lines that indicate an in-progress append", () => {
    const torn = `${header()}\n{"type":"message","id":"a1","message":{"role":"assist`;
    const result = inspectPiTranscript(torn);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).toContain("line 2");
  });
});

describe("credential path guards", () => {
  it.each([
    "/Users/alice/.pi/agent/auth.json",
    "/Users/alice/.pi/agent/sessions/auth.json",
    "/Users/alice/.pi/agent/.env",
    "/Users/alice/.pi/agent/.env.local",
    "/Users/alice/.pi/agent/models.json",
    "/Users/alice/.pi/agent/mcp.json",
    "/Users/alice/.pi/agent/settings.json",
    "/Users/alice/.pi/agent/trust.json",
    "/Users/alice/.pi/agent/secret.key",
    "/Users/alice/.pi/agent/cert.pem",
    "/Users/alice/.pi/agent/oauth.token",
  ])("forbids credential/config path %s", (path) => {
    expect(isForbiddenCredentialPath(path)).toBe(true);
    expect(isAllowedPiSessionFile("/Users/alice/.pi/agent", path)).toBe(false);
  });

  it("rejects traversal and non-jsonl files even under sessions", () => {
    expect(isAllowedPiSessionFile("/Users/alice/.pi/agent", "/Users/alice/.pi/agent/sessions/../auth.json")).toBe(false);
    expect(isAllowedPiSessionFile("/Users/alice/.pi/agent", "/Users/alice/.pi/agent/sessions/--dir--/notes.txt")).toBe(false);
    expect(
      isAllowedPiSessionFile(
        "/Users/alice/.pi/agent",
        `/Users/alice/.pi/agent/sessions/--Users-alice-app--/2026-12-09T12-11-03-640Z_${ID}.jsonl`,
      ),
    ).toBe(true);
  });
});
