// pl — pi-loadouts CLI.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { scanCatalog } from "./catalog.mjs";
import { listLoadouts, materialize, readManifest, REPO, resolveRef } from "./loadout.mjs";
import { healthCheck, loadPolicy } from "./providers.mjs";
import { doctor, formatDoctor } from "./doctor.mjs";
import { formatSummary, loadCatalog, run } from "./run.mjs";

const USAGE = `pl — Claude-assembled pi loadouts

  pl catalog [--refresh] [--extra DIR]...   prebuilt tool list (built-ins + installed pi packages)
  pl models                                 provider policy and health
  pl list                                   loadout branches and tags
  pl run [LOADOUT[@ref]] [options]          run pi with a loadout, or ad-hoc without one
      --task TEXT | --task-file FILE        task (required)
      --cwd DIR                             working directory for pi (default: .)
      --model provider/id[:thinking]        override the loadout model
      --tools a,b,c                         replace the tool list (ad-hoc)
      --add-tool NAME                       add one tool (repeatable)
      --ext FILE.ts                         load an ad-hoc extension, e.g. a freshly written tool (repeatable)
      --context project|none                load AGENTS.md from cwd upwards (default: loadout or none)
      --new-worktree REPO                   run in a fresh worktree of REPO (branch pl/<runId>) — required by writer loadouts
      --verify CMD                          acceptance command pl runs itself after pi exits (repeatable)
      --max-tool-calls N  --max-minutes N   budget overrides
      --json                                print record.json instead of the summary
  pl doctor [LOADOUT[@ref] | --dir DIR | --all] [run options]
                                            load the exact run invocation, stop before any model call,
                                            and check tools/context/skills/model/prompt size vs manifest
`;

const RUN_OPTIONS = {
  task: { type: "string" }, "task-file": { type: "string" }, cwd: { type: "string" }, model: { type: "string" },
  tools: { type: "string" }, "add-tool": { type: "string", multiple: true }, ext: { type: "string", multiple: true },
  context: { type: "string" }, "new-worktree": { type: "string" }, verify: { type: "string", multiple: true },
  "max-tool-calls": { type: "string" }, "max-minutes": { type: "string" }, json: { type: "boolean" },
};

function runOpts(values) {
  return {
    task: values.task, taskFile: values["task-file"], cwd: values.cwd, model: values.model,
    tools: values.tools?.split(",").map((s) => s.trim()).filter(Boolean), addTools: values["add-tool"],
    extensions: values.ext, context: values.context, newWorktree: values["new-worktree"], verify: values.verify,
    budget: {
      ...(values["max-tool-calls"] ? { maxToolCalls: Number(values["max-tool-calls"]) } : {}),
      ...(values["max-minutes"] ? { maxMinutes: Number(values["max-minutes"]) } : {}),
    },
  };
}

function attachLoadout(opts, ref) {
  const { ref: full, sha } = resolveRef(ref);
  opts.snapDir = materialize(sha);
  opts.manifest = readManifest(opts.snapDir);
  return Object.assign(opts, { loadoutRef: full, sha });
}

const RISK = JSON.parse(readFileSync(path.join(REPO, "config/tool-risk.json"), "utf8"));

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "catalog") {
    const { values } = parseArgs({ args: rest, options: { refresh: { type: "boolean" }, extra: { type: "string", multiple: true } } });
    let cat = loadCatalog();
    if (values.refresh || !cat.builtin) {
      cat = await scanCatalog({ extraDirs: values.extra ?? [] });
      for (const t of [...cat.builtin, ...cat.packages.flatMap((p) => p.tools ?? [])]) t.risk = RISK[t.name] ?? "unreviewed";
      mkdirSync(path.join(REPO, "catalog"), { recursive: true });
      writeFileSync(path.join(REPO, "catalog/tools.json"), JSON.stringify(cat, null, 2) + "\n");
    }
    const row = (t, src) => `  ${t.name.padEnd(20)} ${(t.risk ?? "").padEnd(13)} ${src.padEnd(34)} ${t.description.slice(0, 70)}`;
    console.log("built-in:");
    for (const t of cat.builtin) console.log(row(t, "builtin"));
    console.log("packages:");
    for (const p of cat.packages) for (const t of p.tools ?? []) if (!t.overridesBuiltin) console.log(row(t, p.source.replace(/^npm:/, "")));
    return 0;
  }
  if (cmd === "models") {
    const policy = loadPolicy();
    for (const [name, p] of Object.entries(policy.providers)) {
      const h = p.healthCheck ? await healthCheck(name, policy) : { ok: true };
      const models = Object.entries(p.models ?? {}).map(([id, m]) => `${id} (${m.role})`).join("; ");
      console.log(`${p.policy.padEnd(8)} ${name.padEnd(24)} ${h.ok ? "" : "DOWN " + h.detail + " "}${models}`);
    }
    console.log(`default: ${policy.defaultModel}`);
    return 0;
  }
  if (cmd === "list") {
    for (const l of listLoadouts()) console.log(l);
    return 0;
  }
  if (cmd === "run") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: RUN_OPTIONS });
    if (!values.task && !values["task-file"]) throw new Error("--task or --task-file is required");
    const opts = runOpts(values);
    if (positionals[0]) attachLoadout(opts, positionals[0]);
    const res = await run(opts);
    console.log(values.json ? JSON.stringify(res.record, null, 2) : formatSummary(res));
    return res.record.status === "ok" ? 0 : 2;
  }
  if (cmd === "doctor") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true,
      options: { ...RUN_OPTIONS, dir: { type: "string" }, all: { type: "boolean" } } });
    const targets = values.all
      ? listLoadouts().map((l) => l.split(" ")[0]).filter((r) => r.startsWith("loadout/") && !/\/v\d+$/.test(r))
      : [positionals[0] ?? null];
    if (values.all && !targets.length) {
      console.error("pl doctor --all: no loadout/* branches found (local or origin/); run git fetch?");
      return 2;
    }
    let failed = 0;
    for (const target of targets) {
      const opts = runOpts(values);
      let report;
      try {
        if (values.dir) {
          opts.snapDir = path.resolve(values.dir);
          opts.manifest = readManifest(opts.snapDir);
        } else if (target) attachLoadout(opts, target);
        report = await doctor(opts);
      } catch (e) {
        report = { ok: false, loadout: target ?? values.dir, checks: [{ level: "FAIL", check: "manifest", detail: e.message }] };
      }
      if (!report.ok) failed++;
      console.log(values.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
    }
    return failed ? 2 : 0;
  }
  console.log(USAGE);
  return cmd ? 1 : 0;
}

main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(`pl: ${e.message}`); process.exit(1); });
