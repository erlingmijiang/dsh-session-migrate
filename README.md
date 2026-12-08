[以下内容由deepseek harness编写]

# dsh-session-migrate

把 DSH 会话迁移到另一个工作区：改写会话 header 的 `cwd`、搬迁会话日志到目标桶、同步工作区成员关系；同一套能力还提供「未登记（孤儿）会话」的扫描与归属修复。

## 为什么需要它

DSH 里会话归属不是独立字段，而是由日志 header 的 `cwd` 硬校验出来的：

- `Workspace.attachSession()` 要求 `realpath(header.cwd)` 与工作区路径严格相等；
- 会话日志按 `--<规范化 cwd>--` 分桶存放在 `~/.dsh/sessions/` 下；
- 侧栏投影按同一规则过滤，cwd 不匹配的会话不显示。

因此手工「挪目录」或「改注册表」都会得到孤儿会话：文件在、侧栏里没有。本插件一次做对三件事。

## 用法

- 侧栏会话行「更多」菜单 → **移动到工作区…**
- Agent 工具 `session_migrate`（`workspaces` / `scan` / `move` / `repair`）
- 数据面：`POST /__dsh-session-migrate/api`

## 行为与限制

详见 [docs/DETAIL.md](docs/DETAIL.md)，要点：

- 迁移前自动备份到 `~/.dsh/backups/session-migrate/<时间戳>/`；
- 只重写日志首个 zstd 帧（header），其余帧逐字节保留；
- 只迁移空闲会话（仍有活 Agent / 已装载的会话会被拒绝）；
- 归档与置顶是全局会话 id 集合，迁移不改变它们；
- 同 `cwd` 的子代理会话随父会话一起迁移。

## 自测

```
node scripts/selftest.mjs <任意真实会话日志路径>
```

## 回滚

删除目标桶里的会话目录，把备份目录复制回原桶、`.migrating.bak` 改回原文件名，重启 DSH。
