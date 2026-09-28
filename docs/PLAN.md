# Claude 组装的 pi loadout：开发 / 实验 / 测试计划

日期：2026-09-28 · 分支：`exp/claude-assembled-loadouts` · pi 版本基线：0.86.0

## 0. 当前理解

- **在做**：让 Claude（Claude Code 主代理）按任务需要，把 pi 的工具、扩展、skill、提示词、模型和设置**组装成一份 loadout**，再用这份 loadout 以隔离进程启动 pi，作为 Claude Code 外挂的专用 worker / subagent。每份 loadout 存成一个 git 分支，可以复现、比较、派生、晋升和回滚。
- **不做**：不修改 pi 源码；不改用户全局 `~/.pi/agent`；不替换现有的 pi-subagents / Agent Teams。它们是 pi 内部的协作层，本项目只负责 Claude Code 调用 pi 的那一层。
- **核心收益假设**：Claude 主上下文只拿回压缩后的结果（≤2KB），探索和实施的 token 留在 pi 进程和更便宜的模型里；loadout 按版本固定后，同一类任务不必每次重新拼 prompt 和工具。

## 1. 已查证的 pi 事实（设计依据）

| # | 事实 | 来源 / 证据 |
|---|------|-------------|
| F1 | `PI_CODING_AGENT_DIR` 可以把 settings、auth、models、sessions、全局 AGENTS.md、全局 extensions 整体换到另一个目录 | docs/environment-variables.md；实测：隔离目录只软链 auth.json 和 models.json，`pi --offline --list-models` 可以列出 gpt-team 模型 |
| F2 | `--no-extensions / --no-skills / --no-prompt-templates / --no-context-files` 可以关掉自动发现，同时 `-e / --skill / --prompt-template` 仍然生效，即可以做到“只加载我指定的” | docs/usage.md「Resource Options」 |
| F3 | `-e <本地目录>` 按 package 规则加载（`package.json` 中的 `pi` 字段或约定目录） | 实测：probe 扩展注册的 `--probe-loaded` flag 出现在 `--help` 中 |
| F4 | **`-e git:file://…@branch` 不会报错，但也不会加载扩展**，属于静默失败。pi 的 git 源只接受 https/ssh/git 协议，ref 只能是 tag 或 commit | 实测：退出码 0，flag 缺失；docs/packages.md |
| F5 | `git archive <sha> \| tar -x` 物化出来的快照目录可以直接用 `-e` 加载 | 实测 |
| F6 | `--mode json -p` 输出完整事件 JSONL，其中 `message_end` 是权威消息，并且带 usage。`--mode rpc` 支持 steer、follow_up、abort、get_session_stats，适合长任务中途纠偏 | docs/json.md, docs/rpc.md |
| F7 | `--tools` 是覆盖内置、扩展和自定义工具的严格白名单；`--append-system-prompt` 可以接受文件；`--session-dir` 和 `--session-id` 可以把会话放到指定位置 | pi --help |
| F8 | 非交互模式不弹信任提示，`--no-approve` 会忽略目标仓库的 `.pi/`。全局 `~/.agents/skills/` 与 agentDir 无关，**只有 `--no-skills` 能挡住它**（本机该目录有 10+ 个 skill） | docs/security.md, docs/skills.md；`ls ~/.agents/skills` |
| F9 | 上下文文件会从 cwd 向上查找 `AGENTS.md`：目标仓库如果位于 `pi-func/` 下，就会读到本工作区的 AGENTS.md | docs/usage.md「Context Files」 |
| F10 | 扩展 API 提供 `tool_call`（可以拦截或终止）、`tool_result`、`before_agent_start`（改系统提示）、`setActiveTools`、`registerFlag`、`session_shutdown`。SDK 的 `createAgentSession` 可以**不调用 LLM**就加载资源并列出工具和系统提示 | docs/extensions.md, docs/sdk.md |
| F11 | auth 用 `writeFileSync` 写入，会跟随软链；但锁文件用 `realpath:false` 建在软链所在目录。**隔离目录和全局目录各锁各的**，并发刷新 OAuth 时可能互相竞争 | dist/core/auth-storage.js:39,66,85 |
| F12 | 官方 subagent 示例的做法就是 spawn `pi --mode json -p --no-session --tools … --append-system-prompt <tmp>`。本项目等于把这个模式搬到 Claude Code 一侧，并加上版本管理 | examples/extensions/subagent/index.ts:300-341 |
| F13 | 用户全局 pi 装了 15 个包，还有权限系统和自动审批。隔离运行时**这些都不会加载**，包括权限闸门 | ~/.pi/agent/settings.json；PI_AGENT_CURRENT_STATE.md |

## 2. 架构

```
Claude Code ──(Bash, run_in_background)──► pl run <loadout>[@ref] --cwd <repo|worktree> --task-file t.md
                                              │
      pi-loadouts repo                        ├─ 1 解析 ref → commit SHA
      ├─ main: harness                        ├─ 2 git archive → ~/.cache/pi-loadouts/snap/<sha>/（只读，按 SHA 幂等）
      └─ loadout/<role>/<variant>（孤立分支）  ├─ 3 生成 run 目录：隔离 agentDir（settings.json 由 manifest 生成，auth/models 按白名单链接）
                                              ├─ 4 exec pi --mode json -p --offline --no-approve --no-extensions --no-skills
                                              │         --no-prompt-templates [--no-context-files] -e <snap>/… -e <harness>/guard
                                              │         --tools … --model … --thinking … --append-system-prompt <snap>/APPEND.md
                                              │         --session-dir <run>/sessions
                                              ├─ 5 解析事件流 → record.json（SHA、pi 版本、argv、usage、成本、耗时、退出状态、diff 统计）
                                              └─ 6 stdout 只输出 ≤2KB 摘要 + record 路径（交给 Claude 的消费接口）
```

### 2.1 分支模型

- `main`：harness，包括 `pl` CLI、schema、guard/budget/result-contract 扩展、catalog 积木和测试。
- `loadout/<role>/<variant>`：**孤立分支**，不继承 main，只放 loadout 内容。harness 的升级和 loadout 的演进因此互不牵连。示例：`loadout/scout/luna-readonly`、`loadout/worker/terra-ledger`、`loadout/reviewer/diff-strict`。
- 派生：新变体从已有 loadout 分支分出去；**每个 commit 只改一个变量**（换模型、加一个工具或改一段提示），方便把效果归因到具体改动。
- 晋升：eval 达标后打 tag `loadout/<role>/<variant>/vN`。Claude Code 的常规调用固定到 tag，实验时才用分支 HEAD。
- eval 结果写进 `git notes --ref=evals`，挂在 loadout commit 上但不改变 SHA，既可审计，也不打断复现。
- 编辑时用 `git worktree add .wt/<name> loadout/<…>`；运行时永远用 archive 快照，不直接用工作树。

### 2.2 loadout 分支内容

```
loadout.json          # manifest（见下）
APPEND_SYSTEM.md      # 角色提示与结果契约
extensions/  skills/  prompts/   # 自包含：catalog 积木以复制方式带入（vendoring），不留运行时引用
evals/cases/*.yaml    # 这份 loadout 的回归用例
```

`loadout.json` 草案：

```jsonc
{
  "schema": 1,
  "name": "worker/terra-ledger",
  "purpose": "按验收矩阵实施单个窄改动并自证",
  "harness": ">=0.1 <0.2",
  "pi": ">=0.86",
  "model": "gpt-team/gpt-5.6-terra", "thinking": "medium",
  "providers": ["gpt-team"],                       // 决定 auth/models 链接白名单
  "tools": ["read", "grep", "find", "ls", "bash", "edit", "write"],
  "extensions": ["extensions/ledger.ts"], "skills": [], "prompts": [],
  "context": "project",                            // project | none，none 时加 --no-context-files
  "settings": { "compaction": { "enabled": true }, "retry": { "maxRetries": 2 } },
  "policy": { "write": "cwd-only", "requireWorktree": true, "network": false },
  "budget": { "maxToolCalls": 80, "maxMinutes": 20, "maxCostUSD": 1.0 },
  "result": { "format": "json-block", "required": ["status", "summary", "evidence", "changed_files", "open_issues"] }
}
```

### 2.3 harness 强制层（由 main 提供，loadout 不能关闭）

- `guard.ts`：通过 `tool_call` 实现以下限制：写入只能落在 cwd 内；`policy.network=false` 时拦截常见的外连命令；拦截破坏性 git 命令（push、`reset --hard`、`clean -fdx`）。这是在补 F13 失去的全局权限闸门，**但它不是沙箱**。不可信任务要走 docs/containerization.md 的容器方案。
- `budget.ts`：统计工具调用次数，超出后在 `tool_call` 返回 `{block, terminate:true}`。墙钟时间和成本由启动器负责，超时就 kill，并记为 `timeout`。
- `result-contract`：最终消息必须带 `result` JSON 块，缺失时状态记为 `contract_violation`，**不算成功**。
- 启动器校验：写能力 loadout 设了 `requireWorktree` 时，如果 cwd 不是 git worktree 就拒绝运行（遵循 AGENTS.md「一个工作区只保留一个写者」）。

### 2.4 Claude Code 侧接入（按阶段）

1. **skill `pi-loadout`**（放在 `~/.claude/skills/`）：说明何时委派、如何用 `pl list/show` 选择 loadout、如何写任务文件（套用 AGENTS.md 的 Outcome / Binding decisions / Acceptance matrix 合同）、用 `run_in_background` 运行、只读摘要，需要时再按 record 路径下钻。
2. **组装流程**（Claude 自动组装）：`pl new <name> --from <loadout|catalog>`，然后 Claude 编辑 manifest 和提示，依次过 `pl doctor`、`pl eval --smoke`，全部通过后才 commit 到新分支。**不能过门的组装结果不入库。**
3. **RPC / MCP**（可选，放在最后）：只有 E2 的数据证明中途 steer 有价值时才做 `pl serve`，把 `--mode rpc` 包成 MCP 工具（start/steer/abort/status）。

## 3. 开发计划

| 阶段 | 产出 | 完成门（可观察） |
|------|------|------------------|
| P0 可行性探针 | `probes/`：剩余探针脚本和结果表 | §4 的 T0 全部有明确结论，red 项有替代方案 |
| P1 harness MVP | `pl list/show/doctor/run`，含 schema、物化、隔离 agentDir、argv 构建、事件解析、record | T1 + T2 全绿；手工跑一个 scout loadout 能拿到摘要 |
| P2 强制层 | guard、budget、result-contract 扩展，worktree 检查 | T3 负例全部被拦截，并且状态码正确 |
| P3 三个种子 loadout | `scout/luna-readonly`、`worker/terra-ledger`（移植 `system-overrides/worker.md`）、`reviewer/diff-strict`，每个至少 3 个 eval case | doctor 通过；smoke eval 全部通过；打 v1 tag |
| P4 Claude Code 接入 | `pi-loadout` skill、任务文件模板、摘要格式 | T5 consumer-seam 通过：由真实 Claude Code 会话完成一次委派并使用结果 |
| P5 自动组装 | `pl new`、`pl eval`、`pl promote`、`pl gc`，eval 结果写入 git notes | Claude 从零组装一份新 loadout，并能在不看人工提示的情况下过门（E3） |
| P6（有条件） | `pl serve`（RPC → MCP） | 仅在 E2 证明 steer 能降低返工时启动 |

实现语言选 Node ESM（`.mjs`，不需要构建），直接 import 全局 pi 包的 SDK 来做 doctor。CLI 入口只做参数解析，每个子命令一个模块。

## 4. 测试计划

**T0 可行性探针（P0，大多不调用 LLM）**

| ID | 问题 | 状态 |
|----|------|------|
| T0.1 | 隔离 agentDir 可以正常运行 | ✅ F1 |
| T0.2 | 本地目录 `-e` 可以加载 | ✅ F3 |
| T0.3 | git file:// 源可以加载 | ❌ 静默失败，改用 archive 快照（F4/F5） |
| T0.4 | 隔离 + `--no-*` 之后，工具集**恰好**等于 manifest，没有漏进 `bg_start`、fff、ssh 等全局工具 | 待测（SDK doctor 列出工具后精确比对） |
| T0.5 | 并发跑两个 run，session、锁和缓存互不冲突 | 待测 |
| T0.6 | OAuth provider 在隔离目录中刷新 token，是否会和全局 pi 竞争（F11） | 待测；备选方案是由启动器用 `pi auth print-bearer-token` 注入环境变量，或者只允许 API-key 类 provider |
| T0.7 | json 事件流里的 usage 和成本能否稳定累加；`agent_settled` 能否作为结束判据 | 待测（1 次 luna 调用） |
| T0.8 | `--tools` 白名单中包含扩展工具名时能否正确生效 | 待测 |

**T1 单元测试（无 LLM，每次提交都跑）**：manifest schema 正例和反例；ref 解析（分支、tag、SHA，以及不存在的 ref 必须报错）；物化幂等且只读；argv golden 测试（manifest 对应的 argv 快照）；事件解析器用录制好的 JSONL fixture 验证（正常、工具报错、中途 abort、缺失 result 块）。

**T2 集成测试（无 LLM）**：对每个 loadout 运行 `pl doctor`，检查扩展加载没有错误、工具集精确匹配、skill 存在、系统提示的 token 估算不超过 manifest 上限。负例包括引用不存在的 skill、扩展 import 失败和不存在的工具名，都必须让 doctor 失败。

**T3 强制层（LLM 调用尽量少，可以用 SDK 注入伪造的 tool_call 事件）**：写 cwd 外的路径会被拦截；`git push` 会被拦截；超出工具预算会 terminate，状态记为 `budget_exceeded`；超时会被 kill，状态记为 `timeout`；缺少 result 块记为 `contract_violation`；写能力 loadout 在非 worktree 目录启动会被拒绝。

**T4 端到端（真实 LLM，用固定 fixture 仓库，并记录成本）**：每个种子 loadout 跑 3 个用例，检查退出状态、result 块字段以及 fixture 仓库的实际 diff 或测试结果。**以 fixture 仓库自己的测试是否通过作为验收，不以 pi 自报的结果为准。**

**T5 consumer-seam**：由一个真实的 Claude Code 会话（例如 `claude -p` 加上 skill）完成一次委派，检查以下三点：Claude 只读取了摘要；它根据摘要作出了正确的下一步；主上下文的增量不超过预设上限。**只测 `pl` 自身不算通过。**

**T6 回归**：harness 升级后，所有已晋升的 tag 重跑 doctor 和 smoke；pi 升级后也全量重跑 doctor；每个 record 都记录 pi 版本、harness SHA 和 loadout SHA。

## 5. 实验计划（每项只改一个变量）

| ID | 假设 | 变量 | 指标 | 通过线 |
|----|------|------|------|--------|
| E1 卸载价值 | 让 pi scout 代替 Claude 自己探索，可以显著省下主上下文 | 探索由谁做 | Claude 主上下文 token、墙钟时间、答案按清单的正确率 | 主上下文 token 降低 ≥50%，正确率不下降 |
| E2 专用化 | 带契约和白名单的 worker loadout 比通用 pi 更稳 | loadout 与全局默认配置 | 验收通过率、工具调用数、成本、返工次数 | 通过率 ≥ 基线，成本 ≤ 基线 |
| E3 自动组装 | Claude 组装的 loadout 能达到人工 loadout 的水平 | 组装者 | eval 通过率、首次过门所需轮次 | 通过率 ≥ 人工 loadout 的 90% |
| E4 上下文文件 | 目标仓库的 AGENTS.md 对 worker 有正面作用 | `context: project` 与 `none` | 通过率、首次有效行动前的工具调用数 | 按数据选定默认值 |
| E5 复用与蔓延 | Claude 会复用已有 loadout，不会无限新建分支 | 运行两周后观察 | 复用率、新建分支数、30 天没有 eval 的分支数 | 复用率 ≥70% |

每个实验固定使用 3–5 个任务，任务取自 pi-func 历史会话中的真实案例（例如 NanoSoul 调查类任务）。先测基线再做对比，数据写入 `experiments/<id>.md`。

## 6. 风险与应对

1. **失去全局权限闸门（F13）**：由 guard 加 worktree 兜底；不可信任务一律进容器。README 要明确写出“guard 不是沙箱”。
2. **OAuth 刷新竞争（F11）**：T0.6 得出结论之前，只允许 API-key 类 provider 进入白名单。
3. **静默加载失败（F4 这类问题）**：doctor 必须精确比对工具集，任何差异都判为失败，不允许“能启动就算通过”。
4. **上下文泄漏（F8/F9）**：固定加 `--no-skills`；`context` 字段显式声明；doctor 输出实际加载的上下文文件列表。
5. **分支蔓延**：强制执行命名规范；`pl gc` 列出 30 天没有 eval 的分支，只报告不删除。
6. **成本失控**：每次运行有预算，每天有总预算（`~/.cache/pi-loadouts/ledger.jsonl` 累计），超限时拒绝启动。
7. **pi 升级破坏扩展**：manifest 声明 pi 版本范围；升级后跑 T6。

## 7. 停止或上报条件

- T0.4 发现无法做到工具集精确隔离：暂停 P1，先评估改用 SDK 自建启动器（`createAgentSession` 加自定义 ResourceLoader）。
- E1 没有达到通过线：说明卸载本身价值不足，停止 P4 之后的阶段，回头复盘任务粒度。
- 任何需要修改用户全局 `~/.pi/agent` 或外部工作区的步骤，都必须先征得用户同意。

## 8. 下一步（P0，可回退的小步）

写 `probes/t0-4-tool-isolation.mjs`：用 SDK 在隔离 agentDir 中按一份手写 manifest 加载资源，打印实际的工具、skill 和上下文文件，并和 manifest 比较。不调用 LLM，结果只有 red 或 green。
