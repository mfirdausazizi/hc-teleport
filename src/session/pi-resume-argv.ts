import { basename } from "node:path";
import type { AdapterRefusal, ResumeArgvResult } from "./agent-adapter.ts";

const SHELL_NAMES: ReadonlySet<string> = new Set(["sh", "zsh", "bash", "fish", "dash", "ksh"]);

/** Safe portable Pi flags that take one value (`--flag value` or `--flag=value`). */
const KEPT_WITH_VALUE: ReadonlySet<string> = new Set([
  "--provider",
  "--model",
  "--thinking",
  "--models",
  "--name",
  "-n",
  "--tools",
  "-t",
  "--exclude-tools",
  "-xt",
  "--use-theme",
  "--tui-mode",
  "--system-prompt",
  "--append-system-prompt",
]);

/** Safe portable Pi flags that take no value. */
const KEPT_WITHOUT_VALUE: ReadonlySet<string> = new Set([
  "--no-tools",
  "-nt",
  "--no-builtin-tools",
  "-nbt",
  "--no-extensions",
  "-ne",
  "--no-mcp",
  "--no-skills",
  "-ns",
  "--no-prompt-templates",
  "-np",
  "--no-themes",
  "--no-context-files",
  "-nc",
  "--approve",
  "-a",
  "--no-approve",
  "-na",
  "--verbose",
  "--offline",
]);

/** Session selection flags dropped because the resumed terminal always passes `--session <id>`. */
const DROPPED_WITHOUT_VALUE: ReadonlySet<string> = new Set(["-c", "--continue", "-r", "--resume"]);
const DROPPED_WITH_VALUE: ReadonlySet<string> = new Set(["--session", "--session-id", "--fork"]);

export type PiArgvSelectors = {
  session?: string;
  sessionId?: string;
  agentDir?: string;
  sessionDir?: string;
  noSession: boolean;
};

function refuse(reason: AdapterRefusal["reason"], detail: string): ResumeArgvResult {
  return { ok: false, refusal: { reason, detail } };
}

function splitFlag(token: string): { name: string; inlineValue: string | undefined } {
  const equals = token.startsWith("--") ? token.indexOf("=") : -1;
  return equals === -1
    ? { name: token, inlineValue: undefined }
    : { name: token.slice(0, equals), inlineValue: token.slice(equals + 1) };
}

/**
 * Unwraps the login-shell wrapper Herdr App uses on macOS (for example
 * `["/bin/zsh", "-lic", "\"$@\"; exec \"$0\" -li", "/bin/zsh", "pi", ...]`)
 * so Pi's own executable and flags can be inspected and rebuilt cleanly.
 */
export function unwrapPiArgv(source: readonly string[]): readonly string[] {
  const first = source[0];
  if (first !== undefined && basename(first) === "pi") return source;
  const second = source[1];
  const fifth = source[4];
  if (
    first !== undefined &&
    SHELL_NAMES.has(basename(first)) &&
    second !== undefined &&
    /^-[A-Za-z]*c[A-Za-z]*$/.test(second) &&
    fifth !== undefined &&
    basename(fifth) === "pi"
  ) {
    return source.slice(4);
  }
  return source;
}

/** Extracts session and directory selectors from Pi's argv without failing on unknown flags. */
export function extractPiSessionSelector(source: readonly string[]): PiArgvSelectors {
  const unwrapped = unwrapPiArgv(source);
  const [, ...rest] = unwrapped;
  const selectors: PiArgvSelectors = { noSession: false };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? "";
    if (token === "--") break;
    if (!token.startsWith("-")) continue;
    const { name, inlineValue } = splitFlag(token);
    if (name === "--no-session" && inlineValue === undefined) {
      selectors.noSession = true;
      continue;
    }
    const readValue = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue;
      const next = rest[i + 1];
      if (next === undefined) return undefined;
      i += 1;
      return next;
    };
    if (name === "--session") {
      const value = readValue();
      if (value !== undefined && value !== "") selectors.session = value;
    } else if (name === "--session-id") {
      const value = readValue();
      if (value !== undefined && value !== "") selectors.sessionId = value;
    } else if (name === "--agent-dir") {
      const value = readValue();
      if (value !== undefined && value !== "") selectors.agentDir = value;
    } else if (name === "--session-dir") {
      const value = readValue();
      if (value !== undefined && value !== "") selectors.sessionDir = value;
    } else if (KEPT_WITH_VALUE.has(name) || DROPPED_WITH_VALUE.has(name)) {
      if (inlineValue === undefined && rest[i + 1] !== undefined) i += 1;
    }
  }
  return selectors;
}

/**
 * Builds the Pi resume command: `pi <allowed flags> --session <sessionId>`.
 * Never uses `--continue` (`-c`), always drops positionals and prior session selectors,
 * refuses secrets (`--api-key`), ephemeral mode (`--no-session`), machine-specific path flags,
 * and unknown flags.
 */
export function buildPiResumeArgv(source: readonly string[], sessionId: string): ResumeArgvResult {
  const unwrapped = unwrapPiArgv(source);
  const [executable = "", ...rest] = unwrapped;
  if (executable === "" || basename(executable) !== "pi") {
    return refuse("not_pi", `cannot build a Pi resume command from executable ${JSON.stringify(executable)}`);
  }
  const kept: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? "";
    if (token === "--") break;
    if (!token.startsWith("-")) continue;

    const { name, inlineValue } = splitFlag(token);
    const hasInlineValue = inlineValue !== undefined;
    const next = rest[i + 1];

    if (KEPT_WITH_VALUE.has(name)) {
      if (hasInlineValue) {
        kept.push(token);
      } else if (next === undefined) {
        return refuse("flag_missing_value", name);
      } else {
        kept.push(token, next);
        i += 1;
      }
    } else if (KEPT_WITHOUT_VALUE.has(name) && !hasInlineValue) {
      kept.push(token);
    } else if (DROPPED_WITHOUT_VALUE.has(name) && !hasInlineValue) {
      continue;
    } else if (DROPPED_WITH_VALUE.has(name)) {
      if (!hasInlineValue) {
        if (next === undefined) return refuse("flag_missing_value", name);
        i += 1;
      }
    } else {
      return refuse("flag_not_allowed", name);
    }
  }
  // Always invoke `pi` via PATH on the destination (matching Pi's OSC 7577 resume command),
  // rather than carrying a source-home-specific absolute path such as `/Users/alice/.local/bin/pi`.
  return { ok: true, argv: ["pi", ...kept, "--session", sessionId] };
}
