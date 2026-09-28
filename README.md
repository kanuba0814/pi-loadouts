# pi-loadouts

由 Claude 组装、以 git 分支管理的 pi 启动配置（loadout），作为 Claude Code 的外挂专用 worker / subagent。

- `main`：harness（启动器 `pl`、manifest schema、doctor/eval、安全护栏、积木目录）。
- `loadout/<role>/<variant>`：孤立分支，每个分支是一份自包含的 pi 配置。
- 设计与开发/实验/测试计划见 `exp/claude-assembled-loadouts` 分支的 `docs/PLAN.md`。
