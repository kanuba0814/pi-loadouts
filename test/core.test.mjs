import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkModel, checkProviders, splitModel } from "../src/providers.mjs";
import { buildInvocation, parseResultBlock, reduceEvents, resolveToolPackages } from "../src/run.mjs";

const fixture = (name) => readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("splitModel parses provider/id[:thinking] and rejects bare ids", () => {
  assert.deepEqual(splitModel("gpt-team/gpt-5.6-terra:low"), { provider: "gpt-team", id: "gpt-5.6-terra", thinking: "low" });
  assert.deepEqual(splitModel("openrouter/anthropic/claude-x"), { provider: "openrouter", id: "anthropic/claude-x", thinking: undefined });
  assert.throws(() => splitModel("gpt-5.6"));
});

test("provider policy denies openai-codex and allows others", () => {
  assert.throws(() => checkProviders(["openai-codex"]), /denied/);
  assert.doesNotThrow(() => checkProviders(["gpt-team", "ninfer-tailscale", "deepseek"]));
});

test("gpt-team is restricted to the gpt-6 series", () => {
  assert.doesNotThrow(() => checkModel("gpt-team", "gpt-6-luna"));
  assert.doesNotThrow(() => checkModel("gpt-team", "gpt-6.1-sol"));
  assert.throws(() => checkModel("gpt-team", "gpt-5.6-terra"), /not allowed/);
  assert.throws(() => checkModel("gpt-team", "gpt-5.4-mini"), /not allowed/);
  assert.doesNotThrow(() => checkModel("deepseek", "anything"));
});

test("buildInvocation isolates discovery and always loads the guard first", () => {
  const argv = buildInvocation({
    model: "gpt-team/gpt-6-luna", thinking: "low", tools: ["read", "web_search"],
    extensionPaths: ["/pkg/web"], skillPaths: [], promptPaths: [], appendSystemFiles: ["/snap/APPEND_SYSTEM.md"],
    context: "none", sessionDir: "/run/sessions", task: "-starts with dash",
  });
  for (const f of ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-approve", "--no-context-files", "--offline"]) assert.ok(argv.includes(f), f);
  const e = argv.flatMap((a, i) => (a === "-e" ? [argv[i + 1]] : []));
  assert.match(e[0], /extensions\/guard\.ts$/);
  assert.deepEqual(e.slice(1), ["/pkg/web"]);
  assert.deepEqual(argv.slice(-2), ["--", "-starts with dash"]);
  assert.equal(argv[argv.indexOf("--tools") + 1], "read,web_search");
});

test("context=project keeps context files", () => {
  const argv = buildInvocation({ model: "a/b", tools: ["read"], extensionPaths: [], context: "project", sessionDir: "/s", task: "t" });
  assert.ok(!argv.includes("--no-context-files"));
});

test("resolveToolPackages maps catalog tools to package dirs and leaves custom tools unresolved", () => {
  const catalog = { packages: [
    { dir: "/web", tools: [{ name: "web_search", extPath: "/web/index.ts" }, { name: "fetch_content", extPath: "/web/index.ts" }] },
    { dir: "/old", tools: [{ name: "legacy_tool" }] },
    { dir: "/ccui", tools: [{ name: "read", overridesBuiltin: true }] },
  ] };
  assert.deepEqual(resolveToolPackages(["read", "web_search", "fetch_content", "legacy_tool", "line_stats"], catalog),
    { dirs: ["/web/index.ts", "/old"], unresolved: ["line_stats"] });
});

test("reduceEvents sums usage from a real run and keeps the final text", () => {
  const s = reduceEvents(fixture("adhoc-tool-run.jsonl"));
  assert.equal(s.toolCalls, 2);
  assert.ok(s.tokens.input > 0 && s.cost > 0);
  assert.deepEqual(s.models, ["gpt-team/gpt-5.6-terra"]);
  assert.equal(parseResultBlock(s.finalText)?.status, "done");
});

test("reduceEvents on a budget-terminated run has no result block", () => {
  const s = reduceEvents(fixture("budget-run.jsonl"));
  assert.equal(s.toolErrors, 1);
  assert.equal(parseResultBlock(s.finalText), undefined);
});

test("parseResultBlock takes the last json block with status and ignores others", () => {
  const text = 'x\n```json\n{"a":1}\n```\n```json\n{"status":"partial"}\n```\n```json\nnot json\n```';
  assert.deepEqual(parseResultBlock(text), { status: "partial" });
  assert.equal(parseResultBlock("no blocks"), undefined);
});

test("decideStatus: verify gates only claimed success; infra failures win", async () => {
  const { decideStatus } = await import("../src/run.mjs");
  const base = { timedOut: false, exitCode: 0, guardBlocks: [], verify: [{ exitCode: 1 }] };
  const full = (status, evidence = ["npm test → 20 pass"]) => ({ status, summary: "s", evidence, changed_files: [], open_issues: [] });
  assert.equal(decideStatus({ ...base, result: full("done") }), "verify_failed");
  assert.equal(decideStatus({ ...base, result: full("done"), verify: [{ exitCode: 0 }] }), "ok");
  assert.equal(decideStatus({ ...base, result: full("blocked", []) }), "reported_blocked");
  assert.equal(decideStatus({ ...base, result: undefined }), "contract_violation");
  assert.equal(decideStatus({ ...base, guardBlocks: [{ kind: "budget" }], result: full("done") }), "budget_exceeded");
  assert.equal(decideStatus({ ...base, timedOut: true, result: full("done") }), "timeout");
});

test("an incomplete result block is a contract violation, never ok", async () => {
  const { decideStatus, contractErrors } = await import("../src/run.mjs");
  const ok = { timedOut: false, exitCode: 0, guardBlocks: [], verify: [{ exitCode: 0 }] };
  assert.equal(decideStatus({ ...ok, result: { status: "done" } }), "contract_violation");
  assert.equal(decideStatus({ ...ok, result: { status: "done", summary: "s", evidence: [], changed_files: [], open_issues: [] } }), "contract_violation", "done without evidence");
  assert.equal(decideStatus({ ...ok, result: { status: "finished", summary: "s", evidence: ["x"], changed_files: [], open_issues: [] } }), "contract_violation", "unknown status");
  assert.equal(decideStatus({ ...ok, result: { status: "done", summary: "s", evidence: ["x"], changed_files: "a.txt", open_issues: [] } }), "contract_violation");
  assert.deepEqual(contractErrors({ status: "partial", summary: "s", evidence: [], changed_files: [], open_issues: ["needs a decision"], acceptance: [] }), [], "extra fields are allowed");
});

test("formatSummary stays within 2 KB of UTF-8 and keeps the record path", async () => {
  const { formatSummary, SUMMARY_MAX_BYTES } = await import("../src/run.mjs");
  const record = {
    status: "ok", exitCode: 0, durationSec: 1, loadout: { ref: "(ad-hoc)" }, unresolvedTools: [],
    summary: { models: ["m"], turns: 1, toolCalls: 1, toolErrors: 0, blocked: 0, tokens: { input: 1, output: 1, cacheRead: 0 }, cost: 0 },
    verify: Array.from({ length: 6 }, (_, i) => ({ cmd: `check ${i}`, exitCode: 1, tail: "失败".repeat(300) })),
    warnings: ["警告".repeat(200)],
    result: { status: "done", summary: "总结".repeat(800), evidence: ["x"], changed_files: [], open_issues: [] },
  };
  const out = formatSummary({ record, finalText: "", runDir: "/tmp/run-x" });
  assert.ok(Buffer.byteLength(out, "utf8") <= SUMMARY_MAX_BYTES, `${Buffer.byteLength(out, "utf8")} bytes`);
  assert.ok(out.endsWith("record: /tmp/run-x/record.json"));
  assert.match(out, /truncated/);
  assert.ok(!out.includes("\ufffd"), "no character split in half");
});
