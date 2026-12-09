import type { HcTerminal } from "../platform/hc.ts";

export type AgentSession = {
  id: string;
  configDir: string;
  version?: string;
  transcript: { file: string; dir?: string };
  /** The program and flags the agent recorded for its own launch, when the session was found by that record. */
  launch?: { bin: string; flags: readonly string[] };
};

export type AdapterRefusalReason =
  | "not_claude"
  | "not_pi"
  | "config_dir_unknown"
  | "no_session"
  | "session_ambiguous"
  | "session_registry_unreadable"
  | "session_label_unreadable"
  | "session_registry_stale"
  | "session_unreadable"
  | "session_mismatch"
  | "tool_call_in_flight"
  | "terminal_not_running"
  | "flag_not_allowed"
  | "flag_missing_value";

export type AdapterRefusal = { reason: AdapterRefusalReason; detail: string };

export type SessionResult = { ok: true; session: AgentSession } | { ok: false; refusal: AdapterRefusal };

export type ResumeArgvResult = { ok: true; argv: readonly string[] } | { ok: false; refusal: AdapterRefusal };

export type DestinationRefusalReason =
  | "dest_executable_missing"
  | "dest_profile_missing"
  | "dest_agent_older"
  | "dest_agent_version_unknown";

export type DestinationRefusal = { reason: DestinationRefusalReason; detail: string };

/** Runs a program on the destination machine, with no shell; a non-zero exit is a result. */
export type RemoteRun = {
  machine: string;
  run(argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }>;
};

export type DestinationRequest = {
  /** The program the destination will run to resume the session. */
  executable: string;
  /** The destination user's home directory. */
  home: string;
  /** The environment assignments that precede the executable in the resume command. */
  env?: Readonly<Record<string, string>>;
  /** What the source ran, as that agent prints it. */
  sourceVersion?: string;
};

export type DestinationResult =
  | { ok: true; configDir: string; version: string; executable?: string }
  | { ok: false; refusal: DestinationRefusal };

export type ResumeExpectation = {
  /** The session the destination terminal must be running. */
  sessionId: string;
  /** The agent's config directory on the destination, from `checkDestination`. */
  configDir: string;
  /** The expected session file on the destination, when known by the caller. */
  sessionFile?: string;
};

export type ResumeConfirmation = { ok: true } | { ok: false; refusal: AdapterRefusal };

export type FindSessionOptions = {
  /** False when planning a detached self-move while the source terminal is still executing. */
  requireIdle?: boolean;
};

/** What the core needs from a coding agent; each agent enters through one implementation. */
export interface AgentAdapter {
  /** Agent identifier when distinct from the default Claude adapter. */
  readonly agent?: "claude" | "pi";
  /** Whether the terminal is running this agent. */
  recognizes(terminal: HcTerminal): boolean;
  /** The session behind a recognized terminal and where its transcript lives, or why it cannot be found. */
  findSession(terminal: HcTerminal, options?: FindSessionOptions): Promise<SessionResult>;
  /** The command that resumes the session, derived from the argv the terminal was started with. */
  buildResumeArgv(source: readonly string[], sessionId: string): ResumeArgvResult;
  /**
   * Whether the destination can resume the session: the executable runs there, its
   * profile directory exists and its version is not older than the source's. Read-only.
   */
  checkDestination(request: DestinationRequest, remote: RemoteRun): Promise<DestinationResult>;
  /**
   * Whether a destination terminal resumed the expected session: it is live, its foreground
   * is this agent and the agent's session registry on the destination names that session for
   * that process and folder. Read-only; a failing remote run rejects.
   */
  confirmResumed(terminal: HcTerminal, expected: ResumeExpectation, remote: RemoteRun): Promise<ResumeConfirmation>;
  /**
   * Optional agent-specific idle verification right before stopping the source terminal
   * (for example, checking that no Pi tool call started in flight during the move).
   */
  checkSourceIdle?(terminal: HcTerminal, session: { id: string; transcriptFile: string }): Promise<ResumeConfirmation>;
}
