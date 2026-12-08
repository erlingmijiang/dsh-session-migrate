# 会话跨工作区迁移

## 解决什么问题

DSH 的会话归属不是独立字段：它由会话日志 header 里的 `cwd` 决定。

- `Workspace.attachSession()` 会用 `realpath(header.cwd)` 与工作区路径做**严格相等**校验；
- 侧栏的会话投影也按同一规则过滤，cwd 不匹配的会话直接不显示；
- 会话日志又按 `--<规范化 cwd>--` 分桶存放在 `~/.dsh/sessions/` 下。

所以「只把会话目录挪到别的桶」或「只改注册表」都会产生孤儿会话：文件还在，侧栏里没有。本插件把三件事一次做对：改写 header 的 `cwd`、搬迁日志到目标桶、同步工作区成员关系。

## 用法

1. 侧栏会话行「更多」菜单 → **移动到工作区…** → 选目标工作区 → 移动。
2. Agent 可用工具 `session_migrate`：
   - `action: "workspaces"` 列出工作区；
   - `action: "scan"` 扫描全部会话归属（已登记 / 漂移 / 孤儿）；
   - `action: "move"` 传 `sessionId` + `targetWorkspaceId` 迁移；
   - `action: "repair"` 把 cwd 已经指向某工作区、但没登记的会话重新登记。
3. 浏览器半区与工具共用宿主实现，数据面是同源路由 `POST /__dsh-session-migrate/api`。

## 迁移做了什么

1. 把会话目录备份到 `~/.dsh/backups/session-migrate/<时间戳>/`；
2. 在目标桶写出新日志——只重写首个 zstd 帧（header 里的 cwd），首帧之后的所有字节原样复制；
3. 把源日志改名为 `.migrating.bak`，避免同一会话 id 同时命中两个桶（后端会把重复 id 判为损坏）；
4. 重建工作区注册表内存里的 header 索引（等价于重启时做的那次重建），否则它仍拿旧 header 校验；
5. `attachSession` 到目标工作区、从其它工作区 `detachSession`，最后清理源目录；
6. 迁移后复查：`header.cwd` 已是目标路径、目标日志文件存在。

同 cwd 的子代理会话会一起搬走，避免父子会话分居两个桶。

## 「被打开」与「正在运行」的区别

DSH 会把**打开过的**会话一直留在内存里并持有写句柄（`SessionAlreadyOwnedError`），即使它完全空闲、没有子智能体在跑。所以判断"能不能迁"不能只看 `agents.get(id)` 是否存在：

- 普通迁移：被打开就拒绝，并说明这是写句柄而不是运行中；
- 强制迁移（`force: true`，界面默认启用）：先确认它的真实状态（`agent.status` / `agent.phase`）。若在跑，先走 DSH 自己的停止通道 `archiveSession(stopActivity: true)`（停回合、子代理、后台任务、定时提醒），再按迁移前的状态恢复归档与置顶；然后在内存里把活会话的 header 换成新 cwd（否则注册表校验读到的还是旧值），最后写盘、搬桶、`attach/detach`。

强制迁移后，当前进程里仍留着那份旧的打开态（文件句柄指向保留的 `.migrating.bak`）。**关闭该标签页并重启 DSH**，再从新工作区打开，才是迁移后的完整历史。留下的 `.migrating.bak` 用 `cleanup` 动作清理（活会话会被跳过，重启后再清）。

## 分裂日志（`duplicate JSONL session id`）

强制迁移一个**仍被 DSH 打开着**的会话后，旧会话的写入端还会按旧路径在旧桶里新建一个**没有 header 的续写文件**（seq 从迁移点继续），于是同一个 id 出现在两个桶里，DSH 读取时直接报：

```
duplicate JSONL session id "session-…" appears in multiple project directories
```

这不是数据损坏，而是日志被拆成了两段：规范日志（有 header，止于 seq N）+ 续写文件（seq N+1 起）。`repair-split` 会：

1. 扫出所有「首行不是 session header」的 generation 文件；
2. 用同名目录的 id 找到另一桶里的规范日志；
3. 严格校验帧结构完整、`续写首 seq === 规范末 seq + 1`；
4. 备份两份 → 把续写帧原样接到规范日志末尾 → 续写文件改名为 `.split-tail.bak`；
5. 校验不过一律只报告，不动数据。

插件加载 8 秒后会自动跑一次（仍被打开的会话跳过），也可以在界面/工具里手动 `repair-split`（支持 `dryRun`）。

**预防**：强制迁移完成后立刻关闭那个旧标签页。继续在里面聊天才会产生续写文件；`cleanup` 会把只剩 `.migrating.bak` / `.split-tail.bak` 的目录清掉。

## 成员关系校正（reconcile）

`workspace.sessionIds` 是**按 cwd 过滤后的投影**：迁移后源工作区里看不到该会话，但持久记录里还在。早期版本用这个投影判断"有没有"就漏掉了摘除，导致同一会话同时挂在两个工作区名册里（启动校验会判定注册表不一致）。现在迁移对所有其它工作区**无条件** `detachSession`（写链内部按原始记录判断，无该 id 时是空操作）；`reconcile` 动作可对任意会话按磁盘 header 的 cwd 做一次兜底校正：只让 cwd 指向的那个工作区持有它，且只对根会话登记。

## 限制

- 已注册工作区才能作为目标（插件不会替你新建工作区）。
- 迁移会改变会话后续对话的工作目录；历史事件里记录的旧绝对路径不会被改写。
- 归档与置顶集合是全局的会话 id 数组，迁移不读写它们，因此归档状态保持不变。
- 依赖工作区注册表内部的两个方法（`listStoredHeaders` / `replaceHeaderIndex`）做索引重建；DSH 若改名，插件会明确报错并提示重启后再同步。

## 回滚

备份目录里保留了迁移前的完整会话目录（按 `--<原桶名>--/<会话 id>/` 组织）。回滚步骤：

1. 结束 DSH 里的相关对话；
2. 删除目标桶里的会话目录；
3. 把备份目录复制回原桶，并把 `session.v4.jsonl.zstd.migrating.bak` 改回 `session.v4.jsonl.zstd`；
4. 重启 DSH（注册表启动时会按磁盘重建 header 索引）。

## 自测

```
node scripts/selftest.mjs <任意一个真实会话日志路径>
```

自测只在临时副本上验证：桶名编码与 DSH 一致、首帧改写后 cwd 正确、其余帧逐字节不变、全部帧可解压、除 cwd 外解压内容完全一致。

## 实测记录（2026-11-28，desktop profile，DSH 运行中热加载）

| 场景 | 结果 |
| --- | --- |
| `session-76a465cf…`（`AgentWorspace\sis-proj`，339 B）→ AgentWorspace | 归属写入 AgentWorspace 第 0 位；header cwd 已改写；旧桶 `sis-proj` 清空；DSH 读取器读出 3 条事件 |
| `session-4f84d80b…`（已归档，254 KB）→ AgentWorspace | 仍留在全局归档集合中；DSH 读取器读出 5 条事件；备份目录已生成 |
| 迁移会话自身（运行中） | 被拒绝：`会话仍有活动占用 … :agent, :session`，磁盘零改动 |
| 重复迁移 / 目标工作区不存在 | 分别报「会话已经属于该工作区」「目标工作区不存在」，无重复目录 |
| 扫描 676 个会话 | 30 已登记 / 294 子代理 / 345 内部 / 7 孤儿根会话（分布在 4 个未注册桶） |

未覆盖：
- 客户端菜单与对话框在真实页面里的渲染（本机 Web 入口需要 `dsh web` 的启动令牌，无头浏览器拿不到），需在应用窗口里目视确认；
- `repair` 动作（当前环境没有「cwd 指向已注册工作区但未登记」的漂移会话，无法构造真实用例）。

## 实测记录（2026-11-29：强制迁移被打开的会话）

场景：把 `session-50ea0b93`（`AgentWorspace`）迁到 `local-plugin`，首次被报"仍有活动占用"。

| 检查 | 结果 |
| --- | --- |
| `probe` | `liveAgent` 存在、`phase` 为 idle、`writeClaim: held (SessionAlreadyOwnedError)` —— 只是被打开着 |
| 强制迁移 | `forced: true`、`stopped: []`（说明它确实空闲，没有可停的工作）、`verified: true` |
| 归属 | 只在 `local-plugin` 名册第 0 位；`reconcile` 后全局无重复登记 |
| 文件 | 新桶 `--D-.dsh-local-plugin--/session-50ea0b93…/`，header cwd 已改；DSH 读取器读出 5 条事件（1.09 MB） |
| 归档 | 迁移前未归档，迁移后仍未归档 |
| 连带 | 同 cwd 的子会话 `mnemon-run-v1-78ab82a8…` 随迁 |
| 残壳清理 | `cleanup` 删除已无活会话的子会话目录，跳过仍被打开的源目录 |

修过的两个 bug：① 源工作区成员记录漏摘（见「成员关系校正」）；② 工具返回值里的 `undefined` 字段导致 `invalid output`。

## 实测记录（2026-11-30：分裂日志修复）

| 项 | 数据 |
| --- | --- |
| `session-3928fe84` | 规范日志 4386 行（seq 0..4384）+ 无头续写 2471 行（4385..6855）→ 合并为 6857 行 / 6.99 MB |
| `session-50ea0b93` | 规范日志 seq 0..1077 + 续写 1 条（1078）→ 已合并 |
| 校验 | seq 严格连续、帧结构完整、`writeClaim: free`、DSH 读取器可读 |
| 全库扫描 | 709 个有日志的会话，跨桶重复 id 0 个 |
| 备份 | `backups/session-migrate/<时间戳>-split-repair/`（含合并前的两份原文件） |
