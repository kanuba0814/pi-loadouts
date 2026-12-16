// `pl run`: build an isolated pi invocation from a loadout (or ad-hoc spec), execute it, and
// reduce the JSON event stream to a compact summary + record.json.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CACHE, REPO } from "./loadout.mjs";
import { GLOBAL_AGENT_DIR, checkModel, checkProviders, healthCheck, loadPolicy, materializeCredentials, splitModel } from "./providers.mjs";
import { piVersion } from "./pi-sdk.mjs";

const BUILTINS = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
const GUARD = path.join(REPO, "extensions/guard.ts");

/** Model ids pi can resolve for a provider inside an isolated agentDir (no network). */
export function listModels(agentDir, provider) {
  const out = execFileSync("pi", ["--offline", "--list-models", provider], {
    encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: "1" },
  });
  return out.split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c[0] === provider).map((c) => c[1]);
}

export function loadCatalog() {
  const file = path.join(REPO, "catalog/tools.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { packages: [] };
}

/** Map requested tool names to package dirs that provide them. Unknown names are left for custom extensions. */
export function resolveToolPackages(tools, catalog = loadCatalog()) {
  const dirs = new Set();
  const unresolved = [];
  for (const t of tools) {
    if (BUILTINS.has(t)) continue;
    const pkg = catalog.packages.find((p) => p.tools?.some((x) => x.name === t && !x.overridesBuiltin));
    const tool = pkg?.tools.find((x) => x.name === t);
    if (pkg) dirs.add(tool.extPath && tool.extPath.startsWith("/") ? tool.extPath : pkg.dir);
    else unresolved.push(t);
  }
  return { dirs: [...dirs], unresolved };
}

/**
 * Pure: turn a resolved spec into argv/env. Tested by golden tests.
 * spec: { model, thinking?, tools, extensionPaths, skillPaths, promptPaths, appendSystemFiles, context, sessionDir, task }
 */
export function buildInvocation(spec) {
  const argv = ["--mode", "json", "-p", "--offline", "--no-approve",
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes"];
  if (spec.context === "none") argv.push("--no-context-files");
  argv.push("--session-dir", spec.sessionDir);
  argv.push("--model", spec.model);
  if (spec.thinking) argv.push("--thinking", spec.thinking);
  argv.push("--tools", spec.tools.join(","));
  for (const e of [GUARD, ...spec.extensionPaths]) argv.push("-e", e);
  for (const s of spec.skillPaths ?? []) argv.push("--skill", s);
  for (const p of spec.promptPaths ?? []) argv.push("--prompt-template", p);
  for (const f of spec.appendSystemFiles ?? []) argv.push("--append-system-prompt", f);
  argv.push("--", spec.task);
  return argv;
}

/** Reduce pi JSON events to a summary. Pure over an array of parsed events. */
export function reduceEvents(events) {
  const s = { turns: 0, toolCalls: 0, toolErrors: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    cost: 0, finalText: "", stopReason: undefined, errorMessage: undefined, models: new Set(), settled: false };
  for (const e of events) {
    if (e.type === "turn_end") s.turns++;
    else if (e.type === "tool_execution_end") {
      s.toolCalls++;
      if (e.isError) s.toolErrors++;
    } else if (e.type === "message_end" && e.message?.role === "assistant") {
      const m = e.message;
      const u = m.usage ?? {};
      for (const k of Object.keys(s.tokens)) s.tokens[k] += u[k] ?? 0;
      s.cost += u.cost?.total ?? 0;
      s.models.add(`${m.provider}/${m.model}`);
      s.stopReason = m.stopReason;
      s.errorMessage = m.errorMessage;
      const text = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
      if (text) s.finalText = text;
    } else if (e.type === "agent_settled") s.settled = true;
  }
  s.models = [...s.models];
  return s;
}

/** Pure: final run status. Order matters — infrastructure failures first, then the worker's claim, then pl's own verification. */
export function decideStatus({ timedOut, exitCode, stopReason, guardBlocks = [], result, verify = [] }) {
  if (timedOut) return "timeout";
  if (exitCode !== 0 || stopReason === "error") return "error";
  if (guardBlocks.some((b) => b.kind === "budget")) return "budget_exceeded";
  if (!result || contractErrors(result).length) return "contract_violation";
  if (result.status !== "done") return `reported_${result.status}`;
  // Verification gates only a claimed success; a blocked/partial report keeps its status and the
  // verify results are recorded as context (e.g. a baseline that was already red).
  return verify.some((v) => v.exitCode !== 0) ? "verify_failed" : "ok";
}

/** Pure: what is missing or malformed in a result block, against RESULT_CONTRACT. Empty = complete.
 *  A "done" claim must carry at least one piece of evidence. */
export function contractErrors(r) {
  const errs = [];
  if (!["done", "partial", "blocked"].includes(r?.status)) errs.push(`status must be done|partial|blocked, got ${JSON.stringify(r?.status)}`);
  if (typeof r?.summary !== "string" || !r.summary.trim()) errs.push("summary must be a non-empty string");
  for (const k of ["evidence", "changed_files", "open_issues"]) {
    if (!Array.isArray(r?.[k]) || r[k].some((x) => typeof x !== "string")) errs.push(`${k} must be an array of strings`);
  }
  if (r?.status === "done" && Array.isArray(r.evidence) && r.evidence.length === 0) errs.push("done needs at least one evidence entry");
  return errs;
}

/** Find the last ```json block carrying a "status" key in the final text. */
export function parseResultBlock(text) {
  const blocks = [...(text ?? "").matchAll(/```json\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const b of blocks.reverse()) {
    try {
      const v = JSON.parse(b);
      if (v && typeof v === "object" && "status" in v) return v;
    } catch {}
  }
  return undefined;
}

const RESULT_CONTRACT = `
## Result contract (pi-loadouts)
End your final message with exactly one fenced \`\`\`json block containing:
{"status": "done" | "partial" | "blocked", "summary": "<=3 sentences", "evidence": ["file:line or command → observed output"], "changed_files": [], "open_issues": []}
Only claim "done" when the evidence shows it. Do not ask the user questions; there is no user in this run.
`;

const DOCTOR_PROBE = path.join(REPO, "extensions/doctor-probe.ts");

const gitIn = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/** True when cwd is a linked worktree (not the repository's main checkout). */
export function isLinkedWorktree(cwd) {
  try {
    const gitDir = path.resolve(cwd, gitIn(cwd, "rev-parse", "--git-dir"));
    const common = path.resolve(cwd, gitIn(cwd, "rev-parse", "--git-common-dir"));
    return gitDir !== common;
  } catch {
    return false;
  }
}

/** Paths changed relative to HEAD at start, from git's point of view (not the model's). */
export function observeChanges(cwd, baseHead) {
  // -z: NUL-separated, no trimming hazards; the leading status column can be a space.
  const raw = execFileSync("git", ["-C", cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { encoding: "utf8" });
  const parts = raw.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    files.push(parts[i].slice(3));
    if (/^[RC]/.test(parts[i])) i++; // rename/copy: next entry is the source path
  }
  const head = gitIn(cwd, "rev-parse", "HEAD");
  const commits = head === baseHead ? [] : gitIn(cwd, "log", "--format=%h %s", `${baseHead}..${head}`).split("\n");
  return { files: files.sort(), commits, diffStat: gitIn(cwd, "diff", "--stat", baseHead) };
}

export function normalizeClaimed(cwd, files) {
  return (files ?? []).map((f) => (path.isAbsolute(f) ? path.relative(cwd, f) : f)).sort();
}

function runVerify(cwd, cmds, env) {
  return cmds.map((cmd) => {
    const started = Date.now();
    try {
      const out = execFileSync("bash", ["-c", `${cmd} 2>&1`], { cwd, env, encoding: "utf8", timeout: 600_000 });
      return { cmd, exitCode: 0, sec: (Date.now() - started) / 1000, tail: out.slice(-1500) };
    } catch (e) {
      return { cmd, exitCode: e.status ?? -1, sec: (Date.now() - started) / 1000, tail: String(e.stdout ?? e.message).slice(-1500) };
    }
  });
}

/**
 * Everything up to spawning pi: policy, isolated agentDir, argv, env. Shared by `run` and `doctor`
 * so doctor inspects the exact invocation a run would use.
 */
export async function prepare(opts, { doctor = false } = {}) {
  const policy = loadPolicy();
  const warnings = [];
  const manifest = opts.manifest ?? {};
  const snapDir = opts.snapDir;
  const modelSpec = opts.model ?? manifest.model ?? policy.defaultModel;
  const { provider, id, thinking: suffixThinking } = splitModel(modelSpec);
  const providers = [...new Set([provider, ...(manifest.providers ?? [])])];
  checkProviders(providers, policy);
  checkModel(provider, id, policy);
  if (policy.providers[provider]?.policy === "explicit" && !opts.model && !manifest.model) {
    throw new Error(`provider "${provider}" is explicit-only; name it with --model or in loadout.json`);
  }
  const health = await healthCheck(provider, policy);
  if (!health.ok) {
    const msg = `provider "${provider}" unhealthy: ${health.detail} (not starting it; see config/providers.json notes)`;
    if (!doctor) throw new Error(msg);
    warnings.push(msg);
  }

  const tools = [...new Set([...(opts.tools ?? manifest.tools ?? ["read", "grep", "find", "ls"]), ...(opts.addTools ?? [])])];
  const { dirs: pkgDirs, unresolved } = resolveToolPackages(tools);
  const fromSnap = (rels) => (rels ?? []).map((r) => path.join(snapDir, r));
  const extensionPaths = [...pkgDirs, ...fromSnap(manifest.extensions), ...(opts.extensions ?? []).map((p) => path.resolve(p))];
  // The probe goes last so it observes every other extension's prompt/tool changes.
  if (doctor) extensionPaths.push(DOCTOR_PROBE);

  const runId = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${randomBytes(3).toString("hex")}`;
  const runDir = path.join(CACHE, "runs", runId);
  const agentDir = path.join(runDir, "agent");
  mkdirSync(agentDir, { recursive: true });
  materializeCredentials(agentDir, providers, policy);
  // pi keeps helper binaries (fd, rg) in <agentDir>/bin; without them built-in find/grep fail offline.
  const globalBin = path.join(GLOBAL_AGENT_DIR, "bin");
  if (existsSync(globalBin)) symlinkSync(globalBin, path.join(agentDir, "bin"));
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
    quietStartup: true, defaultProjectTrust: "never", enableInstallTelemetry: false, ...(manifest.settings ?? {}),
  }, null, 2));
  const known = listModels(agentDir, provider);
  if (!known.includes(id)) {
    throw new Error(`model "${provider}/${id}" not available; ${provider} offers: ${known.join(", ") || "(none — missing credentials?)"}`);
  }
  const contractFile = path.join(runDir, "RESULT_CONTRACT.md");
  writeFileSync(contractFile, RESULT_CONTRACT);

  const task = doctor ? "pl doctor probe (no model call)" : opts.task ?? readFileSync(opts.taskFile, "utf8");
  const spec = {
    model: `${provider}/${id}`,
    thinking: opts.thinking ?? suffixThinking ?? manifest.thinking,
    tools,
    extensionPaths,
    skillPaths: fromSnap(manifest.skills),
    promptPaths: fromSnap(manifest.prompts),
    appendSystemFiles: [...(snapDir && existsSync(path.join(snapDir, "APPEND_SYSTEM.md")) ? [path.join(snapDir, "APPEND_SYSTEM.md")] : []), contractFile],
    context: opts.context ?? manifest.context ?? "none",
    sessionDir: path.join(runDir, "sessions"),
    task,
  };
  const argv = buildInvocation(spec);
  const budget = { maxToolCalls: 60, maxMinutes: 15, ...(manifest.budget ?? {}), ...(opts.budget ?? {}) };
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_SKIP_VERSION_CHECK: "1",
    PL_MAX_TOOL_CALLS: String(budget.maxToolCalls),
    PL_GUARD_LOG: path.join(runDir, "guard.jsonl"),
    PL_WRITE_SCOPE: manifest.policy?.write ?? (tools.some((t) => t === "edit" || t === "write") ? "cwd-only" : "none"),
    ...(doctor ? { PL_DOCTOR_OUT: path.join(runDir, "doctor-probe.json") } : {}),
  };
  let cwd = path.resolve(opts.cwd ?? process.cwd());
  let worktree = null;
  if (opts.newWorktree && !doctor) {
    const repo = path.resolve(opts.newWorktree);
    const wt = path.join(CACHE, "worktrees", runId);
    const branch = `pl/${runId}`;
    gitIn(repo, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
    worktree = { repo, path: wt, branch };
    cwd = wt;
  }
  if (manifest.policy?.requireWorktree) {
    if (!isLinkedWorktree(cwd)) {
      const msg = `loadout requires a linked git worktree as cwd (${cwd} is not); use --new-worktree <repo>`;
      if (!doctor) throw new Error(msg);
      warnings.push(msg);
    } else if (!doctor && gitIn(cwd, "status", "--porcelain")) {
      throw new Error(`worktree ${cwd} is dirty; start from a clean worktree so changes are attributable`);
    }
  }
  return { worktree, runId, runDir, agentDir, argv, env, cwd, budget, spec, tools, unresolved, manifest, policy, warnings, model: `${provider}/${id}` };
}

export async function run(opts) {
  const { runId, runDir, argv, env, cwd, budget, unresolved, worktree } = await prepare(opts);
  let baseHead = null;
  try { baseHead = gitIn(cwd, "rev-parse", "HEAD"); } catch {}

  const started = Date.now();
  const eventsFile = path.join(runDir, "events.jsonl");
  const out = createWriteStream(eventsFile);
  const events = [];
  let stderr = "";
  let timedOut = false;
  let interrupted = null;
  const exitCode = await new Promise((resolve) => {
    const child = spawn("pi", argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGTERM"); } catch {} }, budget.maxMinutes * 60_000);
    // If pl itself is terminated (e.g. the calling Claude Code session exits), stop pi and still
    // write record.json instead of leaving a half-finished run.
    const onSignal = (sig) => { interrupted = sig; try { process.kill(-child.pid, "SIGTERM"); } catch {} };
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(sig, onSignal);
    child.on("close", () => { for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.removeListener(sig, onSignal); });
    let buf = "";
    child.stdout.on("data", (chunk) => {
      out.write(chunk);
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (!line) continue;
        try { events.push(JSON.parse(line)); } catch {}
      }
    });
    child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    child.on("close", (code) => { clearTimeout(timer); out.end(); resolve(code); });
  });

  const summary = reduceEvents(events);
  const guardFile = path.join(runDir, "guard.jsonl");
  const guardBlocks = existsSync(guardFile) ? readFileSync(guardFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  summary.blocked = guardBlocks.length;
  const result = parseResultBlock(summary.finalText);

  const warnings = [];
  const observed = baseHead ? observeChanges(cwd, baseHead) : null;
  if (observed && result) {
    const claimed = normalizeClaimed(cwd, result.changed_files);
    if (JSON.stringify(claimed) !== JSON.stringify(observed.files)) {
      warnings.push(`changed_files mismatch: claimed [${claimed.join(", ")}] vs git [${observed.files.join(", ")}]`);
    }
  }
  if (observed?.commits.length) warnings.push(`worker created commits: ${observed.commits.join("; ")}`);
  if (result) for (const e of contractErrors(result)) warnings.push(`result contract: ${e}`);
  const { PL_GUARD_LOG, PL_MAX_TOOL_CALLS, ...verifyEnv } = env;
  const verify = !timedOut && !interrupted && opts.verify?.length ? runVerify(cwd, opts.verify, verifyEnv) : [];
  const status = interrupted ? "interrupted" : decideStatus({ timedOut, exitCode, stopReason: summary.stopReason, guardBlocks, result, verify });

  const record = {
    runId, status, exitCode, interrupted, durationSec: Math.round((Date.now() - started) / 100) / 10,
    loadout: opts.loadoutRef ? { ref: opts.loadoutRef, sha: opts.sha } : { ref: "(ad-hoc)" },
    adhoc: {
      modelOverride: opts.model ?? null,
      extensions: (opts.extensions ?? []).map((p) => ({ path: path.resolve(p), sha256: createHash("sha256").update(readFileSync(p)).digest("hex") })),
    },
    piVersion: piVersion(), cwd, worktree, argv, unresolvedTools: unresolved,
    observed, verify, warnings,
    summary: { ...summary, finalText: undefined }, guardBlocks, result: result ?? null,
    stderrTail: stderr.slice(-2000), eventsFile,
  };
  writeFileSync(path.join(runDir, "record.json"), JSON.stringify(record, null, 2));
  return { record, finalText: summary.finalText, runDir };
}

/** Cut a string to at most maxBytes of UTF-8 without splitting a character. */
export function truncateBytes(str, maxBytes) {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // back off to a character boundary
  return buf.subarray(0, end).toString("utf8");
}

export const SUMMARY_MAX_BYTES = 2048;

/** The text handed back to Claude: at most SUMMARY_MAX_BYTES (UTF-8); the record path line is always kept. */
export function formatSummary(res, maxChars = 1500) {
  const text = formatSummaryLines(res, maxChars);
  const nl = text.lastIndexOf("\n");
  const tail = text.slice(nl); // "\nrecord: ..."
  if (Buffer.byteLength(text, "utf8") <= SUMMARY_MAX_BYTES) return text;
  const mark = "\n…(truncated; full output in record.json)";
  return truncateBytes(text.slice(0, nl), SUMMARY_MAX_BYTES - Buffer.byteLength(mark + tail, "utf8")) + mark + tail;
}

function formatSummaryLines({ record, finalText, runDir }, maxChars) {
  const s = record.summary;
  const lines = [
    `status: ${record.status}  (exit ${record.exitCode}, ${record.durationSec}s)`,
    `loadout: ${record.loadout.ref}${record.loadout.sha ? "@" + record.loadout.sha.slice(0, 10) : ""}  model: ${s.models.join(",") || "-"}`,
    `turns ${s.turns}  tools ${s.toolCalls} (err ${s.toolErrors}, blocked ${s.blocked})  tok in ${s.tokens.input} out ${s.tokens.output} cache ${s.tokens.cacheRead}  cost $${s.cost.toFixed(4)}`,
  ];
  if (record.worktree) lines.push(`worktree: ${record.worktree.path} (branch ${record.worktree.branch}; review, then merge or remove)`);
  if (record.observed) lines.push(`git observed: ${record.observed.files.join(", ") || "no changes"}`);
  for (const v of record.verify ?? []) lines.push(`verify ${v.exitCode === 0 ? "PASS" : "FAIL(" + v.exitCode + ")"}: ${v.cmd}${v.exitCode ? "\n" + v.tail.slice(-400) : ""}`);
  for (const w of record.warnings ?? []) lines.push(`warning: ${w}`);
  if (record.unresolvedTools.length) lines.push(`unresolved tools (expected from custom extensions): ${record.unresolvedTools.join(",")}`);
  if (s.errorMessage) lines.push(`error: ${s.errorMessage}`);
  if (record.result) lines.push(`result: ${JSON.stringify(record.result).slice(0, maxChars)}`);
  else lines.push(`final text (truncated): ${(finalText || record.stderrTail || "").slice(-maxChars)}`);
  lines.push(`record: ${path.join(runDir, "record.json")}`);
  return lines.join("\n");
}
