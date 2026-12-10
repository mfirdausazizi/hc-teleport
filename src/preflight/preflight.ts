import { HcError, type Hc, type HcExecResult } from "../platform/hc.ts";
import { ProcessError, type Runner } from "../platform/process.ts";
import type { AgentAdapter, DestinationRefusalReason, RemoteRun } from "../session/agent-adapter.ts";
import type { SessionPlan } from "../session/index.ts";
import { rewritePathPrefix } from "../session/pi-transcript.ts";

export type PreflightRefusalReason =
  | DestinationRefusalReason
  | "dest_repo_missing"
  | "source_cwd_missing"
  | "dest_cwd_missing"
  | "not_a_repo"
  | "git_state_mismatch"
  | "session_only_in_git_repo";

type Refusal = { reason: PreflightRefusalReason; detail: string };

export type PreflightDestination = {
  home: string;
  configDir: string;
  version: string;
  executable?: string;
  cwd?: string;
  repoRoot?: string;
};

export type PreflightResult =
  | {
      ok: true;
      destination: PreflightDestination;
    }
  | { ok: false; refusal: Refusal };

function refused(reason: Refusal["reason"], detail: string): PreflightResult {
  return { ok: false, refusal: { reason, detail } };
}

function homeOf(printed: HcExecResult, machine: string): string {
  const home = printed.stdout.trim();
  if (printed.code === 0 && home.startsWith("/")) return home;
  throw new HcError(
    `printenv HOME on ${machine} gave no absolute home directory: exit code ${printed.code}, output ${JSON.stringify(home)}`,
  );
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** The program a command runs: past a leading `env` and its NAME=value words, which become the environment. */
function programOf(argv: readonly string[]): { executable: string | undefined; env: Record<string, string> } {
  const env: Record<string, string> = {};
  if (argv[0] !== "env") return { executable: argv[0], env };
  let index = 1;
  for (; index < argv.length; index += 1) {
    const assignment = ASSIGNMENT.exec(argv[index] ?? "");
    if (assignment === null) break;
    env[assignment[1] ?? ""] = assignment[2] ?? "";
  }
  return { executable: argv[index], env };
}

/** The top level holding the plan's cwd on the source: through hc for a source on an hc machine, else on this machine. */
async function topLevelOnSource(plan: SessionPlan, deps: { hc: Pick<Hc, "exec">; run: Runner }): Promise<string> {
  const args = ["-C", plan.cwd, "rev-parse", "--show-toplevel"];
  if (plan.source === undefined || plan.source === "local") return (await deps.run("git", args)).trim();
  const top = await deps.hc.exec(["git", ...args], { on: plan.source });
  if (top.code !== 0) {
    throw new ProcessError(`git ${args.join(" ")} on ${plan.source}`, `exit code ${top.code}: ${top.stderr.trim()}`);
  }
  return top.stdout.trim();
}

type CwdInspection =
  | { kind: "git"; root: string }
  | { kind: "non_git"; detail: string }
  | { kind: "missing" }
  | { kind: "git_error"; detail: string };

const GIT_REPO_ERROR = /dubious ownership|permission denied/i;
const GIT_SPAWN_MISSING = /spawn git ENOENT|cannot start git/i;

async function inspectCwdViaExec(
  cwd: string,
  exec: (argv: readonly string[]) => Promise<HcExecResult>,
): Promise<CwdInspection> {
  const top = await exec(["git", "-C", cwd, "rev-parse", "--show-toplevel"]);
  const root = top.stdout.trim();
  if (top.code === 0 && root.startsWith("/")) return { kind: "git", root };
  const detail = top.stderr.trim() || `exit code ${String(top.code)}`;
  if (top.code === 127) return { kind: "git_error", detail };
  const exists = await exec(["test", "-d", cwd]);
  if (exists.code !== 0) return { kind: "missing" };
  if (GIT_REPO_ERROR.test(detail)) return { kind: "git_error", detail };
  return { kind: "non_git", detail };
}

async function inspectCwdOnSource(
  plan: SessionPlan,
  deps: { hc: Pick<Hc, "exec">; run: Runner },
): Promise<CwdInspection> {
  if (plan.source === undefined || plan.source === "local") {
    try {
      const root = (await deps.run("git", ["-C", plan.cwd, "rev-parse", "--show-toplevel"])).trim();
      if (root.startsWith("/")) return { kind: "git", root };
      return { kind: "git_error", detail: `git rev-parse printed non-absolute path ${JSON.stringify(root)}` };
    } catch (error) {
      if (!(error instanceof ProcessError)) throw error;
      if (GIT_SPAWN_MISSING.test(error.message)) return { kind: "git_error", detail: error.message };
      try {
        await deps.run("test", ["-d", plan.cwd]);
      } catch (dirError) {
        if (dirError instanceof ProcessError) return { kind: "missing" };
        throw dirError;
      }
      if (GIT_REPO_ERROR.test(error.message)) return { kind: "git_error", detail: error.message };
      return { kind: "non_git", detail: error.message };
    }
  }
  const source = plan.source;
  return inspectCwdViaExec(plan.cwd, async (argv) => {
    try {
      return await deps.hc.exec(argv, { on: source });
    } catch (error) {
      if (error instanceof HcError && error.kind === "spawn_failed") {
        return { code: 127, stdout: "", stderr: error.message };
      }
      throw error;
    }
  });
}

/**
 * Checks, without writing, that the machine can resume the planned session:
 * the repository is there (the same top level, at the same path, as the one
 * holding the session's cwd on the source), or for Pi with `sessionOnly` that
 * both sides hold an existing non-git folder, then whatever the agent's adapter
 * needs. `machine` is the destination; `local` is the Mac. Stops at the first
 * refusal. Throws `HcError` when `hc` itself fails, and `ProcessError` when
 * git fails reading the source's top level (Claude path, or a broken git binary/repo on source).
 */
export async function preflight(
  request: { plan: SessionPlan; machine: string; sessionOnly?: boolean },
  deps: { hc: Pick<Hc, "exec">; run: Runner; adapter: AgentAdapter },
): Promise<PreflightResult> {
  const { plan, machine } = request;
  const sessionOnly = request.sessionOnly === true;
  // hc runs a program on the Mac when no machine is named, with the PATH `hc run` starts the session with; the Mac is never a machine name to it.
  const place = machine === "local" ? {} : { on: machine };
  const run = async (argv: readonly string[]): Promise<HcExecResult> => {
    try {
      return await deps.hc.exec(argv, place);
    } catch (error) {
      // hc reports a program that cannot start as its own failure, not as an exit code.
      if (error instanceof HcError && error.kind === "spawn_failed") {
        return { code: 127, stdout: "", stderr: error.message };
      }
      throw error;
    }
  };

  if (plan.agent === "pi") {
    const sourceName = plan.source ?? "local";
    const home = homeOf(await run(["printenv", "HOME"]), machine);
    const sourceHome = plan.sourceHome;
    const destCwd = sourceHome === undefined ? plan.cwd : rewritePathPrefix(plan.cwd, sourceHome, home);

    const sourceCwd = await inspectCwdOnSource(plan, deps);
    if (sourceCwd.kind === "missing") {
      return refused("source_cwd_missing", `${plan.cwd} does not exist on ${sourceName}`);
    }
    if (sourceCwd.kind === "git_error") {
      throw new ProcessError(`git -C ${plan.cwd} rev-parse --show-toplevel on ${sourceName}`, sourceCwd.detail);
    }

    const destCwdState = await inspectCwdViaExec(destCwd, run);
    if (destCwdState.kind === "missing") {
      return refused("dest_cwd_missing", `${destCwd} does not exist on ${machine}`);
    }
    if (destCwdState.kind === "git_error") {
      return refused("dest_repo_missing", `${destCwd} is not a git work tree on ${machine}: ${destCwdState.detail}`);
    }

    let repoRoot: string | undefined;
    if (sourceCwd.kind === "git" && destCwdState.kind === "non_git") {
      return refused(
        "git_state_mismatch",
        `${plan.cwd} on ${sourceName} is a git work tree (${sourceCwd.root}), while ${destCwd} on ${machine} is not a git work tree; align both sides before moving (--session-only requires neither side to be a git work tree)`,
      );
    }
    if (sourceCwd.kind === "non_git" && destCwdState.kind === "git") {
      return refused(
        "git_state_mismatch",
        `${destCwd} on ${machine} is a git work tree (${destCwdState.root}), while ${plan.cwd} on ${sourceName} is not a git work tree; align both sides before moving (--session-only requires neither side to be a git work tree)`,
      );
    }
    if (sourceCwd.kind === "non_git" && destCwdState.kind === "non_git") {
      if (!sessionOnly) {
        return refused(
          "not_a_repo",
          `${plan.cwd} on ${sourceName} and ${destCwd} on ${machine} are not git work trees; pass --session-only to move just the Pi session; the working files will NOT be carried`,
        );
      }
    } else if (sourceCwd.kind === "git" && destCwdState.kind === "git") {
      if (sessionOnly) {
        return refused(
          "session_only_in_git_repo",
          `both ${plan.cwd} on ${sourceName} (${sourceCwd.root}) and ${destCwd} on ${machine} (${destCwdState.root}) are git work trees; run without --session-only so git state is carried`,
        );
      }
      const expectedTop = sourceHome === undefined ? sourceCwd.root : rewritePathPrefix(sourceCwd.root, sourceHome, home);
      if (destCwdState.root !== expectedTop) {
        return refused(
          "dest_repo_missing",
          `${destCwd} on ${machine} is inside the work tree ${destCwdState.root}, not ${expectedTop}, the expected repository root`,
        );
      }
      if (expectedTop !== sourceCwd.root) repoRoot = expectedTop;
    }

    const agentResult = await checkAgent({ plan, home }, { machine, run }, deps.adapter);
    if (!agentResult.ok) return agentResult;
    return {
      ok: true,
      destination: {
        ...agentResult.destination,
        ...(destCwd === plan.cwd ? {} : { cwd: destCwd }),
        ...(repoRoot === undefined ? {} : { repoRoot }),
      },
    };
  }

  const sourceTop = await topLevelOnSource(plan, deps);

  // -C rather than --cwd: a path that does not exist is then a git failure, not an hc one.
  const top = await run(["git", "-C", plan.cwd, "rev-parse", "--show-toplevel"]);
  if (top.code !== 0) {
    const why = top.stderr.trim();
    return refused("dest_repo_missing", `${plan.cwd} is not a git work tree on ${machine}${why === "" ? "" : `: ${why}`}`);
  }
  const toplevel = top.stdout.trim();
  if (toplevel !== sourceTop) {
    return refused("dest_repo_missing", `${plan.cwd} on ${machine} is inside the work tree ${toplevel}, not ${sourceTop}, the one it is in here`);
  }

  const home = homeOf(await run(["printenv", "HOME"]), machine);
  return checkAgent({ plan, home }, { machine, run }, deps.adapter);
}

async function checkAgent(
  request: { plan: SessionPlan; home: string },
  remote: RemoteRun,
  adapter: AgentAdapter,
): Promise<PreflightResult> {
  const { plan, home } = request;
  const command = programOf(plan.resume.argv);
  if (command.executable === undefined) {
    return refused("dest_executable_missing", `the resume command names no program to run on ${remote.machine}`);
  }
  const checked = await adapter.checkDestination(
    {
      executable: command.executable,
      env: command.env,
      home,
      ...(plan.session.version === undefined ? {} : { sourceVersion: plan.session.version }),
    },
    remote,
  );
  if (!checked.ok) return checked;
  return {
    ok: true,
    destination: {
      home,
      configDir: checked.configDir,
      version: checked.version,
      ...(checked.executable === undefined ? {} : { executable: checked.executable }),
    },
  };
}
