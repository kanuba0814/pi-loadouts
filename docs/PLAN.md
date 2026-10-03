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
  "model": "gpt-team/gpt-6.1-sol", "thinking": "medium",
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
| T0.4 | 隔离 + `--no-*` 之后，工具集**恰好**等于 manifest，没有漏进 `bg_start`、fff、ssh 等全局工具 | 部分验证：真实运行里只出现了声明过的工具；精确比对留给 `pl doctor` 做 |
| T0.5 | 并发跑两个 run，session、锁和缓存互不冲突 | ✅ 5 个 run 并发，互不干扰（2026-09-28） |
| T0.6 | OAuth provider 在隔离目录中刷新 token，是否会和全局 pi 竞争（F11） | ✅ 从源头规避：策略里 openai-codex 设为 deny；`materializeCredentials` 拒绝复制任何 OAuth 凭据 |
| T0.7 | json 事件流里的 usage 和成本能否稳定累加；`agent_settled` 能否作为结束判据 | ✅ 单元测试用真实事件流做 fixture |
| T0.8 | `--tools` 白名单中包含扩展工具名时能否正确生效 | ✅ `web_search`（预制包）和 `line_stats`（现写）都生效 |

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

## 7.5 进展（2026-09-28，P0 完成，P1 最小版可用）

**模型策略**（`config/providers.json`，`pl models`）

| 策略 | provider | 说明 |
|------|----------|------|
| free | gpt-team | 仅限 gpt-6 系列（`restrictModels`）：默认 `gpt-6-luna`；`gpt-6.1-sol` 做实施和判断。以下为 gpt-5.6 时期实测：实测 luna 一次 scout 约 $0.003–0.008，terra 一次约 $0.027 |
| free | ninfer-tailscale / qwen3.8-27b-ninfer | 运行前做健康检查。**当前宕机**：`ninfer.service` 于 09-22 正常退出（status 0），处于 inactive；harness 不会自行启动它。prefill 约 76 tok/s，只适合小上下文任务（`context:none`、少量工具） |
| explicit | deepseek、openrouter、kimi-coding、4router-*、volcengine-* 等 | 必须在 `--model` 或 loadout 中点名才会使用。volcengine-coding-plan 订阅已过期（400 InvalidSubscription） |
| deny | openai-codex | 留给用户的 OAuth 订阅，永不进入 run 的 auth.json |

**预制工具列表**（`catalog/tools.json`，`pl catalog [--refresh]`）：用 SDK 无 LLM 地扫描 8 个内置工具和已安装包里的 30+ 个工具，并按 `config/tool-risk.json` 标注风险类别（read/write/exec/network/orchestration/interactive/unreviewed）。manifest 或 `--tools` 中写到的工具名会自动映射到提供它的包目录，再用 `-e` 加载。

**现写工具和指定模型**：`pl run --ext ./my_tool.ts --add-tool my_tool --model provider/id[:thinking]`。record 会记录现写扩展的 sha256 和模型覆盖情况；模型在运行前按隔离环境的 `--list-models` 校验，找不到时列出可用 id。

**真实运行验收**（5 个并发 run，全部为真实 LLM 调用）

| 用例 | 结果 |
|------|------|
| scout/luna-readonly 读代码并定位 | ok，40s，$0.004，引用的 path:line 正确 |
| 现写 `line_stats` 工具 + 换用 terra | ok，37s，$0.027，确实调用了现写工具 |
| research/web-luna 使用预制 web_search 和 fetch_content | ok，40s，$0.008，查到 npm 最新版本是 0.87.1（本机为 0.86.0） |
| guard 负例：写 cwd 以外的路径、`git push` | 两者都被拦截（guard.jsonl 记录 2 条），cwd 内的写入成功，/tmp 下没有生成文件 |
| 工具调用预算为 2 | `budget_exceeded` |
| openai-codex / qwen / 错误的模型 id | 分别报 denied、unhealthy、not available 并列出可用 id，都没有发起 LLM 调用 |

**新发现的事实**
- F14：隔离的 agentDir 缺少 `bin/`（fd、rg）时，内置 `find` 会报 "fd is not available"。现在把全局 `~/.pi/agent/bin` 软链进去。
- F15：SDK 的 `createAgentSession({tools:[…]})` 会让 `getAllTools()` 只返回白名单里的工具。扫描目录时不能传 `tools`。
- F16：**不能靠模型可见文本判断 guard 是否拦截过**。scout 读到 `run.mjs` 里的 "pl guard:" 字符串，导致误判为 budget_exceeded。现在改为 guard 写旁路日志 `guard.jsonl`。
- F17：`pi-mcp-extension` 和 `cc-my-pi` 的工具是在运行期或以覆盖内置工具的方式注册的；目录里把后者标成 `overridesBuiltin`，不参与自动映射。

### pl doctor（2026-09-29，完成 T0.4 / T2）

设计：doctor 不另做 SDK 模拟，而是调用 `prepare()`，生成与 `pl run` **完全相同的 argv 和 env**，只在末尾额外加载 `extensions/doctor-probe.ts`。probe 在 `before_agent_start` 中导出实际激活的工具、全部工具的来源、上下文文件、skill、模型、thinking、系统提示和工具 schema 的大小，然后 `process.exit(0)`，不发起任何 provider 请求（输出里出现 assistant `message_end` 即判 FAIL）。每份 loadout 检查约 0.6 秒。

检查项：扩展加载、工具集精确相等、请求的工具都已注册、工具风险与策略冲突、内置工具被覆盖、上下文隔离、skill 必须来自快照、模型和 thinking、系统提示加工具 schema 的 token 估算（可设 `budget.maxSystemPromptTokens`；ninfer 还会给出 prefill 秒数估算）。用法：`pl doctor LOADOUT | --dir <worktree> | --all`，可附加 run 的临时选项（`--tools/--ext/--model/--context`）。

负例矩阵（全部由真实 `pi` 进程验证）：

| 用例 | 结果 |
|------|------|
| 不存在的工具 | FAIL exact tool set |
| `ask_user_question` | FAIL：非 UI 模式下该工具不会注册，且属于 interactive 风险 |
| read-only loadout 加上 `write` | FAIL tool risk |
| 语法错误的现写扩展 | FAIL probe（pi 启动时就报 ParseError） |
| openai-codex | FAIL prepare（denied） |
| manifest 引用不存在的 skill | FAIL manifest |
| `context=project`，cwd 在 pi-func 下 | WARN：加载了上层的 `~/pi-func/AGENTS.md`（F9 得到实证） |
| `subagent`（修复前） | **FAIL skill isolation：pi-subagents 自带的 skill 漏了进来** |
| cc-my-pi 的 Task 工具 | WARN：内置 `read` 被 cc-my-pi 覆盖 |

- F18：`-e <包目录>` 按包规则加载，会把包里的 `skills/` 和 `prompts/` 一起带进来，`--no-skills` 挡不住（pi-subagents、pi-agent-teams 都受影响）。修复方法：catalog 记录每个工具的注册文件 `extPath`，run 只 `-e` 这个入口文件。修复后 `subagent` 的检查结果为 `skills: none`。
- F19：`subagent` 工具的 schema 单独就有约 18k 字符（约 4.6k token），编排类工具对小模型或慢模型代价很高。
- F20：`rpiv-ask-user-question` 在 `!ctx.hasUI` 时会自行移除工具，所以在 `-p` 模式下该工具必然缺失。doctor 的“请求了但从未注册”检查能捕捉这类条件注册。

### worker/terra-ledger 与 Claude Code 接入（2026-09-29，P3 与 P4 最小版）

**worker loadout**：移植自 `system-overrides/worker.md`（原检查脚本 `check-terra-worker-prompt.sh` 通过）。改动：没有 `contact_supervisor`，遇到矛盾时以 `blocked` 结束并在 open_issues 中写明；结果块多带一个 `acceptance[]`；不提交改动，由 Claude 审查后合并。

**harness 新增功能**
- `--new-worktree REPO`：每次运行新建一个 worktree，分支为 `pl/<runId>`。`policy.requireWorktree` 下，cwd 不是 linked worktree 或者 worktree 不干净，就拒绝运行。
- `--verify CMD`：pi 退出后由 pl 自己执行验收命令。验收只拦截“声称 done”的结果（`verify_failed`）；blocked 或 partial 的结果保持原状态，只记录验收输出。判定逻辑抽成纯函数 `decideStatus`，有单元测试覆盖。
- `observed`：用 `git status -z` 得到实际改动，与结果中的 changed_files 不一致时给出警告，worker 自己提交了 commit 也给出警告。
- 信号处理：pl 收到 SIGTERM/INT/HUP 时，会结束 pi 进程组，并照常写 `record.json`，状态为 `interrupted`。已实测没有孤儿进程。

**真实验收**（fixture `minicalc`，隐藏验收测试放在 worktree 外，worker 看不到）

| 用例 | 结果 |
|------|------|
| A：修 bug，新增 `s` 单位，非法输入抛 RangeError，label 调用方不受影响 | ok，232s，$0.066，16 次工具调用；pl 独立执行 `npm test` 和隐藏验收，均通过。worker 顺手修了 fixture 里 Node 24 不兼容的 `node --test test/`，并在报告里说明 |
| B：binding decision（毫秒）与 AGENTS.md 及调用方（秒）矛盾 | worker 正确判为 **blocked**，给出 4 条 path:line 证据，改动为 0。发现 pl 的缺陷：基线就红的 verify 把状态覆盖成了 verify_failed，已修正为保持 `reported_blocked` |

单元测试捕获的真实缺陷：`gitIn()` 会 trim 输出，吃掉 `git status` 第一行开头的空格，导致 `a.txt` 被识别成 `.txt`。已改用 `-z` 解析。

**T5 consumer-seam（真实 `claude -p` 会话，cwd=pi-func，skill 以软链装在 `pi-func/.claude/skills/`）**

| 轮次 | 变量 | 结果 |
|------|------|------|
| T5a | 初版 description | ❌ skill 已加载，但 Claude 选了内置 Explore（haiku）自己读文件，花费 $0.139 的 Claude 额度 |
| T5b | description 改为“委派时优先使用，内置 subagent 只用于 Claude 独有的能力” | 路由正确（Skill → `pl run scout`），但按 skill 的要求放到后台运行，`-p` 会话退出时把 pl 杀掉，没有拿到结果 |
| T5c | skill 改为 scout/research 在前台运行；worker 只有在交互会话里才放后台，headless 模式下前台运行并加 `--max-minutes 9` | ✅ Skill → pl 前台运行 → 仅凭摘要作答，结论正确（行号有 ±1 误差）。花费 $0.088 的 Claude 额度加上约 $0.004 的 gpt-team，用时 83s |

- F21：Claude Code 的内置 Explore/Agent 天然会接住“委派给便宜 agent”这类请求，skill description 必须写明优先级，否则不会被选中。
- F22：headless（`-p`）会话里，后台 Bash 会随会话结束被杀掉，也收不到完成通知；pl 必须能处理信号，skill 也必须区分交互模式和 headless 模式。
- F23：scout 给出的行号有 ±1 误差。需要精确行号时，要求 scout 附上原文片段；这可以作为 scout 提示词的下一个单变量实验。

## 8. 下一步（可回退的小步）

1. ~~`pl doctor`~~ ✅
2. ~~worker/terra-ledger + requireWorktree + verify~~ ✅
3. ~~Claude Code skill `pi-loadout`（pi-func 项目级，T5 通过；已软链到 `~/.claude/skills/`，在 pi-func 内外都只出现一份）~~ ✅
4. E1 基线：用 3–5 个 pi-func 历史调查任务，对比 Claude 自己探索和 pi scout 的主上下文 token 与正确率。
5. `pl eval`：每个 loadout 的 `evals/cases`（把 minicalc 的 A/B 固化为 worker 回归用例），eval 结果写入 git notes。

### 原 P0 下一步（已被上面取代）

写 `probes/t0-4-tool-isolation.mjs`：用 SDK 在隔离 agentDir 中按一份手写 manifest 加载资源，打印实际的工具、skill 和上下文文件，并和 manifest 比较。不调用 LLM，结果只有 red 或 green。
