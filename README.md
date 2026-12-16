# pi-loadouts

[![tests](https://github.com/kanuba0814/pi-loadouts/actions/workflows/test.yml/badge.svg)](https://github.com/kanuba0814/pi-loadouts/actions/workflows/test.yml)

Claude Code 委派子代理用的 harness。命令是 `pl`。

子代理跑在 [pi coding agent](https://github.com/earendil-works/pi) 上，用更便宜的模型。每种子代理的配置（模型、工具、提示词、预算、写权限）存成一个 git 分支，叫 loadout。`pl run` 把这个分支解出成只读快照，在一个隔离目录里启动 pi，跑完把不超过 2 KB 的摘要交还 Claude。

代码由 Claude Code 实现。设计、规则和验收标准是我定的：哪些事由 harness 自己核对，哪些只信子代理的自述。

## 它管什么

| 环节 | 做法 |
|---|---|
| 配置版本 | 每个 loadout 是一个孤立分支 `loadout/<角色>/<变体>`。运行时用 `git archive` 解出到 `~/.cache/pi-loadouts/snap/<sha>/`，文件设为只读；运行记录里写明用的是哪个 commit |
| 凭据 | 每次运行新建 agentDir，只复制本次允许的服务商的 API key。OAuth 凭据一律拒绝。`config/providers.json` 给每个服务商定 free / explicit / deny；`restrictModels` 打开时，本次的 models.json 里只有白名单模型，点名其他模型在启动前就报错。子进程仍继承父进程的环境变量，见“已知问题” |
| 工具 | 工具从预先扫描好的目录（`catalog/tools.json`）里选，`--tools` 是严格白名单。用户全局的 pi 扩展和 skill 不加载；`context: none` 时不读上下文文件，`context: project` 时按 pi 的规则从 cwd 向上读 AGENTS.md |
| guard | `extensions/guard.ts` 每次都加载：拦截写到 cwd 以外的文件、`git push`、`git reset --hard`、`sudo`、`systemctl start/stop`，并执行工具调用次数预算。每次拦截写进 guard.jsonl，不从模型输出里猜。**它不是沙箱**，不可信的任务仍要进容器 |
| 装配自检 | `pl doctor` 用真实运行的同一套参数启动 pi，在第一次调用模型之前退出，把实际装进去的工具、skill、上下文文件和系统提示长度打出来，与 loadout 声明对比，超预算算 FAIL |
| 写代码的子代理 | `--new-worktree` 给每次运行开一个独立 worktree 和分支。`--verify` 的命令由 harness 在子代理结束后自己跑，子代理说“通过”不算数。它报告的 changed_files 和 `git status` 实际看到的改动对不上时，会打出警告 |
| 结果 | `ok` 只在结果合同完整（status、summary、evidence、changed_files、open_issues 齐全且类型正确，声称 done 时至少一条 evidence）且每条 `--verify` 都通过时出现。交还 Claude 的摘要按 UTF-8 字节截断到 2 KB 以内，完整内容在 record.json；其余是 `reported_blocked`、`reported_partial`、`verify_failed`、`contract_violation`、`budget_exceeded`、`timeout` 等。pl 从不合并、不推送 |

## 现有 loadout

| 分支 | 用途 | 写权限 |
|---|---|---|
| `loadout/scout/luna-readonly` | 只读查代码，每个结论附 path:line | 无 |
| `loadout/research/web-luna` | 小范围网页查证，每条事实附 URL | 无 |
| `loadout/research/deep-luna` | 多来源调研，未核实的标 unverified | 无 |
| `loadout/worker/terra-ledger` | 单写者实现：先列验收清单，再改；结束时逐条对账 | 仅 worktree |
| `loadout/agent/general-sol` | 通用子代理，可查网页、跑命令、改代码 | 仅 worktree |

## 用法

```sh
bin/pl models                    # 可用模型、策略和健康状态
bin/pl list                      # loadout 分支（刚 clone 的仓库也能找到 origin/loadout/*）
bin/pl doctor --all              # 核对每个 loadout 的装配结果，不调用模型
bin/pl run scout/luna-readonly --cwd REPO --task "..."
bin/pl run worker/terra-ledger --new-worktree REPO --task-file task.md --verify "npm test"
npm test                         # 单元测试
```

`claude/skills/pi-loadout/` 是给 Claude Code 的 skill：什么时候委派、任务怎么写、结果怎么读。

## 验证情况

- 23 个单元测试（`node --test`），覆盖服务商策略和模型白名单、启动参数隔离（guard 总在最先加载）、事件汇总和结果合同解析、状态判定（`--verify` 失败或结果合同不完整时不会报 ok）、摘要的 2 KB 上限、刚 clone 的仓库能找到远端 loadout 分支、doctor 的各类 FAIL/WARN、worktree 判断和 git 实际观察到的改动。guard 本身的拦截逻辑没有单独的测试。测试不调用模型，也不需要装 pi，CI 在 Node 24 上运行。
- `pl run` 和 `pl doctor` 需要本机装有 pi（按 0.86 版开发）和配置好的 `~/.pi/agent`。`test/fixtures/` 里有两次真实运行的事件样本；日常运行记录没有公开，所以这里不写任何效果数字，也没有和直接用 Claude 做过成本对照。
- 计划、已查证的 pi 行为和实验设计见 `docs/PLAN.md`（中文）。

## 已知问题

- guard 用正则匹配 bash 命令，换个写法就能绕过。它只用来防止子代理误操作，挡不住恶意任务。
- pi 子进程继承父进程的全部环境变量。环境变量里的密钥对子代理可见，凭据隔离只管 agentDir 里的文件。
- `catalog/tools.json` 是在我机器上扫描生成的，路径和已安装包都是那台机器的。换机器先跑 `bin/pl catalog --refresh`。
- `config/providers.json` 里的服务商名对应我自己的 pi 配置，别人使用时要换成自己的。

## 许可

MIT
