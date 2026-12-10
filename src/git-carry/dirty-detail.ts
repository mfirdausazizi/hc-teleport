/**
 * Detail for the `dest_dirty` refusal: which entries make the destination checkout dirty.
 * Parsed from `git status --porcelain=v2 -z --untracked-files=all`. Only status codes and paths are kept, never contents.
 */

export type DirtyEntry = {
  /** The porcelain status code: `XY` for tracked changes (`1`/`2`/`u` records), `?` for untracked. */
  code: string;
  /** Path relative to the checkout; for a rename or copy, `old -> new`. */
  path: string;
};

export const DIRTY_DETAIL_CAP = 10;

const HINT = "commit, stash, or ignore these";

/** Splits `record` on spaces into at most `count` leading fields and returns the remainder (the path). */
function pathAfter(record: string, count: number): string {
  let index = 0;
  for (let field = 0; field < count; field++) {
    const next = record.indexOf(" ", index);
    if (next === -1) return "";
    index = next + 1;
  }
  return record.slice(index);
}

/** Parses `git status --porcelain=v2 -z` output into dirty entries, in git's order. */
export function parseDirtyEntries(stdout: string): DirtyEntry[] {
  const records = stdout.split("\0");
  const entries: DirtyEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i] ?? "";
    if (record === "") continue;
    const kind = record[0];
    if (kind === "?") {
      entries.push({ code: "?", path: record.slice(2) });
    } else if (kind === "1" || kind === "u") {
      // 1: 8 leading fields before the path; u: 10.
      entries.push({ code: record.slice(2, 4), path: pathAfter(record, kind === "1" ? 8 : 10) });
    } else if (kind === "2") {
      // 2: 9 leading fields before the new path; the original path is the next NUL-separated record.
      const path = pathAfter(record, 9);
      const original = records[i + 1] ?? "";
      i++;
      entries.push({ code: record.slice(2, 4), path: `${original} -> ${path}` });
    }
  }
  return entries;
}

/** Makes a path safe to print on one line: control characters become `?`. */
function printable(path: string): string {
  // eslint-disable-next-line no-control-regex
  return path.replace(/[\u0000-\u001f\u007f]/g, "?");
}

/** Appends the listed entries and the hint to a base message. */
export function describeDirty(base: string, entries: readonly DirtyEntry[], cap: number = DIRTY_DETAIL_CAP): string {
  if (entries.length === 0) return base;
  const shown = entries.slice(0, cap).map((entry) => `${entry.code} ${printable(entry.path)}`);
  const more = entries.length - shown.length;
  const list = shown.join(", ") + (more > 0 ? `, +${String(more)} more` : "");
  return `${base}: ${list}; ${HINT}`;
}

/** The capped list for `--json`. */
export function dirtyForJson(entries: readonly DirtyEntry[], cap: number = DIRTY_DETAIL_CAP): { entries: DirtyEntry[]; more: number } {
  return { entries: entries.slice(0, cap).map((entry) => ({ code: entry.code, path: printable(entry.path) })), more: Math.max(0, entries.length - cap) };
}
