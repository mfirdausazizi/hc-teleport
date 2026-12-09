import { basename, dirname, posix } from "node:path";
import type { HcTerminal } from "../platform/hc.ts";
import { MachineError, type Entry, type Machine } from "../platform/machine.ts";
import type {
  AdapterRefusalReason,
  AgentAdapter,
  AgentSession,
  DestinationRefusalReason,
  DestinationRequest,
  DestinationResult,
  FindSessionOptions,
  RemoteRun,
  ResumeArgvResult,
  ResumeConfirmation,
  ResumeExpectation,
  SessionResult,
} from "./agent-adapter.ts";
import { buildPiResumeArgv, extractPiSessionSelector, unwrapPiArgv } from "./pi-resume-argv.ts";
import {
  encodePiSessionDir,
  inspectPiTranscript,
  isAllowedPiSessionFile,
  isForbiddenCredentialPath,
  parsePiHeader,
  type InFlightToolCall,
} from "./pi-transcript.ts";

type Refusal = Extract<SessionResult, { ok: false }>;
type DestinationRefusal = Extract<DestinationResult, { ok: false }>;
type Version = readonly [number, number, number];

const VERSION_TIMEOUT_S = 15;
const READ_RANGE_BYTES = 1024 * 1024;
const READ_RANGE_TIMEOUT_S = 120;
const UNSAFE_EXECUTABLE = /[\r\n\0]/;

function refuse(reason: AdapterRefusalReason, detail: string): Refusal {
  return { ok: false, refusal: { reason, detail } };
}

function refuseDestination(reason: DestinationRefusalReason, detail: string): DestinationRefusal {
  return { ok: false, refusal: { reason, detail } };
}

/**
 * Resolves `executable` to an absolute POSIX path on `remote` using its own PATH.
 * `hc run` treats a bare `argv[0]` matching a template name (such as `pi`) as a template
 * invocation rather than a program, so Pi launches always require an absolute binary path.
 */
export async function resolvePiExecutable(
  executable: string,
  remote: RemoteRun,
): Promise<{ ok: true; path: string } | DestinationRefusal> {
  if (executable === "" || UNSAFE_EXECUTABLE.test(executable)) {
    return refuseDestination("dest_executable_missing", `invalid Pi executable name ${JSON.stringify(executable)} for ${remote.machine}`);
  }
  if (posix.isAbsolute(executable)) {
    if (executable.endsWith("/")) {
      return refuseDestination("dest_executable_missing", `${executable} on ${remote.machine} is not a binary file path`);
    }
    return { ok: true, path: executable };
  }
  if (executable.includes("/") || executable.startsWith("-") || /\s/.test(executable)) {
    return refuseDestination(
      "dest_executable_missing",
      `${executable} is not an absolute path or bare binary name on ${remote.machine}; an absolute binary path is required so hc run does not match a template`,
    );
  }
  // Compile-time constant script; `executable` is passed strictly as positional $1 (never interpolated).
  const looked = await remote.run(["sh", "-c", 'command -v "$1"', "_", executable]);
  if (looked.code !== 0) {
    const why = looked.stderr.trim() || `exit ${String(looked.code)}`;
    return refuseDestination("dest_executable_missing", `could not resolve ${executable} on ${remote.machine}: ${why}`);
  }
  const candidate = looked.stdout.replace(/\r?\n$/, "");
  if (candidate === "" || UNSAFE_EXECUTABLE.test(candidate) || !posix.isAbsolute(candidate) || candidate.endsWith("/")) {
    return refuseDestination(
      "dest_executable_missing",
      `${executable} on ${remote.machine} resolved to ${JSON.stringify(candidate)}, which is not an absolute binary path (required so hc run does not match a template)`,
    );
  }
  return { ok: true, path: candidate };
}

function parseVersion(text: string): Version | undefined {
  const found = /^\s*v?(\d+)\.(\d+)\.(\d+)(?!\d)/.exec(text);
  return found === null ? undefined : [Number(found[1]), Number(found[2]), Number(found[3])];
}

function isOlder(version: Version, reference: Version): boolean {
  for (const [index, part] of version.entries()) {
    const other = reference[index] ?? 0;
    if (part !== other) return part < other;
  }
  return false;
}

function formatInFlight(calls: readonly InFlightToolCall[]): string {
  return calls.map((call) => `${call.name} (${call.id})`).join(", ");
}

function isPiExecutable(program: string | undefined): boolean {
  return program !== undefined && program !== "" && basename(program) === "pi";
}

function directSessionFiles(sessionDir: string, entries: readonly Entry[]): readonly string[] {
  return entries
    .filter(
      (entry) =>
        entry.kind === "file" &&
        dirname(entry.path) === sessionDir &&
        entry.path.endsWith(".jsonl") &&
        !isForbiddenCredentialPath(entry.path),
    )
    .map((entry) => entry.path);
}

/**
 * Pi coding agent behind an hc terminal: discovers the JSONL session from OSC 7577 resume
 * metadata, `pi.session` label, explicit `--session` argv, or an unambiguous session directory;
 * refuses in-flight tool calls; never copies `~/.pi/agent/auth.json` or any credentials; and
 * always resumes with `pi ... --session <id>` (never `--continue`).
 */
export class PiAdapter implements AgentAdapter {
  readonly agent = "pi" as const;
  readonly #source: Machine;

  constructor(source: Machine) {
    this.#source = source;
  }

  recognizes(terminal: HcTerminal): boolean {
    const program = terminal.foreground?.argv[0];
    if (isPiExecutable(program)) return true;
    // On some platforms Node reports `node` as argv[0] while Pi identifies itself via OSC 7501 app="pi".
    return program !== undefined && basename(program) === "node" && terminal.status?.app === "pi";
  }

  buildResumeArgv(source: readonly string[], sessionId: string): ResumeArgvResult {
    return buildPiResumeArgv(source, sessionId);
  }

  async findSession(terminal: HcTerminal, options: FindSessionOptions = {}): Promise<SessionResult> {
    const foreground = terminal.foreground;
    if (foreground === undefined || !this.recognizes(terminal)) {
      return refuse("not_pi", `the foreground process of ${terminal.address} is not pi`);
    }

    const argvSelectors = extractPiSessionSelector(terminal.argv);
    if (argvSelectors.noSession) {
      return refuse("no_session", `${terminal.address} was started with --no-session and has no session file on disk`);
    }
    if (argvSelectors.agentDir !== undefined) {
      return refuse("flag_not_allowed", "--agent-dir");
    }
    if (argvSelectors.sessionDir !== undefined) {
      return refuse("flag_not_allowed", "--session-dir");
    }

    const resumeSelectors = terminal.resume === undefined ? undefined : extractPiSessionSelector(terminal.resume.argv);
    if (resumeSelectors?.agentDir !== undefined) return refuse("flag_not_allowed", "--agent-dir");
    if (resumeSelectors?.sessionDir !== undefined) return refuse("flag_not_allowed", "--session-dir");

    const sourceHome = await this.#source.home();
    const configDir = posix.join(sourceHome, ".pi", "agent");
    const sessionDir = posix.join(configDir, "sessions", encodePiSessionDir(terminal.cwd));

    const located = await this.#locateSessionFile(terminal, configDir, sessionDir, resumeSelectors?.session, argvSelectors.session ?? argvSelectors.sessionId);
    if ("ok" in located) return located;

    const { file: sessionFile, expectedId } = located;
    const vetted = await this.#vetSourceFile(configDir, sessionFile);
    if (vetted !== undefined) return vetted;

    const text = await this.#readSessionText(sessionFile);
    if (typeof text !== "string") return text;

    const inspection = inspectPiTranscript(text);
    if (!inspection.ok) {
      return refuse("session_registry_unreadable", `${sessionFile} on ${this.#source.name}: ${inspection.detail}`);
    }
    const { header, inFlightToolCalls } = inspection;

    if (header.cwd !== terminal.cwd || header.cwd !== foreground.cwd) {
      return refuse(
        "session_registry_stale",
        `session ${header.id} records cwd ${header.cwd}, which does not match terminal ${terminal.address} (${terminal.cwd})`,
      );
    }
    if (expectedId !== undefined && header.id !== expectedId) {
      return refuse(
        "session_mismatch",
        `${terminal.address} names session ${expectedId}, but ${sessionFile} holds session ${header.id}`,
      );
    }
    if (options.requireIdle !== false && inFlightToolCalls.length > 0) {
      return refuse(
        "tool_call_in_flight",
        `${terminal.address} has tool call(s) in flight (${formatInFlight(inFlightToolCalls)}); moving now would replay them as "No result provided"`,
      );
    }

    const version = await this.#readSourceVersion(terminal);
    const session: AgentSession = {
      id: header.id,
      configDir,
      ...(version === undefined ? {} : { version }),
      // Only carry the single JSONL transcript file; never auth.json, settings, manifests, or keys.
      transcript: { file: sessionFile },
    };
    return { ok: true, session };
  }

  async checkSourceIdle(
    terminal: HcTerminal,
    session: { id: string; transcriptFile: string },
  ): Promise<ResumeConfirmation> {
    if (terminal.state !== "live" || terminal.exit_code !== undefined) {
      return refuse("terminal_not_running", `${terminal.address} is ${terminal.state}`);
    }
    if (!this.recognizes(terminal)) {
      return refuse("not_pi", `the foreground process of ${terminal.address} is not pi`);
    }
    const text = await this.#readSessionText(session.transcriptFile);
    if (typeof text !== "string") return text;
    const inspection = inspectPiTranscript(text);
    if (!inspection.ok) {
      return refuse("session_unreadable", `${session.transcriptFile} on ${this.#source.name}: ${inspection.detail}`);
    }
    if (inspection.header.id !== session.id) {
      return refuse(
        "session_mismatch",
        `${session.transcriptFile} holds session ${inspection.header.id}, expected ${session.id}`,
      );
    }
    if (inspection.inFlightToolCalls.length > 0) {
      return refuse(
        "tool_call_in_flight",
        `${terminal.address} has tool call(s) in flight (${formatInFlight(inspection.inFlightToolCalls)}); moving now would replay them as "No result provided"`,
      );
    }
    return { ok: true };
  }

  async checkDestination(request: DestinationRequest, remote: RemoteRun): Promise<DestinationResult> {
    const { home } = request;
    const resolved = await resolvePiExecutable(request.executable, remote);
    if (!resolved.ok) return resolved;
    const executable = resolved.path;

    const printed = await remote.run([executable, "--version"]);
    if (printed.code !== 0) {
      const why = printed.stderr.trim() || `exit ${String(printed.code)}`;
      return refuseDestination("dest_executable_missing", `${executable} does not run on ${remote.machine}: ${why}`);
    }

    const configDir = posix.join(home, ".pi", "agent");
    const exists = await remote.run(["test", "-d", configDir]);
    if (exists.code !== 0) {
      return refuseDestination("dest_profile_missing", `${configDir} does not exist on ${remote.machine}`);
    }

    const version = parseVersion(printed.stdout);
    if (version === undefined) {
      return refuseDestination(
        "dest_agent_version_unknown",
        `${executable} --version on ${remote.machine} printed no major.minor.patch: ${printed.stdout.trim()}`,
      );
    }
    const source = request.sourceVersion === undefined ? undefined : parseVersion(request.sourceVersion);
    if (source === undefined) {
      return refuseDestination(
        "dest_agent_version_unknown",
        `the source version is ${request.sourceVersion ?? "absent"}, not a major.minor.patch, so ${remote.machine} cannot be compared`,
      );
    }
    if (isOlder(version, source)) {
      return refuseDestination(
        "dest_agent_older",
        `${executable} on ${remote.machine} is ${version.join(".")}, older than the source's ${source.join(".")}`,
      );
    }
    return { ok: true, configDir, version: version.join("."), executable };
  }

  async confirmResumed(
    terminal: HcTerminal,
    expected: ResumeExpectation,
    remote: RemoteRun,
  ): Promise<ResumeConfirmation> {
    if (terminal.state !== "live" || terminal.exit_code !== undefined) {
      const code = terminal.exit_code === undefined ? "" : ` with exit code ${String(terminal.exit_code)}`;
      return refuse("terminal_not_running", `${terminal.address} on ${remote.machine} is ${terminal.state}${code}`);
    }
    const foreground = terminal.foreground;
    if (foreground === undefined || !this.recognizes(terminal)) {
      return refuse("not_pi", `the foreground process of ${terminal.address} on ${remote.machine} is not pi`);
    }
    if (foreground.cwd !== terminal.cwd) {
      return refuse(
        "session_registry_stale",
        `foreground cwd ${foreground.cwd} of ${terminal.address} on ${remote.machine} does not match terminal cwd ${terminal.cwd}`,
      );
    }

    // If hc reports OSC 7577 resume metadata, confirm it names the expected session id.
    if (terminal.resume !== undefined) {
      const resumed = extractPiSessionSelector(terminal.resume.argv).session;
      if (resumed !== undefined && resumed !== expected.sessionId && !resumed.endsWith(`_${expected.sessionId}.jsonl`)) {
        return refuse(
          "session_mismatch",
          `${terminal.address} on ${remote.machine} reports OSC 7577 session ${resumed}, expected ${expected.sessionId}`,
        );
      }
    }

    const labelFile = terminal.labels?.["pi.session"];
    const hasLabel = labelFile !== undefined && labelFile !== "";
    if (hasLabel) {
      if (!isAllowedPiSessionFile(expected.configDir, labelFile)) {
        return refuse(
          "session_label_unreadable",
          `the pi.session label of ${terminal.address} (${labelFile}) is not a valid session file under ${expected.configDir}/sessions`,
        );
      }
      return this.#confirmRemoteHeader(labelFile, terminal, expected, remote);
    }

    const launchedSelector = extractPiSessionSelector(terminal.argv).session;
    if (launchedSelector === undefined) {
      return refuse("no_session", `${terminal.address} on ${remote.machine} carries neither a pi.session label nor --session`);
    }
    if (launchedSelector !== expected.sessionId && !launchedSelector.endsWith(`_${expected.sessionId}.jsonl`)) {
      return refuse(
        "session_mismatch",
        `${terminal.address} on ${remote.machine} was launched with --session ${launchedSelector}, expected ${expected.sessionId}`,
      );
    }
    if (expected.sessionFile !== undefined) {
      if (!isAllowedPiSessionFile(expected.configDir, expected.sessionFile)) {
        return refuse("session_registry_unreadable", `${expected.sessionFile} is not under ${expected.configDir}/sessions`);
      }
      return this.#confirmRemoteHeader(expected.sessionFile, terminal, expected, remote);
    }
    return { ok: true };
  }

  async #confirmRemoteHeader(
    file: string,
    terminal: HcTerminal,
    expected: ResumeExpectation,
    remote: RemoteRun,
  ): Promise<ResumeConfirmation> {
    const read = await remote.run(["head", "-n", "1", "--", file]);
    if (read.code !== 0) {
      const exists = await remote.run(["test", "-e", file]);
      if (exists.code !== 0) return refuse("no_session", `${file} does not exist on ${remote.machine}`);
      return refuse("session_registry_unreadable", `${file} cannot be read on ${remote.machine}`);
    }
    const parsed = parsePiHeader(read.stdout.trim());
    if (!parsed.ok) {
      return refuse("session_registry_unreadable", `${file} on ${remote.machine}: ${parsed.detail}`);
    }
    if (parsed.header.cwd !== terminal.cwd) {
      return refuse(
        "session_registry_stale",
        `${file} on ${remote.machine} records cwd ${parsed.header.cwd}, expected ${terminal.cwd}`,
      );
    }
    if (parsed.header.id !== expected.sessionId) {
      return refuse(
        "session_mismatch",
        `${terminal.address} on ${remote.machine} runs session ${parsed.header.id}, expected ${expected.sessionId}`,
      );
    }
    return { ok: true };
  }

  async #locateSessionFile(
    terminal: HcTerminal,
    configDir: string,
    sessionDir: string,
    resumeSelector: string | undefined,
    argvSelector: string | undefined,
  ): Promise<{ file: string; expectedId?: string } | Refusal> {
    const labelFile = terminal.labels?.["pi.session"];
    const hasLabel = labelFile !== undefined && labelFile !== "";
    if (hasLabel && !isAllowedPiSessionFile(configDir, labelFile)) {
      return refuse(
        "session_label_unreadable",
        `the pi.session label of ${terminal.address} (${labelFile}) is not a valid session file under ${configDir}/sessions`,
      );
    }

    if (hasLabel) {
      // Cross-check the live pi.session label only against live OSC 7577 resume metadata,
      // never against historical launch argv (which stays stale after in-session /new or /resume).
      const expectedId = resumeSelector !== undefined && !posix.isAbsolute(resumeSelector) ? resumeSelector : undefined;
      if (resumeSelector !== undefined && posix.isAbsolute(resumeSelector) && resumeSelector !== labelFile) {
        return refuse(
          "session_mismatch",
          `${terminal.address} labels ${labelFile}, but OSC 7577 resume names ${resumeSelector}`,
        );
      }
      return expectedId === undefined ? { file: labelFile } : { file: labelFile, expectedId };
    }

    const explicitSelector = resumeSelector ?? argvSelector;
    if (explicitSelector !== undefined) {
      if (posix.isAbsolute(explicitSelector)) {
        if (!isAllowedPiSessionFile(configDir, explicitSelector)) {
          return refuse(
            "session_label_unreadable",
            `--session path ${explicitSelector} is not an allowed session file under ${configDir}/sessions`,
          );
        }
        return { file: explicitSelector };
      }
      return this.#findById(sessionDir, explicitSelector);
    }

    const listed = await this.#listSessionDir(sessionDir);
    if ("ok" in listed) return listed;
    if (listed.length === 0) {
      return refuse("no_session", `no Pi session file found under ${sessionDir} on ${this.#source.name}`);
    }
    if (listed.length > 1) {
      return refuse(
        "session_ambiguous",
        `found ${String(listed.length)} Pi session files under ${sessionDir} on ${this.#source.name}; cannot guess which belongs to ${terminal.address} without OSC 7577 resume metadata, a pi.session label, or --session <id>`,
      );
    }
    const only = listed[0];
    if (only === undefined) return refuse("no_session", `no Pi session file found under ${sessionDir}`);
    return { file: only };
  }

  async #findById(sessionDir: string, id: string): Promise<{ file: string; expectedId: string } | Refusal> {
    if (id.includes("/") || id.includes("..")) {
      return refuse("session_label_unreadable", `invalid Pi session id ${JSON.stringify(id)}`);
    }
    const listed = await this.#listSessionDir(sessionDir);
    if ("ok" in listed) return listed;
    const suffix = `_${id}.jsonl`;
    const matches = listed.filter((path) => basename(path).endsWith(suffix));
    if (matches.length === 0) {
      return refuse("no_session", `no Pi session matching id ${id} under ${sessionDir} on ${this.#source.name}`);
    }
    if (matches.length > 1) {
      return refuse("session_ambiguous", `multiple Pi session files match id ${id} under ${sessionDir} on ${this.#source.name}`);
    }
    const matched = matches[0];
    if (matched === undefined) return refuse("no_session", `no Pi session matching id ${id}`);
    return { file: matched, expectedId: id };
  }

  async #listSessionDir(sessionDir: string): Promise<readonly string[] | Refusal> {
    try {
      const entries = await this.#source.entries(sessionDir);
      return directSessionFiles(sessionDir, entries);
    } catch (error) {
      if (!(error instanceof MachineError)) throw error;
      if (error.code === "ENOENT") {
        return refuse("no_session", `${sessionDir} does not exist on ${this.#source.name}`);
      }
      return refuse("session_unreadable", `${sessionDir} cannot be read on ${this.#source.name}: ${error.message}`);
    }
  }

  async #vetSourceFile(configDir: string, sessionFile: string): Promise<Refusal | undefined> {
    if (!isAllowedPiSessionFile(configDir, sessionFile)) {
      return refuse("session_unreadable", `${sessionFile} is not an allowed Pi session file under ${configDir}/sessions`);
    }
    try {
      const entryKind = await this.#source.kind(sessionFile);
      if (entryKind === undefined) {
        return refuse("no_session", `${sessionFile} does not exist on ${this.#source.name}`);
      }
      if (entryKind === "symlink") {
        return refuse("session_unreadable", `${sessionFile} on ${this.#source.name} is a symlink`);
      }
      if (entryKind !== "file") {
        return refuse("session_unreadable", `${sessionFile} on ${this.#source.name} is not a regular file`);
      }
      const [configReal, fileReal] = await Promise.all([
        this.#source.realpath(configDir),
        this.#source.realpath(sessionFile),
      ]);
      if (!isAllowedPiSessionFile(configReal, fileReal)) {
        return refuse("session_unreadable", `${sessionFile} resolves outside ${configDir}/sessions`);
      }
      return undefined;
    } catch (error) {
      if (!(error instanceof MachineError)) throw error;
      if (error.code === "ENOENT") {
        return refuse("no_session", `${sessionFile} does not exist on ${this.#source.name}`);
      }
      return refuse("session_unreadable", `${sessionFile} cannot be inspected on ${this.#source.name}: ${error.message}`);
    }
  }

  async #readSessionText(sessionFile: string): Promise<string | Refusal> {
    try {
      return await this.#source.readFile(sessionFile);
    } catch (error) {
      if (!(error instanceof MachineError)) throw error;
      if (error.code === "ENOENT") {
        return refuse("no_session", `${sessionFile} does not exist on ${this.#source.name}`);
      }
      // `hc file read` caps at 8 MiB; read large remote Pi sessions in ranges via `od`.
      if (this.#source.name !== "local" && error.message.includes("truncated")) {
        return this.#readRemoteRanges(sessionFile);
      }
      return refuse("session_unreadable", `${sessionFile} cannot be read on ${this.#source.name}: ${error.message}`);
    }
  }

  async #readRemoteRanges(sessionFile: string): Promise<string | Refusal> {
    try {
      const sizeOf = async (): Promise<number | undefined> => {
        const countReply = await this.#source.exec(["wc", "-c", "--", sessionFile], { timeoutSeconds: READ_RANGE_TIMEOUT_S });
        const counted = countReply.code === 0 ? /^\s*(\d+)\s/.exec(countReply.stdout) : null;
        return counted?.[1] === undefined ? undefined : Number(counted[1]);
      };
      const size = await sizeOf();
      if (size === undefined) {
        return refuse("session_unreadable", `wc -c ${sessionFile} on ${this.#source.name} failed`);
      }
      const parts: Buffer[] = [];
      for (let offset = 0; offset < size; offset += READ_RANGE_BYTES) {
        const count = Math.min(READ_RANGE_BYTES, size - offset);
        const printed = await this.#source.exec(
          ["od", "-An", "-v", "-tx1", "-j", String(offset), "-N", String(count), "--", sessionFile],
          { timeoutSeconds: READ_RANGE_TIMEOUT_S },
        );
        if (printed.code !== 0) {
          return refuse("session_unreadable", `od ${sessionFile} on ${this.#source.name} exited ${String(printed.code)}`);
        }
        const hexBytes = printed.stdout.split(/\s+/).filter((token) => token !== "");
        if (hexBytes.length !== count || hexBytes.some((token) => !/^[0-9a-f]{2}$/.test(token))) {
          return refuse("session_unreadable", `od ${sessionFile} on ${this.#source.name} printed unexpected byte count`);
        }
        parts.push(Buffer.from(hexBytes.join(""), "hex"));
      }
      const after = await sizeOf();
      if (after !== size) {
        return refuse(
          "session_unreadable",
          `${sessionFile} on ${this.#source.name} changed while it was read (${String(size)} -> ${String(after ?? "unknown")} bytes)`,
        );
      }
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return refuse("session_unreadable", `${sessionFile} cannot be read on ${this.#source.name}: ${detail}`);
    }
  }

  async #readSourceVersion(terminal: HcTerminal): Promise<string | undefined> {
    const candidates: string[] = ["pi"];
    const unwrapped = unwrapPiArgv(terminal.argv)[0];
    if (isPiExecutable(unwrapped) && unwrapped !== undefined && unwrapped !== "pi") {
      candidates.push(unwrapped);
    }
    for (const candidate of candidates) {
      try {
        const reply = await this.#source.exec([candidate, "--version"], { timeoutSeconds: VERSION_TIMEOUT_S });
        if (reply.code === 0) {
          const parsed = parseVersion(reply.stdout);
          if (parsed !== undefined) return parsed.join(".");
        }
      } catch {
        // Try next candidate; version absence is checked during preflight.
      }
    }
    return undefined;
  }
}
