// `pl doctor`: launch pi with the exact run argv plus a probe that exits before any model call,
// then compare what pi actually assembled against the manifest.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REPO } from "./loadout.mjs";
import { prepare } from "./run.mjs";

const RISK = JSON.parse(readFileSync(path.join(REPO, "config/tool-risk.json"), "utf8"));
const PREFILL_TOK_PER_SEC = { "ninfer-tailscale": 76 };

function spawnProbe({ argv, env, cwd }, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const child = spawn("pi", argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, timeoutMs);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

const within = (dir, p) => !!dir && !path.relative(dir, p).startsWith("..") && !path.isAbsolute(path.relative(dir, p));

/** Pure: evaluate a probe dump against the prepared spec. Returns [{level, check, detail}]. */
export function evaluate({ probe, prepared, snapDir, stderr, modelCalled }) {
  const out = [];
  const add = (level, check, detail = "") => out.push({ level, check, detail });
  const { manifest, spec, tools, cwd, warnings } = prepared;

  for (const w of warnings) add("WARN", "provider health", w);
  if (modelCalled) add("FAIL", "no model call", "an assistant message was produced; probe did not stop before the provider request");

  const loadErrors = stderr.split("\n").filter((l) => /(failed to load|error loading|extension error|cannot find module)/i.test(l));
  if (loadErrors.length) add("FAIL", "extension load", loadErrors.slice(0, 3).join(" | "));
  else add("PASS", "extension load");

  // 1. exact tool set
  const declared = new Set(tools);
  const active = new Set(probe.activeTools);
  const missing = [...declared].filter((t) => !active.has(t));
  const extra = [...active].filter((t) => !declared.has(t));
  if (missing.length || extra.length) {
    add("FAIL", "exact tool set", [missing.length && `missing: ${missing.join(",")}`, extra.length && `unexpected: ${extra.join(",")}`].filter(Boolean).join("; "));
  } else add("PASS", "exact tool set", [...active].join(","));
  const BUILTIN = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
  for (const t of probe.allTools) {
    if (active.has(t.name) && BUILTIN.has(t.name) && t.source !== "builtin") {
      add("WARN", `built-in override: ${t.name}`, `replaced by ${t.path}`);
    }
  }
  const promptOnly = probe.selectedTools.filter((t) => !active.has(t));
  if (promptOnly.length) add("FAIL", "prompt/tool agreement", `requested but never registered (conditional registration?): ${promptOnly.join(",")}`);

  // 2. tool risk vs policy
  const writeScope = prepared.env.PL_WRITE_SCOPE;
  for (const t of tools) {
    const risk = RISK[t] ?? "unreviewed";
    if (risk === "interactive") add("FAIL", `tool risk: ${t}`, "interactive tool in a run with no user");
    else if (risk === "write" && writeScope === "none") add("FAIL", `tool risk: ${t}`, "write tool but policy.write is none (guard will block every call)");
    else if (risk === "orchestration") add("WARN", `tool risk: ${t}`, "spawns nested agents; they inherit the isolated agentDir but not this loadout's tool list");
    else if (risk === "unreviewed") add("WARN", `tool risk: ${t}`, "not in config/tool-risk.json");
  }

  // 3. context files
  const ctx = probe.contextFiles;
  if (spec.context === "none") {
    if (ctx.length) add("FAIL", "context isolation", `context=none but loaded: ${ctx.map((f) => f.path).join(", ")}`);
    else add("PASS", "context isolation", "no context files");
  } else {
    const outside = ctx.filter((f) => !within(cwd, f.path));
    add(outside.length ? "WARN" : "PASS", "context files",
      ctx.map((f) => `${f.path} (${f.chars} chars)`).join(", ") + (outside.length ? " — some come from above cwd" : ""));
  }

  // 4. skills must all come from the snapshot and match the manifest
  const declaredSkills = (manifest.skills ?? []).length;
  const leaked = probe.skills.filter((s) => !within(snapDir, s.filePath));
  if (leaked.length) add("FAIL", "skill isolation", `skills from outside the loadout: ${leaked.map((s) => s.name).join(",")}`);
  else if (probe.skills.length < declaredSkills) add("FAIL", "skills", `declared ${declaredSkills}, loaded ${probe.skills.length}`);
  else add("PASS", "skills", probe.skills.map((s) => s.name).join(",") || "none");

  // 5. model / thinking actually selected
  if (probe.model !== prepared.model) add("FAIL", "model", `expected ${prepared.model}, pi selected ${probe.model}`);
  else add("PASS", "model", `${probe.model} thinking=${probe.thinking}`);
  if (spec.thinking && probe.thinking !== spec.thinking) add("WARN", "thinking", `requested ${spec.thinking}, effective ${probe.thinking} (clamped by model?)`);

  // 6. system prompt size
  const estTokens = Math.round((probe.systemPromptChars + (probe.toolSchemaChars ?? 0)) / 4);
  const limit = manifest.budget?.maxSystemPromptTokens;
  const provider = prepared.model.split("/")[0];
  const prefill = PREFILL_TOK_PER_SEC[provider] ? `, ~${Math.round(estTokens / PREFILL_TOK_PER_SEC[provider])}s prefill on ${provider}` : "";
  if (limit && estTokens > limit) add("FAIL", "system prompt size", `~${estTokens} tokens > budget ${limit}`);
  else add("PASS", "system prompt size", `~${estTokens} tokens incl. tool schemas (prompt ${probe.systemPromptChars} + schemas ${probe.toolSchemaChars} chars)${prefill}`);

  return out;
}

const label = (opts) => opts.loadoutRef ?? opts.snapDir ?? "(ad-hoc)";

export async function doctor(opts) {
  let prepared;
  try {
    prepared = await prepare(opts, { doctor: true });
  } catch (e) {
    return { ok: false, loadout: label(opts), checks: [{ level: "FAIL", check: "prepare", detail: e.message }] };
  }
  const res = await spawnProbe(prepared);
  const probeFile = prepared.env.PL_DOCTOR_OUT;
  if (!existsSync(probeFile)) {
    return { ok: false, loadout: label(opts), runDir: prepared.runDir, checks: [{ level: "FAIL", check: "probe", detail: `pi exited (code ${res.code}, signal ${res.signal}) before before_agent_start: ${res.stderr.trim().split("\n").slice(-3).join(" | ")}` }] };
  }
  const probe = JSON.parse(readFileSync(probeFile, "utf8"));
  const modelCalled = res.stdout.split("\n").some((l) => l.includes('"type":"message_end"') && l.includes('"role":"assistant"'));
  const checks = evaluate({ probe, prepared, snapDir: opts.snapDir, stderr: res.stderr, modelCalled });
  const report = { ok: !checks.some((c) => c.level === "FAIL"), runDir: prepared.runDir, loadout: label(opts), checks };
  writeFileSync(path.join(prepared.runDir, "doctor.json"), JSON.stringify(report, null, 2));
  return report;
}

export function formatDoctor(report) {
  const lines = [`doctor: ${report.loadout ?? ""} → ${report.ok ? "OK" : "FAIL"}`];
  for (const c of report.checks) lines.push(`  ${c.level.padEnd(4)} ${c.check}${c.detail ? ": " + c.detail : ""}`);
  if (report.runDir) lines.push(`  report: ${path.join(report.runDir, "doctor.json")}`);
  return lines.join("\n");
}
