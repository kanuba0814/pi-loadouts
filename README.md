# pi-loadouts

由 Claude 组装、以 git 分支管理的 pi 启动配置（loadout），作为 Claude Code 的外挂专用 worker / subagent。

- `main` / `exp/*`：harness（`bin/pl`、provider 策略、预制工具目录、guard、测试）。
- `loadout/<role>/<variant>`：孤立分支，每个分支是一份自包含的 pi 配置（`loadout.json` + `APPEND_SYSTEM.md` + 可选的 extensions/skills/prompts）。
- 计划与进展：`docs/PLAN.md`。

```sh
bin/pl models                        # 可用模型及其策略（free / explicit / deny）和健康状态
bin/pl catalog [--refresh]           # 预制工具列表：内置工具 + 已安装 pi 包
bin/pl list                          # loadout 分支
bin/pl run scout/luna-readonly --cwd REPO --task "..."
bin/pl run --tools read,ls,my_tool --ext ./my_tool.ts --model gpt-team/gpt-5.6-terra:low --task "..."
bin/pl doctor --all                   # 用真实 run 的 argv 启动 pi，在调用模型前退出，核对装配结果
npm test                             # 单元测试，不调用 LLM
```

每次运行都在 `~/.cache/pi-loadouts/runs/<id>/` 下生成独立的 agentDir（只含允许的 API-key 凭据）、events.jsonl、guard.jsonl 和 record.json。stdout 只输出不超过 2KB 的摘要。guard 不是沙箱，不可信任务仍要进容器。
