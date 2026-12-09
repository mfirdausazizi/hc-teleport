import { describe, expect, it } from "vitest";
import { buildPiResumeArgv, extractPiSessionSelector, unwrapPiArgv } from "../../src/session/pi-resume-argv.ts";

const ID = "01a25ab6-de57-74e0-9514-f51c0b3f3f99";

describe("unwrapPiArgv", () => {
  it("keeps direct pi invocations as-is", () => {
    expect(unwrapPiArgv(["pi", "--model", "openai/gpt-4o"])).toEqual(["pi", "--model", "openai/gpt-4o"]);
    expect(unwrapPiArgv(["/Users/alice/.local/bin/pi", "--verbose"])).toEqual(["/Users/alice/.local/bin/pi", "--verbose"]);
  });

  it("unwraps the Herdr App login-shell wrapper around pi", () => {
    const wrapped = [
      "/bin/zsh",
      "-lic",
      '"$@"; exec "$0" -li',
      "/bin/zsh",
      "pi",
      "--model",
      "antigravity/gemini-4-neon",
      "--thinking",
      "xhigh",
      "initial prompt",
    ];
    expect(unwrapPiArgv(wrapped)).toEqual(["pi", "--model", "antigravity/gemini-4-neon", "--thinking", "xhigh", "initial prompt"]);
  });

  it("leaves non-pi shell invocations untouched", () => {
    expect(unwrapPiArgv(["/bin/zsh", "-l"])).toEqual(["/bin/zsh", "-l"]);
    expect(unwrapPiArgv(["/bin/zsh", "-lc", "echo hi", "/bin/zsh", "claude"])).toEqual(["/bin/zsh", "-lc", "echo hi", "/bin/zsh", "claude"]);
  });
});

describe("extractPiSessionSelector", () => {
  it("reads --session, --session-id, --agent-dir, --session-dir and --no-session", () => {
    expect(extractPiSessionSelector(["pi", "--session", ID])).toEqual({ session: ID, noSession: false });
    expect(extractPiSessionSelector(["pi", `--session=${ID}`])).toEqual({ session: ID, noSession: false });
    expect(extractPiSessionSelector(["pi", "--session-id", ID])).toEqual({ sessionId: ID, noSession: false });
    expect(extractPiSessionSelector(["pi", "--no-session"])).toEqual({ noSession: true });
    expect(extractPiSessionSelector(["pi", "--agent-dir", "/custom/agent", "--session-dir", "/custom/sessions"])).toEqual({
      agentDir: "/custom/agent",
      sessionDir: "/custom/sessions",
      noSession: false,
    });
  });

  it("stops scanning flags after --", () => {
    expect(extractPiSessionSelector(["pi", "--", "--session", ID, "--no-session"])).toEqual({ noSession: false });
  });
});

describe("buildPiResumeArgv", () => {
  it("always resumes with --session <id> and never --continue", () => {
    const result = buildPiResumeArgv(["pi", "--continue", "hello world", "@file.ts"], ID);
    expect(result).toEqual({ ok: true, argv: ["pi", "--session", ID] });
    if (result.ok) {
      expect(result.argv).not.toContain("--continue");
      expect(result.argv).not.toContain("-c");
    }
  });

  it("normalizes an absolute source path to bare pi so differing home paths still resolve on the target", () => {
    const result = buildPiResumeArgv(["/Users/alice/.local/bin/pi", "--model", "anthropic/claude-sonnet-4-5"], ID);
    expect(result).toEqual({ ok: true, argv: ["pi", "--model", "anthropic/claude-sonnet-4-5", "--session", ID] });
  });

  it("unwraps a Herdr App zsh wrapper, preserves allowed flags in order, and drops the initial prompt", () => {
    const wrapped = [
      "/bin/zsh",
      "-lic",
      '"$@"; exec "$0" -li',
      "/bin/zsh",
      "pi",
      "--model",
      "antigravity/gemini-4-neon",
      "--thinking",
      "xhigh",
      "--verbose",
      "--tools=read,grep",
      "Build the feature",
    ];
    expect(buildPiResumeArgv(wrapped, ID)).toEqual({
      ok: true,
      argv: ["pi", "--model", "antigravity/gemini-4-neon", "--thinking", "xhigh", "--verbose", "--tools=read,grep", "--session", ID],
    });
  });

  it("drops previous session selectors (-c, --continue, -r, --resume, --session, --session-id, --fork)", () => {
    const source = [
      "pi",
      "-c",
      "--resume",
      "--session",
      "old-id",
      "--session-id=older-id",
      "--fork",
      "forked-id",
      "--provider",
      "xai",
      "--model",
      "grok-4",
      "--",
      "positional --unknown",
    ];
    expect(buildPiResumeArgv(source, ID)).toEqual({
      ok: true,
      argv: ["pi", "--provider", "xai", "--model", "grok-4", "--session", ID],
    });
  });

  it.each([
    ["--api-key", ["pi", "--api-key", "secret-token"]],
    ["--no-session", ["pi", "--no-session"]],
    ["--agent-dir", ["pi", "--agent-dir", "/Users/alice/.pi/custom"]],
    ["--session-dir", ["pi", "--session-dir", "/Users/alice/sessions"]],
    ["--extension", ["pi", "--extension", "/Users/alice/ext.ts"]],
    ["-e", ["pi", "-e", "./ext.ts"]],
    ["--skill", ["pi", "--skill", "/Users/alice/skills"]],
    ["--print", ["pi", "--print", "prompt"]],
    ["--mode", ["pi", "--mode", "rpc"]],
    ["--unknown-flag", ["pi", "--unknown-flag"]],
  ])("refuses %s as flag_not_allowed", (flag, argv) => {
    expect(buildPiResumeArgv(argv, ID)).toEqual({
      ok: false,
      refusal: { reason: "flag_not_allowed", detail: flag },
    });
  });

  it.each([
    ["--model", ["pi", "--model"]],
    ["--thinking", ["pi", "--thinking"]],
    ["--session", ["pi", "--session"]],
  ])("refuses trailing %s without a value as flag_missing_value", (flag, argv) => {
    expect(buildPiResumeArgv(argv, ID)).toEqual({
      ok: false,
      refusal: { reason: "flag_missing_value", detail: flag },
    });
  });

  it("refuses a non-pi executable as not_pi", () => {
    expect(buildPiResumeArgv(["claude", "--model", "opus"], ID)).toEqual({
      ok: false,
      refusal: { reason: "not_pi", detail: expect.stringContaining("claude") as string },
    });
  });
});
