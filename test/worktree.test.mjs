import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isLinkedWorktree, normalizeClaimed, observeChanges } from "../src/run.mjs";
import { listLoadouts, resolveRef } from "../src/loadout.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();

function repo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pl-wt-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return dir;
}

test("main checkout is not a linked worktree; git worktree add is", () => {
  const dir = repo();
  assert.equal(isLinkedWorktree(dir), false);
  const wt = `${dir}-wt`;
  git(dir, "worktree", "add", "-q", "-b", "x", wt, "HEAD");
  assert.equal(isLinkedWorktree(wt), true);
  assert.equal(isLinkedWorktree(os.tmpdir()), false);
});

test("observeChanges reports modified, new and committed changes from git, not the model", () => {
  const dir = repo();
  const base = git(dir, "rev-parse", "HEAD");
  assert.deepEqual(observeChanges(dir, base).files, []);
  writeFileSync(path.join(dir, "a.txt"), "changed\n");
  writeFileSync(path.join(dir, "new.txt"), "n\n");
  assert.deepEqual(observeChanges(dir, base).files, ["a.txt", "new.txt"]);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "sneaky");
  const o = observeChanges(dir, base);
  assert.deepEqual(o.files, []);
  assert.equal(o.commits.length, 1);
  assert.match(o.diffStat, /a\.txt/);
});

test("normalizeClaimed makes absolute claims relative to cwd and sorts", () => {
  assert.deepEqual(normalizeClaimed("/w", ["/w/src/b.mjs", "a.mjs"]), ["a.mjs", "src/b.mjs"]);
  assert.deepEqual(normalizeClaimed("/w", undefined), []);
});

test("a fresh clone finds loadout branches that exist only as origin/loadout/*", () => {
  const origin = repo();
  git(origin, "switch", "-q", "--orphan", "loadout/scout/x");
  writeFileSync(path.join(origin, "loadout.json"), "{}\n");
  git(origin, "add", "loadout.json");
  git(origin, "commit", "-qm", "loadout: scout/x v0");
  git(origin, "switch", "-q", "main");
  const clone = mkdtempSync(path.join(os.tmpdir(), "pl-clone-"));
  execFileSync("git", ["clone", "-q", origin, clone]);
  assert.equal(git(clone, "for-each-ref", "refs/heads/loadout/"), "", "precondition: no local loadout branch");
  assert.deepEqual(listLoadouts(clone).map((l) => l.split(" ")[0]), ["loadout/scout/x"]);
  const r = resolveRef("scout/x", clone);
  assert.equal(r.ref, "loadout/scout/x");
  assert.equal(r.sha, git(origin, "rev-parse", "loadout/scout/x"));
  assert.throws(() => resolveRef("scout/missing", clone), /not found/);
});
