export type DroppedLabelReason = "runtime" | "source_app_only" | "secret_suspected" | "invalid_label";

export type DroppedLabel = {
  key: string;
  reason: DroppedLabelReason;
};

export type LabelPlan = {
  /** Safe labels passed immediately at `hc run --label` launch time (excludes deferred `name`). */
  carry: Readonly<Record<string, string>>;
  /** Labels applied via `hc label` after the source terminal stops (currently `name`, to avoid live collisions). */
  deferred: Readonly<Record<string, string>>;
  /** Source labels omitted from carry (key + reason only; values are never kept or printed). */
  dropped: readonly DroppedLabel[];
};

const MAX_LABEL_VALUE_BYTES = 1024;
const LABEL_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const UNSAFE_VALUE_CHARS = /[\r\n\0]/;

const RUNTIME_EXACT_KEYS: ReadonlySet<string> = new Set(["where", "wake"]);
const PROVENANCE_KEY = "teleport.from";
const RUNTIME_PREFIXES: readonly string[] = ["pi.", "claude."];
const SOURCE_APP_KEYS: ReadonlySet<string> = new Set(["herdr.space", "herdr.tab"]);

const SECRET_KEY_PATTERN = /(?:token|secret|key|password|passwd|credential|auth|cookie)/i;
const KNOWN_TOKEN_PREFIX_PATTERN =
  /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[A-Za-z0-9._-]{20,}|A[SK]IA[0-9A-Z]{16})\b/;
const AUTH_HEADER_PATTERN = /^(?:Bearer|Basic)\s+\S{8,}/i;
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const URL_CREDENTIALS_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;
const JWT_PATTERN = /^eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_TOKEN_PATTERN = /^[0-9a-f]{32,}$/i;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9+/_-]{32,}={0,2}$/;

/** Validates a label key against safe `hc` `key=value` rules (no `=`, whitespace, control chars, or leading `-`). */
export function isValidLabelKey(key: string): boolean {
  return LABEL_KEY_PATTERN.test(key);
}

/** Validates a label value for `hc run --label` and `hc label` (non-empty because `key=` removes a label). */
export function isValidLabelValue(value: string): boolean {
  return value !== "" && !UNSAFE_VALUE_CHARS.test(value) && Buffer.byteLength(value, "utf8") <= MAX_LABEL_VALUE_BYTES;
}

/** True when a label key or value looks like a secret, credential, or opaque bearer/API token. */
export function isSecretLookingLabel(key: string, value: string): boolean {
  if (SECRET_KEY_PATTERN.test(key)) return true;
  if (KNOWN_TOKEN_PREFIX_PATTERN.test(value)) return true;
  if (AUTH_HEADER_PATTERN.test(value)) return true;
  if (PRIVATE_KEY_PATTERN.test(value)) return true;
  if (URL_CREDENTIALS_PATTERN.test(value)) return true;
  if (JWT_PATTERN.test(value)) return true;

  if (UUID_PATTERN.test(value) || value.startsWith("/") || /^https?:\/\//i.test(value)) return false;

  if (HEX_TOKEN_PATTERN.test(value) && /[0-9]/.test(value) && /[a-f]/i.test(value)) return true;

  if (OPAQUE_TOKEN_PATTERN.test(value)) {
    const classes =
      Number(/[a-z]/.test(value)) +
      Number(/[A-Z]/.test(value)) +
      Number(/[0-9]/.test(value)) +
      Number(/[+/_]/.test(value));
    if (classes >= 3) return true;
  }
  return false;
}

/** Formats provenance as `<source-machine>/<terminal>` without duplicating `<machine>/` when already prefixed. */
export function formatTeleportFrom(sourceMachine: string, sourceTerminal: string): string {
  return sourceTerminal.includes("/") ? sourceTerminal : `${sourceMachine}/${sourceTerminal}`;
}

export type SelectLabelsOptions = {
  sourceMachine: string;
  sourceTerminal: string;
  /** True only when source and destination share the same machine/Herdr app instance. */
  sameMachine?: boolean;
  /** When true, always add `teleport.from`; when false, add `teleport.from` only if at least one user label carries. */
  alwaysIncludeProvenance?: boolean;
};

/**
 * Classifies source terminal labels into:
 * - `carry`: safe user labels (+ `teleport.from` provenance) passed on `hc run --label`
 * - `deferred`: `name` label, applied via `hc label` after the source terminal stops to avoid live collisions
 * - `dropped`: runtime, source-app-only, secret-looking, or invalid labels (key + reason only)
 */
export function selectCarriedLabels(
  sourceLabels: Readonly<Record<string, string>> | undefined,
  options: SelectLabelsOptions,
): LabelPlan {
  const carry: Record<string, string> = {};
  const deferred: Record<string, string> = {};
  const dropped: DroppedLabel[] = [];
  const sameMachine = options.sameMachine === true;

  const entries = Object.entries(sourceLabels ?? {}).sort(([a], [b]) => a.localeCompare(b));
  let carriedUserCount = 0;
  let sawSourceProvenance = false;

  for (const [key, value] of entries) {
    if (key === PROVENANCE_KEY) {
      sawSourceProvenance = true;
      continue;
    }
    if (!isValidLabelKey(key) || !isValidLabelValue(value)) {
      dropped.push({ key, reason: "invalid_label" });
      continue;
    }
    if (RUNTIME_EXACT_KEYS.has(key) || RUNTIME_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      dropped.push({ key, reason: "runtime" });
      continue;
    }
    if (SOURCE_APP_KEYS.has(key)) {
      if (!sameMachine) {
        dropped.push({ key, reason: "source_app_only" });
        continue;
      }
    } else if (key.startsWith("herdr.")) {
      dropped.push({ key, reason: "runtime" });
      continue;
    }
    if (isSecretLookingLabel(key, value)) {
      dropped.push({ key, reason: "secret_suspected" });
      continue;
    }
    carriedUserCount += 1;
    if (key === "name") {
      deferred[key] = value;
    } else {
      carry[key] = value;
    }
  }

  if (options.alwaysIncludeProvenance === true || carriedUserCount > 0) {
    const provenance = formatTeleportFrom(options.sourceMachine, options.sourceTerminal);
    if (isValidLabelValue(provenance)) {
      carry[PROVENANCE_KEY] = provenance;
    }
  } else if (sawSourceProvenance) {
    dropped.push({ key: PROVENANCE_KEY, reason: "runtime" });
    dropped.sort((a, b) => a.key.localeCompare(b.key));
  }

  // Re-sort carry so `teleport.from` appears in deterministic alphabetical order.
  const sortedCarry: Record<string, string> = {};
  for (const key of Object.keys(carry).sort((a, b) => a.localeCompare(b))) {
    const val = carry[key];
    if (val !== undefined) sortedCarry[key] = val;
  }

  return { carry: sortedCarry, deferred, dropped };
}

export function hasAnyCarriedLabels(labels: LabelPlan | undefined): boolean {
  if (labels === undefined) return false;
  return Object.keys(labels.carry).length > 0 || Object.keys(labels.deferred).length > 0;
}
