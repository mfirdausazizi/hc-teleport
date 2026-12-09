import { basename, posix } from "node:path";
import type { Hc, HcMachine as HcListedMachine, HcTerminal } from "../platform/hc.ts";
import { HcMachine, LocalMachine, type Machine } from "../platform/machine.ts";
import type { AdapterRefusalReason, AgentAdapter, AgentSession, ResumeArgvResult } from "./agent-adapter.ts";
import { ClaudeAdapter } from "./claude-adapter.ts";
import { hasAnyCarriedLabels, selectCarriedLabels, type LabelPlan } from "./labels.ts";
import { PiAdapter, resolvePiExecutable } from "./pi-adapter.ts";
import { unwrapPiArgv } from "./pi-resume-argv.ts";
import { rewritePathPrefix, rewritePiSessionPath } from "./pi-transcript.ts";

export type { DroppedLabel, DroppedLabelReason, LabelPlan } from "./labels.ts";
export { selectCarriedLabels } from "./labels.ts";

export type PlannedDestination = {
  home: string;
  cwd: string;
  configDir: string;
  transcriptFile: string;
  executable?: string;
};

export type SessionPlan = {
  terminal: string;
  /** The machine the session runs on, `local` for the Mac; a plan that leaves it out is a Mac source. */
  source?: string;
  /** The machine the session would move to; `local` is the Mac. */
  machine: string;
  cwd: string;
  session: { id: string; configDir: string; version?: string };
  transcript: { file: string; dir?: string };
  resume: { argv: readonly string[] };
  /** True when both machines see the transcript file as one file-system object, so a move needs no carry. */
  relocate: boolean;
  /** The adapter that recognized the terminal, for the checks that follow the plan. */
  adapter: AgentAdapter;
  /** Present for Pi plans; omitted on Claude plans to keep Claude's output shape unchanged. */
  agent?: "claude" | "pi";
  /** Source machine's home directory, recorded for Pi path rewriting. */
  sourceHome?: string;
  /** Predicted destination paths for Pi when destination home can be read during planning. */
  destination?: PlannedDestination;
  /** Filtered source terminal labels to carry, defer (name), or drop. */
  labels?: LabelPlan;
};

export type SessionRefusal = {
  reason:
    | AdapterRefusalReason
    | "terminal_not_running"
    | "not_idle"
    | "unknown_machine"
    | "machine_unreachable"
    | "same_machine"
    | "mac_not_an_end"
    | "local_name_taken";
  detail: string;
};

type PlanResult = { ok: true; plan: SessionPlan } | { ok: false; refusal: SessionRefusal };

const IDLE_STATES: ReadonlySet<string> = new Set(["done", "idle"]);

/** The name that stands for the Mac, which `hc machine ls` never lists. */
const MAC = "local";

/** This host with the home the caller gives, so the plan reads the same home the rest of the move uses. */
class MacMachine extends LocalMachine {
  readonly #home: string;

  constructor(home: string) {
    super();
    this.#home = home;
  }

  override home(): Promise<string> {
    return Promise.resolve(this.#home);
  }
}

/** The machine a terminal address names: `tN` is the Mac, `<machine>/tN` an hc machine; anything else is malformed. */
function sourceOf(address: string): string | undefined {
  const parts = address.split("/");
  if (parts.length > 2 || parts.some((part) => part === "")) return undefined;
  if (parts.length === 1) return MAC;
  return parts[0] === MAC ? undefined : parts[0];
}

/** The machine to read the session on: this host for the Mac, else the hc machine of that name. */
function machineNamed(name: string, deps: { hc: Hc; home: string; machines?: (name: string) => Machine }): Machine {
  if (name === MAC) return new MacMachine(deps.home);
  return deps.machines === undefined ? new HcMachine(name, deps.hc) : deps.machines(name);
}

function endRefusal(name: string, listed: readonly HcListedMachine[]): PlanResult | undefined {
  if (name === MAC) return undefined;
  const machine = listed.find((candidate) => candidate.name === name);
  if (machine === undefined) return refused("unknown_machine", `${name} is not an hc machine`);
  if (machine.state !== "connected") return refused("machine_unreachable", `${name} is ${machine.state}`);
  return undefined;
}

function endsRefusal(source: string, destination: string, listed: readonly HcListedMachine[]): PlanResult | undefined {
  if (listed.some((machine) => machine.name === MAC)) {
    return refused("local_name_taken", `hc lists a machine named ${MAC}, which hc-teleport reserves for the Mac`);
  }
  if (source === destination) return refused("same_machine", `${source} is both the source and the destination`);
  return endRefusal(source, listed) ?? endRefusal(destination, listed);
}

const DEVICE_AND_INODE = /^\d+:\d+\n$/;
const UNSUPPORTED_STAT = /illegal option|invalid option|unrecognized option/i;

/** What a machine reports for a file as `<device>:<inode>`, or nothing when it cannot say. */
async function identityOn(machine: Machine, file: string): Promise<string | undefined> {
  try {
    let printed = await machine.exec(["stat", "-c", "%d:%i", "--", file]);
    if (printed.code !== 0 && UNSUPPORTED_STAT.test(printed.stderr)) {
      printed = await machine.exec(["stat", "-f", "%d:%i", "--", file]);
    }
    return printed.code === 0 && DEVICE_AND_INODE.test(printed.stdout) ? printed.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** True when both machines print the same device and inode for the file: one disk, so the file needs no copy. */
async function sharesDisk(source: Machine, destination: Machine, file: string): Promise<boolean> {
  const [from, to] = await Promise.all([identityOn(source, file), identityOn(destination, file)]);
  return from !== undefined && from === to;
}

/** A move with the Mac at neither end is only allowed when the two machines share the session's disk. */
function diskRefusal(source: string, destination: string, relocate: boolean): PlanResult | undefined {
  if (relocate || source === MAC || destination === MAC) return undefined;
  return refused("mac_not_an_end", `${source} to ${destination} has the Mac at neither end and the two do not share the session's disk`);
}

function refused(reason: SessionRefusal["reason"], detail: string): PlanResult {
  return { ok: false, refusal: { reason, detail } };
}

function terminalRefusal(name: string, terminal: HcTerminal, requireIdle: boolean): PlanResult | undefined {
  if (terminal.state !== "live" || terminal.exit_code !== undefined) {
    return refused("terminal_not_running", `${name} is ${terminal.state}`);
  }
  if (!requireIdle) return undefined;
  const status = terminal.status?.state;
  if (status === undefined || !IDLE_STATES.has(status)) {
    return refused("not_idle", `${name} reports status ${status ?? "none"}, not done or idle`);
  }
  return undefined;
}

function piResumeSource(terminal: HcTerminal): readonly string[] {
  if (terminal.resume !== undefined && basename(terminal.resume.argv[0] ?? "") === "pi") {
    return terminal.resume.argv;
  }
  const unwrapped = unwrapPiArgv(terminal.argv);
  if (basename(unwrapped[0] ?? "") === "pi") return unwrapped;
  const fg = terminal.foreground?.argv.filter((token) => token !== "");
  if (fg !== undefined && basename(fg[0] ?? "") === "pi") return fg;
  if (terminal.status?.app === "pi") return ["pi"];
  return terminal.argv;
}

/**
 * The resume command: from the agent's own launch record when the session has one, run through `env`
 * so the config directory survives a wrapper that only exported it; else from the terminal's argv.
 */
function resumeOf(adapter: AgentAdapter, terminal: HcTerminal, session: AgentSession): ResumeArgvResult {
  if (adapter.agent === "pi") return adapter.buildResumeArgv(piResumeSource(terminal), session.id);
  if (session.launch === undefined) return adapter.buildResumeArgv(terminal.argv, session.id);
  const resume = adapter.buildResumeArgv([session.launch.bin, ...session.launch.flags], session.id);
  if (!resume.ok) return resume;
  return { ok: true, argv: ["env", `CLAUDE_CONFIG_DIR=${session.configDir}`, ...resume.argv] };
}

async function piDestinationPreview(
  sourceMachine: Machine,
  destMachine: Machine,
  cwd: string,
  configDir: string,
  transcriptFile: string,
): Promise<{ sourceHome: string; destination?: PlannedDestination }> {
  const sourceHome = await sourceMachine.home();
  let destHome: string | undefined;
  try {
    destHome = await destMachine.home();
  } catch {
    return { sourceHome };
  }
  let executable: string | undefined;
  try {
    const resolved = await resolvePiExecutable("pi", {
      machine: destMachine.name,
      run: (argv) => destMachine.exec(argv),
    });
    if (resolved.ok) executable = resolved.path;
  } catch {
    // Best-effort preview only; preflight enforces absolute binary resolution before a move.
  }
  const destConfigDir = posix.join(destHome, ".pi", "agent");
  const destCwd = rewritePathPrefix(cwd, sourceHome, destHome);
  const destTranscriptFile = rewritePiSessionPath(transcriptFile, configDir, destConfigDir, cwd, sourceHome, destHome);
  return {
    sourceHome,
    destination: {
      home: destHome,
      cwd: destCwd,
      configDir: destConfigDir,
      transcriptFile: destTranscriptFile,
      ...(executable === undefined ? {} : { executable }),
    },
  };
}

/**
 * Reads the terminal and the machines through `hc`, then works out what a move
 * would resume. The terminal address names the source (`tN` the Mac, `<machine>/tN`
 * an hc machine) and the session is read on it; `request.machine` is the
 * destination, where `local` names the Mac. A move needs the Mac at one end unless both machines see the transcript as one file (`relocate`).
 * `deps.home` is the Mac's home; `deps.machines` opens an hc machine by name and
 * defaults to `hc` itself. `deps.requireIdle` (default true) set to false skips only the refusal of a source that is
 * working, for a session that plans its own move while it runs the command. It only reads: nothing is written, started or stopped.
 * Throws `HcError` when `hc` itself fails.
 */
export async function planSession(
  request: { terminal: string; machine: string },
  deps: { hc: Hc; home: string; machines?: (name: string) => Machine; requireIdle?: boolean },
): Promise<PlanResult> {
  const source = sourceOf(request.terminal);
  if (source === undefined) {
    return refused("terminal_not_running", `${JSON.stringify(request.terminal)} is not a terminal address: use tN or <machine>/tN`);
  }
  const terminal = await deps.hc.terminal(request.terminal);
  const unfit = terminalRefusal(request.terminal, terminal, deps.requireIdle ?? true);
  if (unfit !== undefined) return unfit;

  const badEnds = endsRefusal(source, request.machine, await deps.hc.machines());
  if (badEnds !== undefined) return badEnds;

  const sourceMachine = machineNamed(source, deps);
  const destMachine = machineNamed(request.machine, deps);
  const adapters: readonly AgentAdapter[] = [new ClaudeAdapter(sourceMachine), new PiAdapter(sourceMachine)];
  const adapter = adapters.find((candidate) => candidate.recognizes(terminal));
  if (adapter === undefined) {
    return refused("not_claude", `the foreground process of ${terminal.address} is not claude or pi`);
  }
  const found = await adapter.findSession(terminal, { requireIdle: deps.requireIdle ?? true });
  if (!found.ok) return found;
  const resume = resumeOf(adapter, terminal, found.session);
  if (!resume.ok) return resume;

  const { id, configDir, version, transcript } = found.session;
  const relocate = await sharesDisk(sourceMachine, destMachine, transcript.file);
  const apart = diskRefusal(source, request.machine, relocate);
  if (apart !== undefined) return apart;

  const isPi = adapter.agent === "pi";
  const piMeta = isPi
    ? await piDestinationPreview(sourceMachine, destMachine, terminal.cwd, configDir, transcript.file)
    : undefined;
  const computedLabels = selectCarriedLabels(terminal.labels, {
    sourceMachine: source,
    sourceTerminal: request.terminal,
    sameMachine: source === request.machine,
    alwaysIncludeProvenance: isPi,
  });
  const includeLabels = isPi || hasAnyCarriedLabels(computedLabels);

  return {
    ok: true,
    plan: {
      terminal: request.terminal,
      source,
      machine: request.machine,
      cwd: terminal.cwd,
      session: { id, configDir, ...(version === undefined ? {} : { version }) },
      transcript,
      resume: { argv: resume.argv },
      relocate,
      adapter,
      ...(isPi ? { agent: "pi" as const } : {}),
      ...(piMeta === undefined ? {} : { sourceHome: piMeta.sourceHome }),
      ...(piMeta?.destination === undefined ? {} : { destination: piMeta.destination }),
      ...(includeLabels ? { labels: computedLabels } : {}),
    },
  };
}
