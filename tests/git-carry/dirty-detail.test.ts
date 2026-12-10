import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeDirty, dirtyForJson, parseDirtyEntries } from "../../src/git-carry/dirty-detail.ts";

const NUL = "\0";

describe("parseDirtyEntries", () => {
  it("reads modified, deleted, renamed and untracked entries with their status codes", () => {
    const out =
      "1 .M N... 100644 100644 100644 aaa aaa a.txt" + NUL +
      "1 D. N... 100644 000000 000000 fff 000 c.txt" + NUL +
      "2 R. N... 100644 100644 100644 bbb bbb R100 renamed.txt" + NUL + "b.txt" + NUL +
      "? d/sp ace.txt" + NUL +
      "? untracked.txt" + NUL;
    expect(parseDirtyEntries(out)).toEqual([
      { code: ".M", path: "a.txt" },
      { code: "D.", path: "c.txt" },
      { code: "R.", path: "b.txt -> renamed.txt" },
      { code: "?", path: "d/sp ace.txt" },
      { code: "?", path: "untracked.txt" },
    ]);
  });

  it("returns nothing for empty output", () => {
    expect(parseDirtyEntries("")).toEqual([]);
  });
});

describe("describeDirty", () => {
  const base = "the destination checkout has uncommitted changes";

  it("lists code and path and adds the hint", () => {
    expect(describeDirty(base, [{ code: "?", path: ".hc-dirty-probe" }])).toBe(
      `${base}: ? .hc-dirty-probe; commit, stash, or ignore these`,
    );
  });

  it("caps the list at 10 and says how many more", () => {
    const entries = Array.from({ length: 13 }, (_, i) => ({ code: "?", path: `f${String(i)}.txt` }));
    const text = describeDirty(base, entries);
    expect(text).toContain("? f0.txt");
    expect(text).toContain("? f9.txt");
    expect(text).not.toContain("? f10.txt");
    expect(text).toContain("+3 more");
  });

  it("leaves the base message alone when there are no entries", () => {
    expect(describeDirty(base, [])).toBe(base);
  });

  it("replaces control characters in paths", () => {
    expect(describeDirty(base, [{ code: "?", path: "a\nb" }])).toContain("? a?b");
  });
});

describe("dirtyForJson", () => {
  it("caps entries and reports the remainder", () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({ code: "?", path: `f${String(i)}.txt` }));
    const json = dirtyForJson(entries);
    expect(json.entries).toHaveLength(10);
    expect(json.more).toBe(2);
  });
});

import { randomUUID } from "node:crypto";
import { carryGit, preflightGitCarry, type GitCarryDeps } from "../../src/git-carry/carry.ts";
import { processRunner } from "../../src/platform/process.ts";

let root: string;
let repo: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dirty-detail-"));
  repo = join(realpathSync(root), "repo");
  mkdirSync(repo);
  const git = (args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args]);
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "tracked.txt"), "one\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "first"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Destination whose `git status` prints `status`; everything else says the destination is a matching clean checkout. */
function fakeDeps(status: string): GitCarryDeps {
  return {
    run: processRunner(),
    hc: {
      machines: () => Promise.resolve([{ name: "dest", state: "online", sshTarget: "dest.example.test" }]),
      exec: (argv) => {
        const reply = (stdout: string, code = 0) => Promise.resolve({ code, stdout, stderr: "" });
        if (argv.includes("--show-toplevel")) return reply(`${repo}\n`);
        if (argv.includes("status")) return reply(status);
        return reply("");
      },
    },
  };
}

describe("preflightGitCarry dest_dirty detail", () => {
  it("returns the dirty entries when the destination is dirty", async () => {
    const status = "? .hc-dirty-probe\0" + "1 .M N... 100644 100644 100644 aaa aaa tracked.txt\0";
    const result = await preflightGitCarry({ cwd: repo, machine: "dest", id: randomUUID() }, fakeDeps(status));
    expect(result).toMatchObject({
      ok: false,
      reason: "dest_dirty",
      dirty: [
        { code: "?", path: ".hc-dirty-probe" },
        { code: ".M", path: "tracked.txt" },
      ],
    });
  });

  it("stays ok with no dirty entries when the destination is clean", async () => {
    const result = await preflightGitCarry({ cwd: repo, machine: "dest", id: randomUUID() }, fakeDeps(""));
    expect(result).toEqual({ ok: true });
  });
});

describe("carryGit dest_dirty detail (real run shares the preflight refusal)", () => {
  it("returns the same dirty entries as the dry-run preflight", async () => {
    const status = "? .hc-dirty-probe\0? b.txt\0";
    const request = { cwd: repo, machine: "dest", id: randomUUID() };
    const outcome = await carryGit(request, fakeDeps(status));
    const preflight = await preflightGitCarry(request, fakeDeps(status));
    expect(outcome).toMatchObject({ status: "refused", reason: "dest_dirty" });
    expect((outcome as { dirty?: unknown }).dirty).toEqual([{ code: "?", path: ".hc-dirty-probe" }, { code: "?", path: "b.txt" }]);
    expect((preflight as { dirty?: unknown }).dirty).toEqual((outcome as { dirty?: unknown }).dirty);
  });
});
