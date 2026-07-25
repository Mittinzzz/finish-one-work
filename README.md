# 完成一件事情

`finish-one-thing` 是一个面向长任务的本地 Agent CLI。它以 Completion Contract 定义完成标准，通过显式状态机、角色权限、证据和检查点控制循环执行。

当前实现阶段：M0 架构骨架。已包含 CLI、配置、日志、SQLite migration、Task Repository、Task 状态机、四个 MVP Role 及 RoleSelection Policy。模型调用和真实执行循环将在 M1、M2 实现。

## 环境

- Node.js 22 或更高版本
- npm
- Git

```bash
npm install
npm run build
npm test
npm run lint
npm run typecheck
```

## 使用

```bash
npm run build
node dist/cli/index.js --help
node dist/cli/index.js init .
node dist/cli/index.js task create \
  --title "修复失败测试" \
  --objective "修复 auth 模块失败测试" \
  --verify-command "npm test -- auth"
node dist/cli/index.js task list
node dist/cli/index.js roles
```

也可以在项目内创建 npm 链接后直接使用：

```bash
npm link
finish --help
```

运行数据默认保存在目标 Git 工作区的 `.finish/finish.db`，该目录不应提交。MVP 不允许在非 Git 目录创建写任务。

## 目录

- `src/cli`：命令解析与终端输出
- `src/core`：Task、状态机和路由契约
- `src/agent/roles`：版本化 Role Definition 与注册表
- `src/policy`：工作区和 RoleSelection 策略
- `src/storage`：SQLite、migration 与 Repository
- `migrations`：版本控制中的 SQL migration
- `tests`：单元与集成测试

完整设计与里程碑见 `LOOP_AGENT_DESIGN.md`。
