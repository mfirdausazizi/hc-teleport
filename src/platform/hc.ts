import { z } from "zod";
import { ProcessError, runProcess, type RunOptions, type Runner } from "./process.ts";

const processSchema = z.object({
  argv: z.array(z.string()).min(1),
  cwd: z.string(),
  pid: z.number().int(),
});

const terminalSchema = z.object({
  address: z.string(),
  argv: z.array(z.string()).min(1),
  cwd: z.string(),
  state: z.string(),
  exit_code: z
    .number()
    .nullish()
    .transform((code) => code ?? undefined),
  status: z
    .object({ state: z.string(), app: z.string().optional() })
    .nullish()
    .transform((status) => status ?? undefined),
  foreground: processSchema.optional(),
  labels: z.record(z.string(), z.string()).optional(),
  name: z
    .string()
    .nullable()
    .transform((name) => name ?? undefined)
    .optional(),
  resume: z
    .union([
      z.array(z.string()).min(1),
      z.object({ argv: z.array(z.string()).min(1), cwd: z.string().optional() }),
    ])
    .nullable()
    .transform((value) => {
      if (value === null) return undefined;
      return Array.isArray(value) ? { argv: value } : value;
    })
    .optional(),
});

const machineSchema = z
  .object({
    name: z.string(),
    state: z.string(),
    target: z.string().optional(),
    via: z.boolean().optional(),
  })
  .transform(({ via, ...machine }) => ({
    ...machine,
    // A machine reached through another hc reports a command in `target`, never a host.
    ...(via === false && machine.target !== undefined ? { sshTarget: machine.target } : {}),
  }));

const machinesSchema = z.object({ machines: z.array(machineSchema) });

const listedTerminalSchema = z.object({
  address: z.string(),
  state: z.string(),
  name: z
    .string()
    .nullable()
    .transform((name) => name ?? undefined)
    .optional(),
  labels: z.record(z.string(), z.string()).optional(),
});

const listSchema = z.object({ terminals: z.array(listedTerminalSchema) });
const labelResultSchema = z.object({
  address: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
});

const serverStatusSchema = z.object({ core: z.object({ name: z.string().min(1) }) });

const execSchema = z.object({
  code: z.number().int().nullable(),
  signal: z.number().int().nullish(),
  stdout: z.base64(),
  stderr: z.base64(),
  timed_out: z.boolean(),
  truncated: z.boolean(),
});

const fileReadSchema = z.object({
  text: z.string(),
  last: z.number().int(),
  lines: z.number().int(),
});
const fileWriteSchema = z.object({ bytes: z.number().int() });

const runSchema = z.object({ address: z.string().min(1) });

const waitSchema = z.object({
  ended: z.boolean(),
  reason: z.string(),
  status: z.string().nullish().transform((status) => status ?? undefined),
  exit_code: z.number().int().nullish().transform((code) => code ?? undefined),
  signal: z.number().int().nullish().transform((signal) => signal ?? undefined),
});

const DEFAULT_EXEC_TIMEOUT_S = 60;
const MAX_EXEC_TIMEOUT_S = 600;
const MAX_WAIT_TIMEOUT_S = 600;
/** Room for hc to end the program and report, so the runner never cuts hc off first. */
const RUNNER_MARGIN_MS = 5_000;

/** Where a remote call runs; without `on` it runs on the machine hc runs on. */
export type HcPlace = { on?: string; cwd?: string };

export type HcExecOptions = HcPlace & {
  /** Seconds hc lets the program run: a whole number from 1 to 600. */
  timeout?: number;
  /** Values appear in error messages and in `ps`, so a secret never goes here. */
  env?: Readonly<Record<string, string>>;
  stdin?: string;
};

/** A program's outcome; a non-zero `code` is a result, not a failure. */
export type HcExecResult = { code: number; stdout: string; stderr: string };

export type HcRunOptions = HcPlace & {
  /** Have hc put a shell in place of a lost program, never re-running the command. */
  keep?: boolean;
  /** Unique among live terminals: 1 to 32 of a-z, 0-9, `-` and `_`. */
  name?: string;
  /** Free-form `key=value` labels passed via repeatable `--label=K=V` argv elements. */
  labels?: Readonly<Record<string, string>>;
};

export type HcListOptions = {
  /** Filter to terminals carrying all of these `key=value` labels. */
  labels?: Readonly<Record<string, string>>;
};

export type HcWaitOptions = {
  /** Seconds hc waits before it checks in: a whole number from 1 to 600. */
  timeout: number;
};

/** Why a wait ended; the terminal keeps running on `timeout`, `stopped`, `blocked` and `error`. */
export type HcWaitOutcome =
  | { kind: "stopped"; status: "idle" | "done" }
  | { kind: "blocked" }
  | { kind: "error" }
  | { kind: "exited"; code?: number; signal?: number }
  | { kind: "timeout" }
  /** hc ended the wait without the terminal having stopped: a message reached the waiting terminal, or the program cleared its status. */
  | { kind: "interrupted"; reason: "message" | "status_cleared" };

export type HcTerminal = z.infer<typeof terminalSchema>;
export type HcListedTerminal = z.infer<typeof listedTerminalSchema>;
export type HcMachine = z.infer<typeof machinesSchema>["machines"][number];

const hcFailureSchema = z.object({ error: z.object({ kind: z.string() }) });

/** The kind in the `{"error": …}` JSON hc prints on stderr, which ends the message of a failed call. */
function readHcKind(message: string): string | undefined {
  const start = message.lastIndexOf('{"error"');
  if (start < 0) return undefined;
  try {
    const parsed = hcFailureSchema.safeParse(JSON.parse(message.slice(start)));
    return parsed.success ? parsed.data.error.kind : undefined;
  } catch {
    return undefined;
  }
}

export class HcError extends Error {
  /** The error kind hc printed, such as `spawn_failed`; absent when hc printed none or the wrapper raised the error. */
  readonly kind: string | undefined;

  constructor(detail: string) {
    super(detail);
    this.name = "HcError";
    this.kind = readHcKind(detail);
  }
}

/** Typed access to the `hc` CLI; every reply is parsed before it leaves. */
export class Hc {
  readonly #run: Runner;

  constructor(run: Runner = runProcess) {
    this.#run = run;
  }

  terminal(address: string): Promise<HcTerminal> {
    return this.#query(["get", "--json", "--", address], terminalSchema);
  }

  async machines(): Promise<readonly HcMachine[]> {
    const reply = await this.#query(["machine", "ls", "--json"], machinesSchema);
    return reply.machines;
  }

  /** The name the core calls itself, which `local` stands for in a config. */
  async serverStatus(): Promise<string> {
    const reply = await this.#query(["server", "status", "--json"], serverStatusSchema);
    return reply.core.name;
  }

  /** Runs a program through `hc exec`, with no shell; output comes back as text. */
  async exec(argv: readonly string[], options: HcExecOptions = {}): Promise<HcExecResult> {
    const timeout = options.timeout ?? DEFAULT_EXEC_TIMEOUT_S;
    assertExecTimeout(timeout);
    const args = execArgs(argv, options);
    const label = `hc exec ${argv.join(" ")}${options.on === undefined ? "" : ` on ${options.on}`}`;
    const reply = await this.#query(args, execSchema, label, {
      timeoutMs: timeout * 1000 + RUNNER_MARGIN_MS,
      ...(options.stdin === undefined ? {} : { input: options.stdin }),
    });
    return execResult(reply, label, timeout);
  }

  /** The content of a text file, exactly as stored. */
  async readFile(path: string, options: HcPlace = {}): Promise<string> {
    const args = ["file", "read", "--json", ...placeArgs(options), "--", path];
    const label = fileLabel("read", path, options);
    const reply = await this.#query(args, fileReadSchema, label);
    // hc stops at its size cap without saying so; only the line counts show it.
    if (reply.last < reply.lines) {
      throw new HcError(`${label}: the text was truncated at line ${reply.last} of ${reply.lines}`);
    }
    return reply.text;
  }

  /** Replaces a text file with `text`, making missing folders; fails unless hc reports every byte written. */
  async writeFile(path: string, text: string, options: HcPlace = {}): Promise<void> {
    const args = ["file", "write", "--json", ...placeArgs(options), "--", path];
    const label = fileLabel("write", path, options);
    const reply = await this.#query(args, fileWriteSchema, label, { input: text });
    const sent = Buffer.byteLength(text, "utf8");
    if (reply.bytes !== sent) throw new HcError(`${label}: hc wrote ${reply.bytes} bytes of ${sent}`);
  }

  /**
   * Starts a program in a new terminal without waiting for it and resolves the terminal's address.
   * The terminal has no parent, so it outlives the terminal this process runs in.
   */
  async run(argv: readonly string[], options: HcRunOptions = {}): Promise<string> {
    const keep = options.keep === true ? ["--keep"] : [];
    const name = options.name === undefined ? [] : [`--name=${options.name}`];
    const labels = formatLabelFlags(options.labels);
    const args = ["run", "--json", "--bg", "--no-parent", ...placeArgs(options), ...keep, ...name, ...labels, "--", ...argv];
    const label = `hc run ${argv.join(" ")}${options.on === undefined ? "" : ` on ${options.on}`}`;
    const reply = await this.#query(args, runSchema, label);
    return reply.address;
  }

  /** Lists live terminals across the local core and connected machines, optionally filtered by labels. */
  async list(options: HcListOptions = {}): Promise<readonly HcListedTerminal[]> {
    const labels = formatLabelFlags(options.labels);
    const reply = await this.#query(["ls", "--json", ...labels], listSchema, "hc ls");
    return reply.terminals;
  }

  /** Sets `key=value` labels on an existing terminal (`execFile`, no shell). */
  async label(address: string, labels: Readonly<Record<string, string>>): Promise<void> {
    const pairs = formatLabelPairs(labels);
    if (pairs.length === 0) return;
    await this.#query(["label", "--json", "--", address, ...pairs], labelResultSchema, `hc label ${address}`);
  }

  /** Waits until the terminal stops working, or until the timeout passes with it still working. */
  async wait(address: string, options: HcWaitOptions): Promise<HcWaitOutcome> {
    assertWaitTimeout(options.timeout);
    const args = ["wait", "--json", "--timeout", String(options.timeout), "--", address];
    const reply = await this.#query(args, waitSchema, `hc wait ${address}`, {
      timeoutMs: options.timeout * 1000 + RUNNER_MARGIN_MS,
    });
    return waitOutcome(reply, `hc wait ${address}`);
  }

  /** Pastes `text` into the terminal and presses Enter; hc's reply is not read, so only a failed call is reported. */
  async send(address: string, text: string): Promise<void> {
    try {
      await this.#run("hc", ["send", "--", address, text]);
    } catch (error) {
      if (error instanceof ProcessError) throw new HcError(`hc send ${address}: ${error.message}`);
      throw error;
    }
  }

  /** Ends the terminal's program and resolves the terminal as hc reports it afterwards. */
  kill(address: string): Promise<HcTerminal> {
    return this.#query(["kill", "--json", "--", address], terminalSchema, `hc kill ${address}`);
  }

  async #query<T extends z.ZodType>(
    args: readonly string[],
    schema: T,
    label?: string,
    options?: RunOptions,
  ): Promise<z.infer<T>> {
    let output: string;
    try {
      output = await this.#run("hc", args, options);
    } catch (error) {
      if (error instanceof ProcessError) throw new HcError(label === undefined ? error.message : `${label}: ${error.message}`);
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(output);
    } catch {
      throw new HcError(`hc ${args.join(" ")} printed output that is not JSON`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new HcError(`hc ${args.join(" ")} printed an unexpected shape: ${parsed.error.message}`);
    }
    return parsed.data;
  }
}

function assertExecTimeout(timeout: number): void {
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_EXEC_TIMEOUT_S) {
    throw new HcError(`hc exec timeout must be a whole number of seconds from 1 to ${MAX_EXEC_TIMEOUT_S}, got ${timeout}`);
  }
}

function assertWaitTimeout(timeout: number): void {
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_WAIT_TIMEOUT_S) {
    throw new HcError(`hc wait timeout must be a whole number of seconds from 1 to ${MAX_WAIT_TIMEOUT_S}, got ${timeout}`);
  }
}

const STATUS_OUTCOMES: ReadonlyMap<string, HcWaitOutcome> = new Map([
  ["idle", { kind: "stopped", status: "idle" }],
  ["done", { kind: "stopped", status: "done" }],
  ["blocked", { kind: "blocked" }],
  ["error", { kind: "error" }],
]);

function waitOutcome(reply: z.infer<typeof waitSchema>, label: string): HcWaitOutcome {
  const outcome = placeWait(reply);
  if (outcome === undefined) {
    throw new HcError(`${label}: hc ended the wait with reason ${reply.reason} and status ${reply.status ?? "none"}, which this wrapper cannot place`);
  }
  return outcome;
}

function placeWait(reply: z.infer<typeof waitSchema>): HcWaitOutcome | undefined {
  if (!reply.ended) {
    if (reply.reason === "timeout") return { kind: "timeout" };
    return reply.reason === "message" ? { kind: "interrupted", reason: "message" } : undefined;
  }
  if (reply.reason === "exit") {
    return {
      kind: "exited",
      ...(reply.exit_code === undefined ? {} : { code: reply.exit_code }),
      ...(reply.signal === undefined ? {} : { signal: reply.signal }),
    };
  }
  if (reply.reason !== "status") return undefined;
  return reply.status === undefined ? { kind: "interrupted", reason: "status_cleared" } : STATUS_OUTCOMES.get(reply.status);
}

function execArgs(argv: readonly string[], options: HcExecOptions): string[] {
  const env = Object.entries(options.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  const timeout = options.timeout === undefined ? [] : ["--timeout", String(options.timeout)];
  const stdin = options.stdin === undefined ? [] : ["-i"];
  return ["exec", "--json", ...placeArgs(options), ...env, ...timeout, ...stdin, "--", ...argv];
}

function execResult(reply: z.infer<typeof execSchema>, label: string, timeout: number): HcExecResult {
  if (reply.timed_out) throw new HcError(`${label}: the program timed_out after ${timeout} s`);
  if (reply.truncated) throw new HcError(`${label}: the output was truncated`);
  if (reply.code === null) throw new HcError(`${label}: the program ended on ${reply.signal === null || reply.signal === undefined ? "a signal" : `signal ${reply.signal}`} with no exit code`);
  return { code: reply.code, stdout: decode(reply.stdout), stderr: decode(reply.stderr) };
}

function placeArgs(place: HcPlace): string[] {
  return [...(place.on === undefined ? [] : [`--on=${place.on}`]), ...(place.cwd === undefined ? [] : [`--cwd=${place.cwd}`])];
}

const UNSAFE_LABEL_KEY = /[=\r\n\0]/;
const UNSAFE_LABEL_VALUE = /[\r\n\0]/;

function formatLabelPairs(labels: Readonly<Record<string, string>> | undefined): string[] {
  if (labels === undefined) return [];
  const pairs: string[] = [];
  for (const key of Object.keys(labels).sort((a, b) => a.localeCompare(b))) {
    const value = labels[key];
    if (value === undefined) continue;
    if (key === "" || UNSAFE_LABEL_KEY.test(key)) {
      throw new HcError(`invalid hc label key ${JSON.stringify(key)}`);
    }
    if (UNSAFE_LABEL_VALUE.test(value)) {
      throw new HcError(`invalid hc label value for key ${JSON.stringify(key)}`);
    }
    pairs.push(`${key}=${value}`);
  }
  return pairs;
}

function formatLabelFlags(labels: Readonly<Record<string, string>> | undefined): string[] {
  return formatLabelPairs(labels).map((pair) => `--label=${pair}`);
}

function fileLabel(verb: string, path: string, place: HcPlace): string {
  return `hc file ${verb} ${path}${place.on === undefined ? "" : ` on ${place.on}`}`;
}

function decode(base64: string): string {
  return Buffer.from(base64, "base64").toString("utf8");
}
