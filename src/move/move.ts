import { posix } from "node:path";
import { carryGit, parkSource, preflightGitCarry, undoGitCarry, type GitCarryRefusal } from "../git-carry/index.ts";
import { describeDirty, dirtyForJson, type DirtyEntry } from "../git-carry/dirty-detail.ts";
import { HcError, type Hc, type HcTerminal, type HcWaitOutcome } from "../platform/hc.ts";
import { HcMachine, MachineError } from "../platform/machine.ts";
import type { Runner } from "../platform/process.ts";
import type { RemoteRun } from "../session/agent-adapter.ts";
import { planSession, type SessionPlan, type SessionRefusal } from "../session/index.ts";
import { resolvePiExecutable } from "../session/pi-adapter.ts";
import { rewritePiSessionPath, rewritePiTranscript } from "../session/pi-transcript.ts";
import {
  preflight,
  scanNestedGitRepos,
  type PreflightDestination,
  type PreflightRefusalReason,
} from "../preflight/index.ts";
import {
  carryTranscript,
  preflightTranscriptCarry,
  TranscriptCarryError,
  TranscriptPutBackError,
  undoTranscriptCarry,
  type TranscriptPreflightRefusalReason,
} from "../transcript-carry/index.ts";

type Carried = Extract<Awaited<ReturnType<typeof carryGit>>, { status: "carried" | "failed" }>;
type TranscriptCarried = Awaited<ReturnType<typeof carryTranscript>>;
type Parked = Awaited<ReturnType<typeof parkSource>>;

export type MoveDeps = {
  hc: Hc;
  /** Runs programs on this machine, such as git. */
  run: Runner;
  /** This machine's home directory, the one the transcript's paths are rewritten from. */
  home: string;
};

type Reason = {
  reason: string;
  detail: string;
  /** For `dest_dirty`: the entries (status code and path) that make the destination dirty, capped. */
  dirty?: readonly DirtyEntry[];
  /** For `dest_dirty`: how many further dirty entries were left out of `dirty`. */
  dirtyMore?: number;
};
export type Forget = "done" | "failed" | "not_recorded";

export type LabelCarryReport = {
  /** Labels successfully set on the destination terminal (via `hc run --label` or `hc label`). */
  applied: Readonly<Record<string, string>>;
  /** Non-fatal warnings from label application or collision skipping; never fail or roll back a move. */
  warnings: readonly string[];
};

export type PiPreMutationRefusalReason =
  | Exclude<SessionRefusal["reason"], "config_dir_unknown">
  | PreflightRefusalReason
  | GitCarryRefusal
  | TranscriptPreflightRefusalReason
  | "session_only_unsupported";

export type MoveRequest = {
  terminal: string;
  machine: string;
  timeoutSeconds: number;
  sessionOnly?: boolean;
};

export type DryRunRequest = {
  terminal: string;
  machine: string;
  sessionOnly?: boolean;
};

export type DryRunOutcome =
  | { ok: true; plan: SessionPlan; sessionOnly: boolean; warnings: readonly string[] }
  | { ok: false; refusal: Reason };

export type MoveOutcome =
  /** The destination runs the session and the source is stopped; `parked` says whether the source checkout was reset. */
  | {
      status: "moved";
      plan: SessionPlan;
      destination: string;
      parked: Parked;
      relocated?: undefined;
      sessionOnly?: undefined;
      labels?: LabelCarryReport;
      warnings?: readonly string[];
    }
  /** A `--session-only` Pi move: only the transcript moved; git carry and source parking were skipped. */
  | {
      status: "moved";
      plan: SessionPlan;
      destination: string;
      sessionOnly: true;
      warnings: readonly string[];
      relocated?: undefined;
      parked?: undefined;
      labels?: LabelCarryReport;
    }
  /**
   * A session on a disk both machines share was stopped on the source and resumed on the destination. `forget` is
   * `done` when the core's herdr-wake record was removed, `failed` (with `forgetDetail`) when removing it did not
   * work, and `not_recorded` for a source on an hc machine, which herdr-wake does not record.
   */
  | {
      status: "moved";
      plan: SessionPlan;
      relocated: true;
      destination: string;
      forget: Forget;
      forgetDetail?: string;
      sessionOnly?: true;
      warnings?: readonly string[];
      labels?: LabelCarryReport;
    }
  /** A relocation could not stop the source terminal, so nothing was resumed elsewhere. */
  | { status: "source_not_stopped"; detail: string }
  /** Nothing changed on either side. */
  | ({ status: "refused" } & { refusal: Reason })
  /** The destination did not come up and was put back as it was; a carried move never touched the source, and a relocation resumed the session on the source again as `resumedAt`. */
  | ({ status: "rolled_back"; resumedAt?: string } & Reason)
  /** The destination did not come up and the rollback failed; `left` names what stays on the destination, or for a relocation (`relocated`) what the source and destination may still run. */
  | { status: "rollback_failed"; cause: string; left: string[]; relocated?: true }
  /** The destination runs the session but the source terminal could not be stopped, so both run. */
  | { status: "source_running"; destination: string; detail: string };

const GIT_REFUSALS: Readonly<Record<string, string>> = {
  source_detached: "the source checkout is on a detached HEAD",
  source_no_commit: "the source checkout has no commit",
  machine_without_ssh: "the destination is not reachable over ssh from this machine",
  dest_repo_missing: "the destination has no repository at the source's path",
  dest_dirty: "the destination checkout has uncommitted changes",
  dest_diverged: "the destination's branch holds commits the source does not",
};


/** Builds a git-carry refusal, adding the dirty entries to the message and to `--json` when the refusal is `dest_dirty`. */
function gitRefusal(git: { reason: GitCarryRefusal; dirty?: readonly DirtyEntry[] }): Reason {
  const base = GIT_REFUSALS[git.reason] ?? git.reason;
  if (git.reason !== "dest_dirty" || git.dirty === undefined || git.dirty.length === 0) return { reason: git.reason, detail: base };
  const json = dirtyForJson(git.dirty);
  return { reason: git.reason, detail: describeDirty(base, git.dirty), dirty: json.entries, dirtyMore: json.more };
}

/** A destination that did not come up, with why. */
class DidNotComeUp extends Error {
  readonly reason: string;

  constructor(reason: string, detail: string) {
    super(detail);
    this.name = "DidNotComeUp";
    this.reason = reason;
  }
}

/** What the move has written on the destination so far, which a rollback takes back. */
type Written = { git?: Carried; transcript?: TranscriptCarried; address?: string };

type PreparedMove =
  | {
      ok: true;
      plan: SessionPlan;
      destination?: PreflightDestination;
      sourceHome?: string;
      destCwd?: string;
      destRoot?: string;
      sessionOnly: boolean;
      warnings: string[];
    }
  | { ok: false; refusal: Reason };

/**
 * Shared strictly read-only preparation pipeline used by both `dryRunSession` and `moveSession`.
 * For Pi sessions, every pre-mutation refusal (planning, cwd/git matrix, destination executable/version/profile,
 * git pre-carry checks when not session-only, transcript pre-carry checks, and non-fatal warnings) runs here so
 * `--dry-run` and real moves stay in lockstep. Claude dry-run preserves upstream plan-only behavior unless
 * `--session-only` is passed (which is refused identically in both modes).
 */
async function prepareMove(
  request: { terminal: string; machine: string; sessionOnly?: boolean },
  deps: MoveDeps,
  mode: "dry-run" | "move",
): Promise<PreparedMove> {
  const { terminal, machine } = request;
  const sessionOnly = request.sessionOnly === true;
  const planned = await planSession({ terminal, machine }, { hc: deps.hc, home: deps.home });
  if (!planned.ok) return { ok: false, refusal: planned.refusal };
  const { plan } = planned;

  if (sessionOnly && plan.agent !== "pi") {
    return {
      ok: false,
      refusal: {
        reason: "session_only_unsupported",
        detail: "--session-only is only supported for Pi sessions; omit --session-only for Claude sessions",
      },
    };
  }

  if (plan.agent !== "pi" && mode === "dry-run") {
    return { ok: true, plan, sessionOnly: false, warnings: [] };
  }

  const checked = await preflight(
    { plan, machine, ...(sessionOnly ? { sessionOnly } : {}) },
    { hc: deps.hc, run: deps.run, adapter: plan.adapter },
  );
  if (!checked.ok) return { ok: false, refusal: checked.refusal };

  if (plan.agent !== "pi") {
    return { ok: true, plan, destination: checked.destination, sessionOnly: false, warnings: [] };
  }

  const source = remoteSource(plan);
  const sourceHome = plan.sourceHome ?? (source === undefined ? deps.home : await new HcMachine(source, deps.hc).home());
  const destCwd = checked.destination.cwd ?? plan.cwd;
  const destRoot = checked.destination.repoRoot;
  const destTranscriptFile = rewritePiSessionPath(
    plan.transcript.file,
    plan.session.configDir,
    checked.destination.configDir,
    plan.cwd,
    sourceHome,
    checked.destination.home,
  );
  const warnings: string[] = [];

  if (!plan.relocate && !sessionOnly) {
    const gitCheck = await preflightGitCarry(
      {
        cwd: plan.cwd,
        ...(destCwd === plan.cwd ? {} : { destCwd }),
        ...(destRoot === undefined ? {} : { destRoot }),
        machine,
        ...(source === undefined ? {} : { source }),
        id: plan.session.id,
      },
      { hc: deps.hc, run: deps.run },
    );
    if (!gitCheck.ok) {
      return {
        ok: false,
        refusal: gitRefusal(gitCheck),
      };
    }
  }

  if (!plan.relocate) {
    const transcriptCheck = await preflightTranscriptCarry(
      {
        machine,
        ...(source === undefined ? {} : { sourceMachine: source }),
        transcript: plan.transcript,
        sourceConfigDir: plan.session.configDir,
        sourceHome,
        destConfigDir: checked.destination.configDir,
        destHome: checked.destination.home,
        rewrite: rewritePiTranscript,
        destPathFor: (sourcePath: string) =>
          rewritePiSessionPath(sourcePath, plan.session.configDir, checked.destination.configDir, plan.cwd, sourceHome, checked.destination.home),
      },
      { hc: deps.hc },
    );
    if (!transcriptCheck.ok) return { ok: false, refusal: transcriptCheck.refusal };
    warnings.push(...transcriptCheck.warnings);
  }

  if (mode === "dry-run" && plan.labels?.deferred["name"] !== undefined) {
    const nameValue = plan.labels.deferred["name"];
    const conflict = await findLiveNameCollision(deps.hc, machine, "", plan.terminal, nameValue);
    if (conflict !== undefined) {
      warnings.push(`label name=${nameValue} collides with live terminal ${conflict} on ${machine} and will be skipped`);
    }
  }

  if (sessionOnly) {
    warnings.push(...(await scanNestedGitRepos(plan.cwd, source, { hc: deps.hc, run: deps.run })));
  }

  const outputPlan: SessionPlan =
    mode === "dry-run"
      ? {
          ...plan,
          sourceHome,
          destination: {
            home: checked.destination.home,
            cwd: destCwd,
            configDir: checked.destination.configDir,
            transcriptFile: destTranscriptFile,
            ...(checked.destination.executable === undefined ? {} : { executable: checked.destination.executable }),
          },
        }
      : plan;

  return {
    ok: true,
    plan: outputPlan,
    destination: checked.destination,
    sourceHome,
    destCwd,
    ...(destRoot === undefined ? {} : { destRoot }),
    sessionOnly,
    warnings,
  };
}

/** Runs all read-only planning, preflight, and warning checks without writing, pushing, starting, or stopping anything. */
export async function dryRunSession(request: DryRunRequest, deps: MoveDeps): Promise<DryRunOutcome> {
  const ready = await prepareMove(request, deps, "dry-run");
  if (!ready.ok) return ready;
  return { ok: true, plan: ready.plan, sessionOnly: ready.sessionOnly, warnings: ready.warnings };
}

/**
 * Moves the planned session: checks everything, then carries git (unless `--session-only`) and the transcript,
 * resumes the session on the destination and waits until it is idle there, confirms the destination registry names
 * the session, then stops the source terminal and parks the source checkout (skipped in `--session-only`). A refusal
 * before the first write changes nothing. A destination that does not come up, or a step failing after the first
 * write, is rolled back (destination terminal, transcript, and git when carried) and never touches the source; so
 * does a source that, read again right before it is stopped, is no longer idle. Two machines that share the
 * session's disk take a different path: the same checks, then the source is stopped and the session resumed on the
 * destination (see `relocateSession`). Throws only for a failure before the first write.
 */
export async function moveSession(request: MoveRequest, deps: MoveDeps): Promise<MoveOutcome> {
  const { terminal, machine } = request;
  const ready = await prepareMove(request, deps, "move");
  if (!ready.ok) return { status: "refused", refusal: ready.refusal };
  const { plan, sessionOnly, warnings } = ready;
  const destInfo = ready.destination;
  if (destInfo === undefined) {
    throw new Error("preflight destination missing after move preparation");
  }
  if (plan.relocate) {
    return relocateSession(plan, destInfo, request.timeoutSeconds, deps, { sessionOnly, warnings });
  }

  const source = remoteSource(plan);
  const sourceHome =
    ready.sourceHome ?? (source === undefined ? deps.home : await new HcMachine(source, deps.hc).home());
  const destCwd = ready.destCwd ?? (plan.agent === "pi" ? (destInfo.cwd ?? plan.cwd) : plan.cwd);
  const destRoot = ready.destRoot ?? (plan.agent === "pi" ? destInfo.repoRoot : undefined);

  if (sessionOnly) {
    const written: Written = {};
    let resumed: ResumedTerminal;
    try {
      resumed = await comeUp(plan, { dest: destInfo, destCwd, sourceHome }, request.timeoutSeconds, written, deps);
      await requireSourceIdle(plan, deps.hc);
    } catch (error) {
      return rollBack(written, error, deps);
    }
    const { address: destination } = resumed;
    try {
      await deps.hc.kill(terminal);
    } catch (error) {
      return { status: "source_running", destination, detail: messageOf(error) };
    }
    const postStopLabels = { ...resumed.pendingLabels, ...(plan.labels?.deferred ?? {}) };
    const labels = await applyPostStopLabels(
      destination,
      plan.machine,
      plan.terminal,
      postStopLabels,
      resumed.appliedLabels,
      resumed.labelWarnings,
      deps.hc,
    );
    return {
      status: "moved",
      plan,
      destination,
      sessionOnly: true,
      warnings,
      ...(labels === undefined ? {} : { labels }),
    };
  }

  const git = await carryGit(
    {
      cwd: plan.cwd,
      ...(destCwd === plan.cwd ? {} : { destCwd }),
      ...(destRoot === undefined ? {} : { destRoot }),
      machine,
      ...(source === undefined ? {} : { source }),
      id: plan.session.id,
    },
    { hc: deps.hc, run: deps.run },
  );
  if (git.status === "refused") {
    return { status: "refused", refusal: gitRefusal(git) };
  }

  const written: Written = { git };
  if (git.status === "failed") {
    return rollBack(written, new DidNotComeUp("git_carry_failed", `${git.step}: ${git.detail}`), deps);
  }
  let resumed: ResumedTerminal;
  try {
    resumed = await comeUp(plan, { dest: destInfo, destCwd, sourceHome }, request.timeoutSeconds, written, deps);
    await requireSourceIdle(plan, deps.hc);
  } catch (error) {
    return rollBack(written, error, deps);
  }
  const { address: destination } = resumed;

  try {
    await deps.hc.kill(terminal);
  } catch (error) {
    return { status: "source_running", destination, detail: messageOf(error) };
  }
  const postStopLabels = { ...resumed.pendingLabels, ...(plan.labels?.deferred ?? {}) };
  const labels = await applyPostStopLabels(
    destination,
    plan.machine,
    plan.terminal,
    postStopLabels,
    resumed.appliedLabels,
    resumed.labelWarnings,
    deps.hc,
  );
  return {
    status: "moved",
    plan,
    destination,
    parked: await park(git, deps),
    ...(labels === undefined ? {} : { labels }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

/**
 * Moves a session between machines that share its disk, after the preflight: nothing is carried or parked. The
 * source is checked idle and stopped; the core's herdr-wake record is forgotten (a failed forget is reported, not
 * undone); then the session resumes on the destination, and on the source again when the destination does not come up.
 */
async function relocateSession(
  plan: SessionPlan,
  dest: { executable?: string },
  timeoutSeconds: number,
  deps: MoveDeps,
  options: { sessionOnly: boolean; warnings: readonly string[] },
): Promise<MoveOutcome> {
  try {
    await requireSourceIdle(plan, deps.hc);
  } catch (error) {
    return error instanceof DidNotComeUp
      ? { status: "refused", refusal: { reason: error.reason, detail: error.message } }
      : { status: "refused", refusal: describe(error) };
  }
  try {
    await deps.hc.kill(plan.terminal);
  } catch (error) {
    return { status: "source_not_stopped", detail: messageOf(error) };
  }
  const forgot = await forgetRecord(plan, deps);

  const configDir = plan.session.configDir;
  let started: string | undefined;
  try {
    const resumed = await resumeOn(
      plan,
      {
        machine: plan.machine,
        cwd: plan.cwd,
        configDir,
        ...(dest.executable === undefined ? {} : { executable: dest.executable }),
        ...(plan.agent === "pi" ? { sessionFile: plan.transcript.file } : {}),
        ...(plan.labels === undefined ? {} : { labels: plan.labels.carry }),
        timeoutSeconds,
        onStarted: (address) => void (started = address),
      },
      deps,
    );
    const postStopLabels = { ...resumed.pendingLabels, ...(plan.labels?.deferred ?? {}) };
    const labels = await applyPostStopLabels(
      resumed.address,
      plan.machine,
      plan.terminal,
      postStopLabels,
      resumed.appliedLabels,
      resumed.labelWarnings,
      deps.hc,
    );
    return {
      status: "moved",
      plan,
      relocated: true,
      destination: resumed.address,
      ...forgot,
      ...(options.sessionOnly ? { sessionOnly: true as const, warnings: options.warnings } : options.warnings.length === 0 ? {} : { warnings: options.warnings }),
      ...(labels === undefined ? {} : { labels }),
    };
  } catch (error) {
    return backToSource(plan, { cause: error, started, timeoutSeconds }, deps);
  }
}

/**
 * Removes the core terminal's herdr-wake record so a reboot does not resume the session there too. herdr-wake keeps
 * one record folder holding only the core's terminals, and terminal ids repeat across machines, so a source on an
 * hc machine is never forgotten.
 */
async function forgetRecord(plan: SessionPlan, deps: MoveDeps): Promise<{ forget: Forget; forgetDetail?: string }> {
  if (remoteSource(plan) !== undefined) return { forget: "not_recorded" };
  try {
    const result = await deps.hc.exec(["herdr-wake", "forget", plan.terminal], {});
    if (result.code === 0) return { forget: "done" };
    return { forget: "failed", forgetDetail: `herdr-wake forget ${plan.terminal} exited ${result.code}: ${result.stderr.trim()}` };
  } catch (error) {
    return { forget: "failed", forgetDetail: messageOf(error) };
  }
}

/** The destination did not come up: stops its terminal, then resumes the session on the source machine again. */
async function backToSource(
  plan: SessionPlan,
  failure: { cause: unknown; started: string | undefined; timeoutSeconds: number },
  deps: MoveDeps,
): Promise<MoveOutcome> {
  const { cause, started, timeoutSeconds } = failure;
  const reason = describe(cause);
  const machine = plan.source ?? "local";
  const command = plan.resume.argv.map(shellQuote).join(" ");
  const stranded = `the session runs nowhere; resume it on ${machine}: ${command}`;
  if (started !== undefined) {
    const address = started;
    try {
      await deps.hc.kill(address);
    } catch (error) {
      return {
        status: "rollback_failed",
        relocated: true,
        cause: `${reason.reason}: ${reason.detail}`,
        left: [`terminal ${address} may still run (${messageOf(error)}); if it does not, ${stranded}`],
      };
    }
  }
  try {
    let sourceExecutable: string | undefined;
    if (plan.agent === "pi") {
      const place = machine === "local" ? {} : { on: machine };
      const resolved = await resolvePiExecutable(plan.resume.argv[0] ?? "pi", {
        machine,
        run: (argv) => deps.hc.exec(argv, place),
      });
      if (!resolved.ok) throw new DidNotComeUp(resolved.refusal.reason, resolved.refusal.detail);
      sourceExecutable = resolved.path;
    }
    const sourceCarryLabels =
      plan.labels === undefined
        ? undefined
        : Object.fromEntries(Object.entries(plan.labels.carry).filter(([key]) => key !== "teleport.from"));
    const resumed = await resumeOn(
      plan,
      {
        machine,
        cwd: plan.cwd,
        configDir: plan.session.configDir,
        ...(sourceExecutable === undefined ? {} : { executable: sourceExecutable }),
        ...(plan.agent === "pi" ? { sessionFile: plan.transcript.file } : {}),
        ...(sourceCarryLabels === undefined ? {} : { labels: sourceCarryLabels }),
        timeoutSeconds,
        onStarted: () => undefined,
      },
      deps,
    );
    const postStopLabels = { ...resumed.pendingLabels, ...(plan.labels?.deferred ?? {}) };
    await applyPostStopLabels(
      resumed.address,
      machine,
      plan.terminal,
      postStopLabels,
      resumed.appliedLabels,
      resumed.labelWarnings,
      deps.hc,
    );
    return { status: "rolled_back", ...reason, resumedAt: resumed.address };
  } catch (error) {
    return { status: "rollback_failed", relocated: true, cause: `${reason.reason}: ${reason.detail}`, left: [`${stranded} (${messageOf(error)})`] };
  }
}

/** Quotes one word for a shell command line shown to a person. */
export function shellQuote(token: string): string {
  return /^[\w@%+=:,./-]+$/.test(token) ? token : `'${token.replaceAll("'", `'\\''`)}'`;
}

/** Replaces bare `pi` with the destination's resolved absolute binary path so `hc run` never matches an `hc` template. */
function resolvePiLaunchArgv(argv: readonly string[], executable: string | undefined, machine: string): readonly string[] {
  if (executable === undefined || !posix.isAbsolute(executable) || /[\r\n\0]/.test(executable) || executable.endsWith("/")) {
    throw new DidNotComeUp(
      "dest_executable_missing",
      `no absolute pi binary path resolved on ${machine}; refusing to launch ${JSON.stringify(argv[0] ?? "")} because hc run treats bare template names as templates`,
    );
  }
  return [executable, ...argv.slice(1)];
}

type ResumedTerminal = {
  address: string;
  appliedLabels: Record<string, string>;
  pendingLabels: Record<string, string>;
  labelWarnings: string[];
};

function machineOfAddress(address: string): string {
  const slash = address.indexOf("/");
  return slash === -1 ? "local" : address.slice(0, slash);
}

function sortedRecord(input: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(input).sort((a, b) => a.localeCompare(b))) {
    const value = input[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Checks whether another live terminal on `destMachine` already carries `name=<nameValue>`
 * or has `--name` equal to `nameValue`. Best-effort: returns `undefined` if `hc ls` is
 * unavailable or fails so a listing issue never blocks or rolls back the move.
 */
async function findLiveNameCollision(
  hc: Hc,
  destMachine: string,
  destination: string,
  sourceTerminal: string,
  nameValue: string,
): Promise<string | undefined> {
  if (typeof hc.list !== "function") return undefined;
  const isOtherOnDest = (t: { address: string; state: string }): boolean =>
    t.state === "live" && machineOfAddress(t.address) === destMachine && t.address !== destination && t.address !== sourceTerminal;
  try {
    const byLabel = await hc.list({ labels: { name: nameValue } });
    const labelHit = byLabel.find(isOtherOnDest);
    if (labelHit !== undefined) return labelHit.address;
  } catch {
    // Fall through to full list or direct hc label attempt.
  }
  try {
    const allLive = await hc.list();
    const nameHit = allLive.find(
      (t) => isOtherOnDest(t) && (t.name === nameValue || t.labels?.["name"] === nameValue),
    );
    if (nameHit !== undefined) return nameHit.address;
  } catch {
    // Best-effort only.
  }
  return undefined;
}

/**
 * Applies deferred labels (such as `name`) and any labels retried after `hc run` rejected them.
 * Labels are metadata: every error is caught and reported as a non-fatal warning, never rolling back the move.
 */
async function applyPostStopLabels(
  destination: string,
  destMachine: string,
  sourceTerminal: string,
  toApply: Readonly<Record<string, string>>,
  alreadyApplied: Record<string, string>,
  warnings: string[],
  hc: Hc,
): Promise<LabelCarryReport | undefined> {
  const remaining: Record<string, string> = { ...toApply };
  const nameValue = remaining["name"];
  if (nameValue !== undefined) {
    const conflict = await findLiveNameCollision(hc, destMachine, destination, sourceTerminal, nameValue);
    if (conflict !== undefined) {
      warnings.push(`skipped label name=${nameValue}: live terminal ${conflict} on ${destMachine} already uses that name`);
      delete remaining["name"];
    }
  }

  const keys = Object.keys(remaining).sort((a, b) => a.localeCompare(b));
  if (keys.length > 0) {
    if (typeof hc.label !== "function") {
      warnings.push(`could not apply deferred label(s) (${keys.join(", ")}): hc label unavailable`);
    } else {
      try {
        await hc.label(destination, remaining);
        Object.assign(alreadyApplied, remaining);
      } catch (batchError) {
        if (keys.length === 1) {
          const onlyKey = keys[0] ?? "";
          warnings.push(`failed to set label ${onlyKey} on ${destination}: ${messageOf(batchError)}`);
        } else {
          for (const key of keys) {
            const value = remaining[key];
            if (value === undefined) continue;
            try {
              await hc.label(destination, { [key]: value });
              alreadyApplied[key] = value;
            } catch (singleError) {
              warnings.push(`failed to set label ${key} on ${destination}: ${messageOf(singleError)}`);
            }
          }
        }
      }
    }
  }

  if (Object.keys(alreadyApplied).length === 0 && warnings.length === 0) return undefined;
  return { applied: sortedRecord(alreadyApplied), warnings };
}

/** Resumes the plan's session on a machine, waits until it is idle and confirms it; resolves with the new terminal. */
async function resumeOn(
  plan: SessionPlan,
  target: {
    machine: string;
    cwd: string;
    configDir: string;
    executable?: string;
    sessionFile?: string;
    labels?: Readonly<Record<string, string>>;
    timeoutSeconds: number;
    onStarted: (address: string) => void;
  },
  deps: MoveDeps,
): Promise<ResumedTerminal> {
  const { machine, cwd, configDir, executable, sessionFile, labels, timeoutSeconds, onStarted } = target;
  const { hc } = deps;
  // hc runs on the Mac when no machine is named, with the PATH its terminals start with; `local` is never a name it knows.
  const place = machine === "local" ? {} : { on: machine };
  const deadline = Date.now() + timeoutSeconds * 1000;
  const launchArgv = plan.agent === "pi" ? resolvePiLaunchArgv(plan.resume.argv, executable, machine) : plan.resume.argv;

  const hasImmediateLabels = labels !== undefined && Object.keys(labels).length > 0;
  const appliedLabels: Record<string, string> = {};
  const pendingLabels: Record<string, string> = {};
  const labelWarnings: string[] = [];
  let address: string;
  if (hasImmediateLabels) {
    try {
      address = await hc.run(launchArgv, { ...place, cwd, keep: true, labels });
      Object.assign(appliedLabels, labels);
    } catch (error) {
      if (error instanceof HcError && (error.kind === "invalid_params" || error.kind === "name_taken")) {
        labelWarnings.push(`hc run rejected labels (${error.message}); retried launch without labels`);
        Object.assign(pendingLabels, labels);
        address = await hc.run(launchArgv, { ...place, cwd, keep: true });
      } else {
        throw error;
      }
    }
  } else {
    address = await hc.run(launchArgv, { ...place, cwd, keep: true });
  }
  onStarted(address);
  await waitUntilStopped(hc, address, deadline);
  const remote: RemoteRun = { machine, run: (argv) => hc.exec(argv, place) };
  const confirmed = await plan.adapter.confirmResumed(
    await terminalWithForeground(hc, address, deadline),
    { sessionId: plan.session.id, configDir, ...(sessionFile === undefined ? {} : { sessionFile }) },
    remote,
  );
  if (!confirmed.ok) throw new DidNotComeUp("not_resumed", `${confirmed.refusal.reason}: ${confirmed.refusal.detail}`);
  return { address, appliedLabels, pendingLabels, labelWarnings };
}

/** The hc machine the session moves from, or nothing when it runs on the Mac. */
function remoteSource(plan: SessionPlan): string | undefined {
  return plan.source === undefined || plan.source === "local" ? undefined : plan.source;
}

const IDLE_STATES: ReadonlySet<string> = new Set(["done", "idle"]);

/** The source may have started working while the destination came up; stopping it then would lose that work. */
async function requireSourceIdle(plan: SessionPlan, hc: Hc): Promise<void> {
  const source = plan.terminal;
  const terminal = await hc.terminal(source);
  if (terminal.state !== "live" || terminal.exit_code !== undefined) {
    const exit = terminal.exit_code === undefined ? "" : ` with exit code ${String(terminal.exit_code)}`;
    throw new DidNotComeUp("source_not_idle", `${source} is ${terminal.state}${exit}, not running`);
  }
  const status = terminal.status?.state;
  if (status === undefined || !IDLE_STATES.has(status)) {
    throw new DidNotComeUp("source_not_idle", `${source} reports status ${status ?? "none"}, not done or idle`);
  }
  if (plan.adapter.checkSourceIdle !== undefined) {
    const checked = await plan.adapter.checkSourceIdle(terminal, {
      id: plan.session.id,
      transcriptFile: plan.transcript.file,
    });
    if (!checked.ok) throw new DidNotComeUp(checked.refusal.reason, checked.refusal.detail);
  }
}

async function park(git: Extract<Carried, { status: "carried" }>, deps: MoveDeps): Promise<Parked> {
  try {
    return await parkSource(git, { run: deps.run, hc: deps.hc });
  } catch (error) {
    return { parked: false, reason: messageOf(error) };
  }
}

async function comeUp(
  plan: SessionPlan,
  ends: { dest: { home: string; configDir: string; executable?: string }; destCwd: string; sourceHome: string },
  timeoutSeconds: number,
  written: Written,
  deps: MoveDeps,
): Promise<ResumedTerminal> {
  const { dest, destCwd } = ends;
  const source = remoteSource(plan);
  const isPi = plan.agent === "pi";
  const piDestFile = isPi
    ? rewritePiSessionPath(plan.transcript.file, plan.session.configDir, dest.configDir, plan.cwd, ends.sourceHome, dest.home)
    : undefined;
  written.transcript = await carryTranscript(
    {
      machine: plan.machine,
      ...(source === undefined ? {} : { sourceMachine: source }),
      transcript: plan.transcript,
      sourceConfigDir: plan.session.configDir,
      sourceHome: ends.sourceHome,
      destConfigDir: dest.configDir,
      destHome: dest.home,
      ...(isPi
        ? {
            rewrite: rewritePiTranscript,
            destPathFor: (sourcePath: string) =>
              rewritePiSessionPath(sourcePath, plan.session.configDir, dest.configDir, plan.cwd, ends.sourceHome, dest.home),
          }
        : {}),
    },
    { hc: deps.hc },
  );
  return resumeOn(
    plan,
    {
      machine: plan.machine,
      cwd: destCwd,
      configDir: dest.configDir,
      ...(dest.executable === undefined ? {} : { executable: dest.executable }),
      ...(piDestFile === undefined ? {} : { sessionFile: piDestFile }),
      ...(plan.labels === undefined ? {} : { labels: plan.labels.carry }),
      timeoutSeconds,
      onStarted: (address) => void (written.address = address),
    },
    deps,
  );
}

const FOREGROUND_POLL_MS = 250;

const NOT_UP: Readonly<Record<string, string>> = {
  blocked: "the destination terminal is blocked, waiting on a person",
  error: "the destination terminal reports an error",
  timeout: "the destination terminal was not idle before the deadline",
};

/** hc reports a terminal's foreground process a moment after the terminal reports its status, so the terminal is read until it shows one or the deadline passes. */
async function terminalWithForeground(hc: Hc, address: string, deadline: number): Promise<HcTerminal> {
  for (;;) {
    const terminal = await hc.terminal(address);
    if (terminal.foreground !== undefined || terminal.state !== "live" || Date.now() >= deadline) return terminal;
    await new Promise((resolve) => setTimeout(resolve, FOREGROUND_POLL_MS));
  }
}

async function waitUntilStopped(hc: Hc, address: string, deadline: number): Promise<void> {
  for (;;) {
    const remaining = Math.ceil((deadline - Date.now()) / 1000);
    if (remaining < 1) throw new DidNotComeUp("destination_timeout", NOT_UP["timeout"] ?? "");
    const outcome: HcWaitOutcome = await hc.wait(address, { timeout: remaining });
    if (outcome.kind === "stopped") return;
    if (outcome.kind === "interrupted") continue;
    if (outcome.kind === "exited") throw new DidNotComeUp("destination_exited", exitedDetail(outcome));
    throw new DidNotComeUp(`destination_${outcome.kind}`, NOT_UP[outcome.kind] ?? outcome.kind);
  }
}

function exitedDetail(outcome: { code?: number; signal?: number }): string {
  const how = outcome.code !== undefined ? `exit code ${outcome.code}` : outcome.signal !== undefined ? `signal ${outcome.signal}` : "no exit code";
  return `the destination terminal ended before it was idle (${how})`;
}

/** Takes back what was written, destination terminal first, then the transcript, then git; a failed step does not stop the next. */
async function rollBack(written: Written, cause: unknown, deps: MoveDeps): Promise<MoveOutcome> {
  const left: string[] = [];
  const attempt = async (what: string, step: () => Promise<unknown>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      left.push(`${what} (${messageOf(error)})`);
    }
  };
  if (written.address !== undefined) {
    const address = written.address;
    await attempt(`terminal ${address} still runs`, () => deps.hc.kill(address));
  }
  const transcriptLeftAt = left.length;
  if (written.transcript !== undefined) {
    const transcript = written.transcript;
    await attempt(`transcript files under ${transcript.destConfigDir}: ${transcript.written.join(", ")}`, () =>
      undoTranscriptCarry(transcript, { hc: deps.hc }),
    );
  }
  if (written.git !== undefined) {
    const carriedGit = written.git;
    await attempt(`refs ${carriedGit.refs.join(", ")} and the carried checkout on ${carriedGit.machine}`, () =>
      undoGitCarry(carriedGit, { hc: deps.hc }),
    );
  }

  if (cause instanceof TranscriptPutBackError) left.splice(transcriptLeftAt, 0, ...cause.left);
  const reason = describe(cause instanceof TranscriptPutBackError ? cause.cause : cause);
  if (left.length > 0) return { status: "rollback_failed", cause: `${reason.reason}: ${reason.detail}`, left };
  if (cause instanceof TranscriptCarryError) return { status: "refused", refusal: reason };
  return { status: "rolled_back", ...reason };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describe(cause: unknown): Reason {
  if (cause instanceof TranscriptCarryError) return { reason: cause.reason, detail: cause.message };
  if (cause instanceof DidNotComeUp) return { reason: cause.reason, detail: cause.message };
  if (cause instanceof HcError || (cause instanceof MachineError && cause.code === "exec_failed")) return { reason: "hc_failed", detail: cause.message };
  return { reason: "unexpected_error", detail: messageOf(cause) };
}
