import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { evaluate } from "../src/doctor.mjs";

const baseProbe = () => JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures/scout-probe.json"), "utf8"));
const prepared = (over = {}) => ({
  manifest: { skills: [], budget: {} }, spec: { context: "none", thinking: "low" }, tools: ["read", "grep", "find", "ls"],
  cwd: "/work/repo", warnings: [], env: { PL_WRITE_SCOPE: "none" }, model: "gpt-team/gpt-5.6-luna", ...over,
});
const levels = (checks, name) => checks.filter((c) => c.check.startsWith(name)).map((c) => c.level);
const run = (probe = baseProbe(), prep = prepared(), extra = {}) =>
  evaluate({ probe, prepared: prep, snapDir: "/snap", stderr: "", modelCalled: false, ...extra });

test("real scout probe passes against its own manifest", () => {
  const checks = run();
  assert.deepEqual(checks.filter((c) => c.level === "FAIL"), []);
});

test("unexpected active tool fails the exact tool set", () => {
  const p = baseProbe();
  p.activeTools.push("bash");
  assert.deepEqual(levels(run(p), "exact tool set"), ["FAIL"]);
});

test("context=none with loaded AGENTS.md fails; context=project above cwd warns", () => {
  const p = baseProbe();
  p.contextFiles = [{ path: "/work/AGENTS.md", chars: 10 }];
  assert.deepEqual(levels(run(p), "context isolation"), ["FAIL"]);
  assert.deepEqual(levels(run(p, prepared({ spec: { context: "project" } })), "context files"), ["WARN"]);
});

test("skills from outside the snapshot fail", () => {
  const p = baseProbe();
  p.skills = [{ name: "pi-subagents", filePath: "/home/x/.pi/agent/npm/node_modules/pi-subagents/skills/a/SKILL.md" }];
  assert.deepEqual(levels(run(p), "skill isolation"), ["FAIL"]);
});

test("model mismatch, model call, and prompt budget fail", () => {
  const p = baseProbe();
  p.model = "gpt-team/gpt-5.6-sol";
  assert.deepEqual(levels(run(p), "model"), ["FAIL"]);
  assert.deepEqual(levels(run(baseProbe(), prepared(), { modelCalled: true }), "no model call"), ["FAIL"]);
  const tight = prepared({ manifest: { skills: [], budget: { maxSystemPromptTokens: 10 } } });
  assert.deepEqual(levels(run(baseProbe(), tight), "system prompt size"), ["FAIL"]);
});

test("write tool under read-only policy and interactive tools fail", () => {
  const p = baseProbe();
  p.activeTools.push("write");
  const checks = run(p, prepared({ tools: ["read", "grep", "find", "ls", "write", "ask_user_question"] }));
  assert.deepEqual(levels(checks, "tool risk: write"), ["FAIL"]);
  assert.deepEqual(levels(checks, "tool risk: ask_user_question"), ["FAIL"]);
});

test("built-in override by an extension warns", () => {
  const p = baseProbe();
  p.allTools = p.allTools.map((t) => (t.name === "read" ? { ...t, source: "cc-my-pi", path: "/x/index.ts" } : t));
  assert.deepEqual(levels(run(p), "built-in override"), ["WARN"]);
});
