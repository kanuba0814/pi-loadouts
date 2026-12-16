// Loadout resolution: git ref -> commit SHA -> immutable snapshot directory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, chmodSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
export const CACHE = process.env.PL_CACHE ?? path.join(os.homedir(), ".cache/pi-loadouts");

const gitIn = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

/** Loadout refs: local branches and tags, plus remote-tracking branches of a fresh clone (origin/loadout/x is
 *  listed as loadout/x unless a local branch of that name exists). Lines: "<ref> <short sha> <subject>". */
export function listLoadouts(repo = REPO) {
  const fmt = "--format=%(refname:short) %(objectname:short) %(subject)";
  const local = gitIn(repo, "for-each-ref", fmt, "refs/heads/loadout/", "refs/tags/loadout/").split("\n").filter(Boolean);
  const names = new Set(local.map((l) => l.split(" ")[0]));
  const remote = gitIn(repo, "for-each-ref", fmt, "refs/remotes/origin/loadout/").split("\n").filter(Boolean)
    .map((l) => l.replace(/^origin\//, ""))
    .filter((l) => !names.has(l.split(" ")[0]));
  return [...local, ...remote];
}

export function resolveRef(ref, repo = REPO) {
  const name = ref.startsWith("loadout/") ? ref : `loadout/${ref}`;
  const candidates = ref.startsWith("loadout/") ? [ref, `origin/${ref}`] : [name, `origin/${name}`, ref];
  for (const c of candidates) {
    try {
      return { ref: c.replace(/^origin\//, ""), sha: gitIn(repo, "rev-parse", "--verify", "--quiet", `${c}^{commit}`) };
    } catch {}
  }
  throw new Error(`loadout ref not found: ${ref} (also looked for origin/${name}; run git fetch?)`);
}

function makeReadOnly(dir) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) makeReadOnly(p);
    else chmodSync(p, 0o444);
  }
}

/** git archive the commit into CACHE/snap/<sha> (idempotent, read-only). */
export function materialize(sha) {
  const dest = path.join(CACHE, "snap", sha);
  if (existsSync(path.join(dest, "loadout.json"))) return dest;
  const tmp = `${dest}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  execFileSync("sh", ["-c", `git -C "${REPO}" archive "${sha}" | tar -x -C "${tmp}"`]);
  if (!existsSync(path.join(tmp, "loadout.json"))) throw new Error(`commit ${sha} has no loadout.json`);
  makeReadOnly(tmp);
  renameSync(tmp, dest);
  return dest;
}

export function readManifest(dir) {
  const m = JSON.parse(readFileSync(path.join(dir, "loadout.json"), "utf8"));
  const errors = [];
  if (m.schema !== 1) errors.push("schema must be 1");
  if (!m.name) errors.push("name required");
  if (!Array.isArray(m.tools) || m.tools.length === 0) errors.push("tools must be a non-empty array");
  for (const k of ["extensions", "skills", "prompts"]) {
    for (const rel of m[k] ?? []) if (!existsSync(path.join(dir, rel))) errors.push(`${k}: missing ${rel}`);
  }
  if (m.context && !["project", "none"].includes(m.context)) errors.push("context must be project|none");
  if (errors.length) throw new Error(`invalid loadout.json in ${dir}:\n  - ${errors.join("\n  - ")}`);
  return m;
}
