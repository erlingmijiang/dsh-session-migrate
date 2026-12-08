/**
 * dsh-session-migrate —— 会话跨工作区迁移的宿主半区。
 *
 * 为什么必须动会话文件：工作区归属不是独立字段，而是由「会话 header 的 cwd」硬校验出来的。
 * `Workspace.attachSession()` 要求 `realpath(header.cwd)` 与工作区路径严格相等，
 * 会话实体又按 `--<规范化 cwd>--` 分桶存放在 `~/.dsh/sessions/` 下，
 * 所以迁移 = 重写 header.cwd + 搬会话目录 + 同步注册表成员关系，缺一不可。
 *
 * 迁移一个会话分五步（任一步失败都会带上备份路径中止）：
 *   1. 备份会话目录到 ~/.dsh/backups/session-migrate/<时间戳>/；
 *   2. 在目标工作区的桶目录里写入新日志（仅重写首个 zstd 帧里的 cwd，其余帧字节原样保留）；
 *   3. 把源目录里的日志改名为 .migrating.bak，避免同一 id 同时出现在两个桶里；
 *   4. 刷新工作区注册表的 header 索引（等价于重启时做的重建），否则它还会拿旧 header 校验；
 *   5. target.attachSession() + source.detachSession()，最后清理源目录。
 *
 * 数据面：同源 JSON 路由 POST /__dsh-session-migrate/api，供设置页/菜单的浏览器半区调用。
 * 同一套操作另外通过 `session_migrate` 工具暴露给 Agent，两边共用下列实现。
 */
import { promises as fs } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { homedir } from 'node:os'
import {
  buildMigratedLog, decodeFrame, firstFrameEnd, frameRanges, projectKey, readHeaderOnly, writeDurable,
} from './lib/session-log.js'

const API_ROUTE = '/__dsh-session-migrate/api'
const HEADER_FILE_PATTERN = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/

export const name = 'dsh-session-migrate'
export const inject = ['sessionPersistence', 'workspaceRegistry']

export function apply(ctx) {
  const registry = ctx.workspaceRegistry
  const persistence = ctx.sessionPersistence

  function resolveDshHome() {
    const fromEnv = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : undefined
    return fromEnv ?? join(homedir(), '.dsh')
  }

  /** 从会话日志的绝对路径反推 sessions 根目录（root/--桶--/<会话>/<日志>）。 */
  function storageRootFrom(locationPath) {
    return dirname(dirname(dirname(locationPath)))
  }

  // ── 会话观测 ────────────────────────────────────────────────────────────

  function locationOf(snapshot) {
    const path = snapshot?.location?.path
    return typeof path === 'string' && path !== '' ? path : undefined
  }

  /** 全部已落盘会话的轻量视图（header + 物理位置），扫描与血缘判定共用。 */
  async function listStoredSessions() {
    const snapshots = await persistence.list()
    const sessions = []
    for (const snapshot of snapshots) {
      const path = locationOf(snapshot)
      if (path === undefined) continue
      const header = snapshot.header
      sessions.push({
        id: header.id,
        header,
        path,
        dir: dirname(path),
        bucket: dirname(dirname(path)),
        root: storageRootFrom(path),
        sizeBytes: snapshot.sizeBytes,
      })
    }
    return sessions
  }

  /** 找出某会话的全部后代会话（subagent 血缘），按 parentSession 递归。 */
  function descendantsOf(rootId, sessions) {
    const byParent = new Map()
    for (const session of sessions) {
      const parent = session.header.parentSession
      if (typeof parent !== 'string' || parent === '') continue
      const list = byParent.get(parent) ?? []
      list.push(session)
      byParent.set(parent, list)
    }
    const out = []
    const queue = [rootId]
    const seen = new Set(queue)
    while (queue.length > 0) {
      const id = queue.shift()
      for (const child of byParent.get(id) ?? []) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        out.push(child)
        queue.push(child.id)
      }
    }
    return out
  }

  function getTitle(header) {
    try {
      const cache = ctx.get('sessionProjectionCache')
      const snapshot = cache?.cachedSnapshot?.(header, new Set(['title']))
      const title = snapshot?.title
      if (typeof title === 'string' && title.trim() !== '') return title
    } catch {
      // 投影缓存不可用时只是没有标题，不影响迁移判定
    }
    return ''
  }

  /** 活 Agent 的真实状态：running（回合进行中）/ idle（只是被打开着）/ absent。 */
  function agentStatus(agent) {
    if (agent === undefined || agent === null) return 'absent'
    if (typeof agent.status === 'string' && agent.status !== '') return agent.status
    const kind = agent.phase?.kind
    return typeof kind === 'string' ? kind : 'unknown'
  }

  /**
   * 把内存里活会话的 header 换成迁移后的 cwd。
   * 注册表读 header 时优先取活会话（readSessionHeader），不做这一步的话
   * attachSession 会一直拿旧 cwd 校验并失败。
   */
  function adoptLiveHeader(session, targetCwd) {
    try {
      if (session?.header === undefined) return false
      if (session.header.cwd === targetCwd) return true
      const next = { ...session.header, cwd: targetCwd }
      Object.defineProperty(session, 'header', {
        value: next, configurable: true, writable: true, enumerable: true,
      })
      return session.header?.cwd === targetCwd
    } catch {
      return false
    }
  }

  /**
   * 刷新工作区注册表内存里的 header 索引。
   * 注册表不会在会话文件变化后自动重读 header，而 attachSession 用旧 header 校验 cwd 会必然失败；
   * 这里调用它在启动时用的同一套重建逻辑（TS private 但运行期存在），失败时给出可操作的提示。
   */
  async function refreshRegistryHeaderIndex() {
    const listHeaders = registry.listStoredHeaders
    const replace = registry.replaceHeaderIndex
    if (typeof replace === 'function' && typeof listHeaders === 'function') {
      await replace.call(registry, await listHeaders.call(registry))
      return 'full-reindex'
    }
    throw new Error('当前 DSH 版本没有可用的 header 索引重建接口：请重启 DSH 后由本插件完成成员关系同步')
  }

  // ── 操作实现 ────────────────────────────────────────────────────────────

  function describeWorkspaces() {
    return registry.list().map((workspace) => ({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessionIds: [...workspace.sessionIds],
      sessionCount: workspace.sessionIds.length,
    }))
  }

  /**
   * 会话在注册表里的角色：只有根会话才该占据工作区成员位。
   * 子代理会话（header.origin=subagent 或带 parentSession）与 mnemon 内部运行的会话
   * 本来就不登记，扫描时不能算成「孤儿」，否则报告会被几百条噪声淹没。
   */
  function classifySession(session, owner, cwdWorkspace) {
    if (/^mnemon-/.test(session.id)) return 'auxiliary'
    const header = session.header
    if (typeof header.parentSession === 'string' && header.parentSession !== '') return 'child'
    if (header.origin === 'subagent' && owner === undefined) return 'child'
    if (owner !== undefined) return 'accounted'
    return cwdWorkspace !== undefined ? 'drifted' : 'orphan'
  }

  /** 扫描：磁盘上每个会话 vs 注册表成员关系；按桶汇总，突出真正需要处理的根会话。 */
  async function scanSessions() {
    const workspaces = registry.list()
    const archived = new Set(registry.archivedSessionIds ?? [])
    const sessions = await listStoredSessions()
    const byPath = new Map(workspaces.map((workspace) => [normalize(workspace.path), workspace]))
    const accounted = new Map()
    for (const workspace of workspaces) {
      for (const id of workspace.sessionIds) accounted.set(id, workspace.id)
    }
    const rows = []
    const bucketMap = new Map()
    for (const session of sessions) {
      const cwd = typeof session.header.cwd === 'string' ? session.header.cwd : ''
      const cwdWorkspace = cwd === '' ? undefined : byPath.get(normalize(cwd))
      const owner = accounted.get(session.id)
      const expectedBucket = cwd === '' ? undefined : projectKey(cwd)
      const bucketMatches = expectedBucket === basename(session.bucket)
      const state = classifySession(session, owner, cwdWorkspace)
      const row = {
        id: session.id,
        title: getTitle(session.header),
        cwd,
        bucket: basename(session.bucket),
        bucketPath: session.bucket,
        bucketMatches,
        workspaceId: owner ?? null,
        cwdWorkspaceId: cwdWorkspace?.id ?? null,
        archived: archived.has(session.id),
        sizeBytes: session.sizeBytes ?? null,
        origin: typeof session.header.origin === 'string' ? session.header.origin : null,
        parentSession: typeof session.header.parentSession === 'string' ? session.header.parentSession : null,
        createdAt: typeof session.header.createdAt === 'number' ? new Date(session.header.createdAt).toISOString() : null,
        state,
        suggestion: state === 'accounted'
          ? (bucketMatches ? '无需处理' : 'header 与所在桶不一致，建议先修复再使用')
          : (state === 'drifted'
            ? `cwd 指向已注册工作区「${cwdWorkspace?.title ?? ''}」，可用修复归属重新登记`
            : (state === 'orphan' ? '不在任何已注册工作区：迁移到目标工作区，或先重建原工作区' : '')),
      }
      rows.push(row)
      const key = session.bucket
      let bucket = bucketMap.get(key)
      if (bucket === undefined) {
        bucket = {
          bucket: basename(key),
          path: key,
          cwd,
          workspaceId: cwdWorkspace?.id ?? null,
          total: 0,
          accounted: 0,
          drifted: 0,
          orphan: 0,
          child: 0,
          auxiliary: 0,
          rootSessionIds: [],
        }
        bucketMap.set(key, bucket)
      }
      bucket.total += 1
      bucket[state] += 1
      if (state === 'orphan' || state === 'drifted') bucket.rootSessionIds.push(session.id)
    }
    const buckets = [...bucketMap.values()]
    for (const bucket of buckets) {
      bucket.directoryExists = await pathExists(bucket.path)
      bucket.workspaceExists = bucket.workspaceId !== null
      bucket.verdict = bucket.workspaceExists
        ? (bucket.orphan + bucket.drifted === 0
          ? '已注册工作区，根会话全部在路上'
          : '已注册工作区，但仍有未登记的根会话')
        : (bucket.orphan > 0
          ? '工作区未注册：这些根会话在侧栏不可见'
          : '工作区未注册，但只剩子代理/内部会话')
    }
    buckets.sort((a, b) => (b.orphan + b.drifted) - (a.orphan + a.drifted))
    rows.sort((a, b) => ORDER[a.state] - ORDER[b.state] || a.bucket.localeCompare(b.bucket))
    return {
      workspaces: describeWorkspaces(),
      archivedCount: archived.size,
      buckets,
      sessions: rows,
      summary: {
        total: rows.length,
        accounted: rows.filter(row => row.state === 'accounted').length,
        drifted: rows.filter(row => row.state === 'drifted').length,
        orphan: rows.filter(row => row.state === 'orphan').length,
        child: rows.filter(row => row.state === 'child').length,
        auxiliary: rows.filter(row => row.state === 'auxiliary').length,
      },
    }
  }

  const ORDER = { orphan: 0, drifted: 1, accounted: 2, child: 3, auxiliary: 4 }

  async function pathExists(path) {
    try {
      await fs.access(path)
      return true
    } catch {
      return false
    }
  }

  function normalize(path) {
    return path.replace(/[\\/]+$/, '').toLowerCase()
  }

  /**
   * 迁移一个会话（默认连同同 cwd 的子代理会话）。
   * @param {{sessionId: string, targetWorkspaceId: string, includeLineage?: boolean}} request
   */
  async function migrateSession({ sessionId, targetWorkspaceId, includeLineage = true, force = false }) {
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('缺少 sessionId')
    const target = registry.get(targetWorkspaceId)
    if (target === undefined) throw new Error(`目标工作区不存在：${targetWorkspaceId}`)

    const snapshot = await persistence.stat(sessionId)
    const header = snapshot.header
    const sourceCwd = header.cwd
    if (typeof sourceCwd !== 'string' || sourceCwd === '') throw new Error('该会话 header 没有 cwd，无法迁移')
    if (normalize(sourceCwd) === normalize(target.path)) throw new Error('会话已经属于该工作区')

    const sessions = await listStoredSessions()
    const self = sessions.find(session => session.id === sessionId)
    if (self === undefined) throw new Error('会话尚未落盘（可能刚创建还未写入），无法迁移')

    // 血缘：同一 cwd 的后代会话一起搬走，避免父子分居两个桶。
    const lineage = includeLineage
      ? descendantsOf(sessionId, sessions).filter(child => child.header.cwd === sourceCwd && child.bucket === self.bucket)
      : []
    const moved = [self, ...lineage]

    // 「被打开」≠「正在跑」：DSH 会把打开过的会话一直留在内存里并持有写句柄，
    // 即使它完全空闲。非强制模式只在真的被打开时拒绝；强制模式先把在跑的工作停下来。
    const live = new Map()
    for (const session of moved) {
      const agent = ctx.get('agents')?.get?.(session.id)
      const liveSession = ctx.get('sessions')?.get?.(session.id)
      if (agent !== undefined || liveSession !== undefined) live.set(session.id, { agent, session: liveSession })
    }
    if (live.size > 0 && force !== true) {
      const owners = [...live].map(([id, entry]) => `${id}:${entry.agent === undefined ? 'session' : 'agent'}`)
      throw new Error(
        `会话仍被 DSH 打开着（不是正在运行，但持有写句柄），迁移需要先放开它：${owners.join(', ')}。`
        + '请关闭该会话后重试，或使用强制迁移。',
      )
    }
    const stopped = []
    if (live.size > 0 && force === true) {
      const archived = new Set(registry.archivedSessionIds ?? [])
      const pinned = new Set(registry.pinnedSessionIds ?? [])
      for (const [id, entry] of live) {
        const status = agentStatus(entry.agent)
        if (status === 'idle' || status === 'absent') continue
        // 走 DSH 自己的停止通道：停回合、子代理、后台任务与定时提醒。
        // archiveSession 会顺带清置顶并写入归档集合，这里按迁移前的状态原样恢复。
        const wasArchived = archived.has(id)
        await registry.archiveSession(id, { stopActivity: true })
        if (!wasArchived) await registry.unarchiveSession(id)
        if (pinned.has(id) && !wasArchived) {
          try {
            await registry.pinSession(id)
          } catch (error) {
            stopped.push({ id, status, restoreWarning: `置顶恢复失败：${error?.message ?? error}` })
            continue
          }
        }
        stopped.push({ id, status })
      }
    }

    const targetBucket = join(self.root, projectKey(target.path))
    for (const session of moved) {
      const encId = basename(session.dir)
      const destinationDir = join(targetBucket, encId)
      try {
        await fs.access(destinationDir)
        throw new Error(`目标桶里已存在同 id 的会话目录：${destinationDir}`)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }

    // 1) 备份
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupRoot = join(resolveDshHome(), 'backups', 'session-migrate', stamp)
    const backups = []
    for (const session of moved) {
      const destination = join(backupRoot, basename(session.bucket), basename(session.dir))
      await fs.mkdir(dirname(destination), { recursive: true })
      await fs.cp(session.dir, destination, { recursive: true })
      backups.push(destination)
    }

    // 2) 在目标桶写出改写后的日志
    const written = []
    for (const session of moved) {
      const fileName = basename(session.path)
      if (!HEADER_FILE_PATTERN.test(fileName)) throw new Error(`无法识别的会话日志文件名：${fileName}`)
      const destinationDir = join(targetBucket, basename(session.dir))
      await fs.mkdir(destinationDir, { recursive: true })
      const built = await buildMigratedLog(session.path, target.path)
      const destination = join(destinationDir, fileName)
      await writeDurable(destination, built.buffer)
      written.push({ id: session.id, from: session.path, to: destination, dir: destinationDir, sourceDir: session.dir })
    }

    // 3) 源文件改名，避免同一 id 同时命中两个桶（findLog 会把重复 id 视为损坏）
    const renamed = []
    for (const entry of written) {
      const next = join(entry.sourceDir, `${basename(entry.from)}.migrating.bak`)
      await fs.rename(entry.from, next)
      renamed.push(next)
    }

    // 3.5) 被打开的会话还在内存里：同步它的 header，否则注册表读活会话时拿到的还是旧 cwd
    for (const entry of live.values()) {
      if (entry.session !== undefined) adoptLiveHeader(entry.session, target.path)
      if (entry.agent?.session !== undefined) adoptLiveHeader(entry.agent.session, target.path)
    }

    // 4) 刷新注册表 header 索引
    await refreshRegistryHeaderIndex()

    // 5) 同步成员关系
    // 注意：workspace.sessionIds 是按 cwd 过滤后的投影，迁移后源工作区里看不见它，
    // 但持久记录里仍然有。所以这里对每个其它工作区都无条件 detachSession——
    // 它在写链内部按原始记录判断，没有该 id 时是空操作。
    const detached = []
    for (const workspace of registry.list()) {
      if (workspace.id === target.id) continue
      try {
        await workspace.detachSession(sessionId)
        detached.push(workspace.id)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-session-migrate: 从工作区 ${workspace.id} 摘除 ${sessionId} 失败：${error?.message ?? error}`)
      }
    }
    await target.attachSession(sessionId)

    // 6) 清理源目录。强制迁移且有活会话时保留 .migrating.bak：
    //    进程内那份旧句柄若还写得出东西，会落在这里，便于事后回收而不是静默丢失。
    const cleanup = []
    const retainedSources = []
    for (const entry of written) {
      if (live.size > 0) {
        retainedSources.push(join(entry.sourceDir, `${basename(entry.from)}.migrating.bak`))
        continue
      }
      try {
        await fs.rm(entry.sourceDir, { recursive: true, force: true })
      } catch (error) {
        cleanup.push(`${entry.sourceDir}: ${error?.message ?? error}`)
      }
    }

    // 7) 校验
    const after = await persistence.stat(sessionId)
    const verified = normalize(after.header.cwd ?? '') === normalize(target.path)
      && (await fs.stat(written[0].to)).isFile()

    const result = {
      ok: verified,
      sessionId,
      movedIds: moved.map(session => session.id),
      from: sourceCwd,
      to: target.path,
      workspace: { id: target.id, title: target.title },
      backupDir: backupRoot,
      backups,
      detachedFrom: detached,
      renamedSources: renamed,
      cleanupWarnings: cleanup,
      forced: live.size > 0,
      hotSessions: [...live.keys()],
      stopped,
      retainedSources,
      verified,
    }
    // 工具输出要求可无损 JSON 化，undefined 字段一律不写进去
    if (live.size > 0) {
      result.note = '该会话之前在 DSH 里打开着，已按强制模式迁移。请立刻关闭那个标签页：继续在旧标签页里聊天，事件会被写进旧路径下的无头续写文件（DSH 会报 duplicate JSONL session id）。真发生了用 repair-split 合并，重启后也会自动合并；重启 DSH 再打开才是完整历史。'
    }
    return result
  }

  /**
   * 识别并修复「分裂日志」。
   *
   * 成因：强制迁移一个仍被 DSH 打开着的会话后，那个旧会话的写入端还会在旧桶里
   * 按旧路径新建一个**没有 header** 的续写文件（seq 从迁移点继续），于是同一 id
   * 出现在两个桶里，DSH 读取时报 duplicate JSONL session id。
   *
   * 修复：把续写文件的帧原样接到规范日志（有 header 的那份）末尾。
   * 只有 seq 严格衔接、帧结构完整时才动手；其余情况只报告。
   */
  async function repairSplitTails({ dryRun = false } = {}) {
    const sessions = await listStoredSessions()
    const root = sessions[0]?.root ?? join(resolveDshHome(), 'sessions')
    const agents = ctx.get('agents')
    const liveSessions = ctx.get('sessions')
    const generation = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/
    const found = []
    const repaired = []
    const skipped = []

    const buckets = (await fs.readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name.startsWith('--'))
    for (const bucket of buckets) {
      const bucketPath = join(root, bucket.name)
      const entries = await fs.readdir(bucketPath, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const id = entry.name
        const dir = join(bucketPath, id)
        const files = (await fs.readdir(dir).catch(() => [])).filter(file => generation.test(file))
        for (const file of files) {
          const path = join(dir, file)
          let firstLine
          try {
            firstLine = await readHeaderOnly(path)
          } catch (error) {
            skipped.push({ path, reason: `首帧读不出来：${error?.message ?? error}` })
            continue
          }
          if (firstLine?.type === 'session') continue
          found.push({ path, id, bucket: bucket.name, firstSeq: typeof firstLine?.seq === 'number' ? firstLine.seq : null })
        }
      }
    }

    for (const tail of found) {
      const canonical = sessions.find(session => session.id === tail.id && basename(session.bucket) !== tail.bucket)
      if (canonical === undefined) {
        skipped.push({ path: tail.path, reason: '同 id 的规范日志不在其它桶里，无法配对' })
        continue
      }
      if (agents?.get?.(tail.id) !== undefined || liveSessions?.get?.(tail.id) !== undefined) {
        skipped.push({ path: tail.path, reason: '该会话仍被 DSH 打开着，重启后再修' })
        continue
      }
      let canonicalBuffer
      let tailBuffer
      try {
        canonicalBuffer = await fs.readFile(canonical.path)
        tailBuffer = await fs.readFile(tail.path)
      } catch (error) {
        skipped.push({ path: tail.path, reason: `读取失败：${error?.message ?? error}` })
        continue
      }
      const canonicalFrames = frameRanges(canonicalBuffer)
      const tailFrames = frameRanges(tailBuffer)
      if (canonicalFrames.tornStart !== undefined || tailFrames.tornStart !== undefined) {
        skipped.push({ path: tail.path, reason: '存在未闭合的帧，需人工检查' })
        continue
      }
      if (tailFrames.length === 0) {
        skipped.push({ path: tail.path, reason: '续写文件里没有完整帧' })
        continue
      }
      let canonicalLastSeq
      let tailFirstSeq
      let tailLastSeq
      try {
        const lastPlain = await decodeFrame(canonicalBuffer, canonicalFrames[canonicalFrames.length - 1])
        const lastText = lastPlain.toString('utf8').trimEnd().split('\n').pop()
        canonicalLastSeq = JSON.parse(lastText).seq
        const firstPlain = (await decodeFrame(tailBuffer, tailFrames[0])).toString('utf8')
        tailFirstSeq = JSON.parse(firstPlain.trimEnd().split('\n')[0]).seq
        const tailLastPlain = (await decodeFrame(tailBuffer, tailFrames[tailFrames.length - 1])).toString('utf8')
        const tailLastText = tailLastPlain.trimEnd().split('\n').pop()
        tailLastSeq = JSON.parse(tailLastText).seq
      } catch (error) {
        skipped.push({ path: tail.path, reason: `解析 seq 失败：${error?.message ?? error}` })
        continue
      }
      if (tailFirstSeq !== canonicalLastSeq + 1) {
        skipped.push({ path: tail.path, reason: `seq 不衔接：规范日志止于 ${canonicalLastSeq}，续写从 ${tailFirstSeq} 开始` })
        continue
      }
      const merged = Buffer.concat([canonicalBuffer, tailBuffer])
      const mergedFrames = frameRanges(merged)
      if (mergedFrames.tornStart !== undefined || mergedFrames.length !== canonicalFrames.length + tailFrames.length) {
        skipped.push({ path: tail.path, reason: '合并后帧结构异常，拒绝写入' })
        continue
      }
      if (dryRun) {
        repaired.push({ path: tail.path, id: tail.id, canonicalPath: canonical.path, appendedEvents: tailFrames.length, seqFrom: tailFirstSeq, seqTo: tailLastSeq, dryRun: true })
        continue
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const backupRoot = join(resolveDshHome(), 'backups', 'session-migrate', `${stamp}-split-repair`)
      await fs.mkdir(backupRoot, { recursive: true })
      await fs.copyFile(canonical.path, join(backupRoot, 'canonical.before-merge.zstd'))
      await fs.copyFile(tail.path, join(backupRoot, 'split-tail.before-merge.zstd'))
      const tmp = `${canonical.path}.merge.tmp`
      await writeDurable(tmp, merged)
      await fs.rename(tmp, canonical.path)
      const quarantined = `${tail.path}.split-tail.bak`
      await fs.rename(tail.path, quarantined)
      repaired.push({
        path: tail.path, id: tail.id, canonicalPath: canonical.path, quarantined,
        appendedEvents: tailFrames.length, seqFrom: tailFirstSeq, seqTo: tailLastSeq, backupRoot,
      })
    }
    return { root, dryRun, splits: found, repaired, skipped }
  }

  /**
   * 清理强制迁移留下的残壳：只删「目录里除了 *.migrating.bak 没有别的日志」的会话目录。
   * 若该会话当前仍有活 Agent/Session（说明进程还握着旧句柄），一律跳过，等重启后再清。
   */
  async function cleanupMigratingLeftovers({ dryRun = false } = {}) {
    const sessions = await listStoredSessions()
    const root = sessions[0]?.root ?? join(resolveDshHome(), 'sessions')
    const agents = ctx.get('agents')
    const liveSessions = ctx.get('sessions')
    const removed = []
    const skipped = []
    const generation = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/
    let buckets = []
    try {
      buckets = await fs.readdir(root, { withFileTypes: true })
    } catch (error) {
      throw new Error(`无法读取会话根目录 ${root}：${error?.message ?? error}`)
    }
    for (const bucket of buckets) {
      if (!bucket.isDirectory() || !bucket.name.startsWith('--')) continue
      const bucketPath = join(root, bucket.name)
      let entries = []
      try {
        entries = await fs.readdir(bucketPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const dir = join(bucketPath, entry.name)
        const files = await fs.readdir(dir).catch(() => [])
        const leftovers = files.filter(file => file.endsWith('.migrating.bak') || file.endsWith('.split-tail.bak'))
        if (leftovers.length === 0) continue
        if (files.some(file => generation.test(file))) {
          skipped.push({ dir, reason: '目录里仍有有效日志，保留' })
          continue
        }
        const id = entry.name
        if (agents?.get?.(id) !== undefined || liveSessions?.get?.(id) !== undefined) {
          skipped.push({ dir, reason: '该会话仍被 DSH 打开着，重启后再清' })
          continue
        }
        if (!dryRun) await fs.rm(dir, { recursive: true, force: true })
        removed.push(dir)
      }
    }
    return { root, dryRun, removed, skipped }
  }

  /**
   * 按磁盘上的 header cwd 纠正成员关系：让「cwd 指向的那个工作区」且只有它持有该会话。
   * 用于修复历史脏数据（同一 id 同时出现在多个工作区名册里）以及强制迁移后的收尾。
   */
  async function reconcileSession(sessionId) {
    const snapshot = await persistence.stat(sessionId)
    const cwd = snapshot.header.cwd
    if (typeof cwd !== 'string' || cwd === '') throw new Error('该会话 header 没有 cwd，无法校正归属')
    await refreshRegistryHeaderIndex()
    const target = registry.list().find(workspace => normalize(workspace.path) === normalize(cwd))
    const detached = []
    for (const workspace of registry.list()) {
      if (target !== undefined && workspace.id === target.id) continue
      try {
        await workspace.detachSession(sessionId)
        detached.push(workspace.id)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-session-migrate: detach ${sessionId} from ${workspace.id} failed: ${error?.message ?? error}`)
      }
    }
    // 只有根会话才该占成员位：子代理与 mnemon 内部运行的会话从来不登记。
    const header = snapshot.header
    const root = !(typeof header.parentSession === 'string' && header.parentSession !== '')
      && header.origin !== 'subagent'
      && !/^mnemon-/.test(sessionId)
    const attached = target !== undefined && root
    if (attached) await target.attachSession(sessionId)
    const result = {
      ok: true,
      sessionId,
      cwd,
      workspace: target === undefined ? null : { id: target.id, title: target.title },
      detachedFrom: detached,
      attached,
    }
    if (!attached) result.reason = root ? '没有 cwd 匹配的已注册工作区' : '非根会话，不参与工作区成员登记'
    return result
  }

  /** 把「header.cwd 已指向某个已注册工作区、但成员关系没登记」的会话重新挂回去。 */
  async function repairMembership({ sessionId, workspaceId }) {
    const workspace = registry.get(workspaceId)
    if (workspace === undefined) throw new Error(`工作区不存在：${workspaceId}`)
    const snapshot = await persistence.stat(sessionId)
    const cwd = snapshot.header.cwd
    if (typeof cwd !== 'string' || cwd === '') throw new Error('该会话 header 没有 cwd，无法登记')
    if (normalize(cwd) !== normalize(workspace.path)) {
      throw new Error(`会话 cwd「${cwd}」与工作区路径「${workspace.path}」不一致，应先迁移而不是登记`)
    }
    // 注册表的 header 缓存可能还是旧值，先重建索引再校验。
    await refreshRegistryHeaderIndex()
    await workspace.attachSession(sessionId)
    return { ok: true, sessionId, workspaceId: workspace.id, workspace: workspace.title }
  }

  /**
   * 用 DSH 自己的持久化读取器打开会话并读取前几条事件。
   * 迁移只是搬文件，这里证明改写后的日志能被官方读取路径接受（帧结构、校验和、header 都合法）。
   */
  async function inspectSession(sessionId) {
    const snapshot = await persistence.stat(sessionId)
    const handle = await persistence.open(sessionId, 'read')
    try {
      const read = await handle.read(0, 5)
      const events = read?.events ?? []
      return {
        id: snapshot.header.id,
        cwd: snapshot.header.cwd ?? null,
        location: snapshot.location?.path ?? null,
        sizeBytes: snapshot.sizeBytes ?? null,
        eventState: read?.eventState ?? null,
        readableEvents: events.length,
        firstEventTypes: events.slice(0, 5).map(event => event?.type ?? null),
      }
    } finally {
      await handle.close?.()
    }
  }

  /**
   * 只读诊断：某个会话此刻被谁占着、是不是真的在跑。
   * - live agent / live session 只说明它在 DSH 里"被打开着"（含后台标签页），不代表正在运行；
   * - writeClaim 才是能不能安全搬文件的关键：被占用时后端拒绝第二次写打开。
   */
  async function probeSession(sessionId) {
    const agents = ctx.get('agents')
    const liveSessions = ctx.get('sessions')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    const live = typeof liveSessions?.get === 'function' ? liveSessions.get(sessionId) : undefined
    let writeClaim = 'free'
    let claimError = null
    try {
      const handle = await persistence.open(sessionId, 'write')
      await handle.close()
    } catch (error) {
      writeClaim = 'held'
      claimError = { name: error?.constructor?.name ?? null, message: error?.message ?? String(error) }
    }
    return {
      sessionId,
      liveAgent: agent === undefined ? null : {
        id: agent.id,
        cwd: agent.session?.header?.cwd ?? null,
        delegationDepth: agent.session?.header?.delegationDepth ?? null,
        keys: Object.keys(agent).slice(0, 24),
      },
      liveSession: live === undefined ? null : { keys: Object.keys(live).slice(0, 24) },
      liveAgentsTotal: typeof agents?.list === 'function' ? agents.list().length : null,
      writeClaim,
      claimError,
    }
  }

  // ── Agent 工具：与界面共用同一套实现 ────────────────────────────────────

  const toolOutput = {
    schema: { type: 'object' },
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
    },
  }

  function registerTool() {
    const tools = ctx.get('tools')
    if (toolRegistry !== undefined) toolRegistry()
    toolRegistry = tools.register({
      name: 'session_migrate',
      description: '跨工作区迁移 DSH 会话：列出工作区、扫描会话归属（孤儿/漂移）、把某个会话移到目标工作区（可强制）、修复/校正成员关系、检查会话可读性、清理迁移残壳。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['workspaces', 'scan', 'move', 'repair', 'inspect', 'probe', 'reconcile', 'cleanup', 'repair-split'],
            description: 'workspaces 列出工作区；scan 扫描全部会话归属；move 迁移会话；repair 重新登记成员关系。',
          },
          sessionId: { type: 'string', description: 'move/repair 的目标会话 id。' },
          targetWorkspaceId: { type: 'string', description: 'move 的目标工作区 id。' },
          workspaceId: { type: 'string', description: 'repair 的目标工作区 id。' },
          includeLineage: { type: 'boolean', description: 'move 时是否连同同 cwd 的子代理会话一起迁移，默认 true。' },
          force: { type: 'boolean', description: 'move 时是否强制：会话仍被 DSH 打开则先停掉它的活动再迁移，默认 false。' },
          dryRun: { type: 'boolean', description: 'cleanup / repair-split 时只报告不动手。' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: toolOutput,
      async execute(args) {
        const action = args?.action
        if (action === 'workspaces') return { workspaces: describeWorkspaces() }
        if (action === 'scan') return await scanSessions()
        if (action === 'move') {
          return await migrateSession({
            sessionId: args.sessionId,
            targetWorkspaceId: args.targetWorkspaceId,
            includeLineage: args.includeLineage !== false,
            force: args.force === true,
          })
        }
        if (action === 'repair') {
          return await repairMembership({ sessionId: args.sessionId, workspaceId: args.workspaceId })
        }
        if (action === 'inspect') {
          return await inspectSession(args.sessionId)
        }
        if (action === 'probe') {
          return await probeSession(args.sessionId)
        }
        if (action === 'reconcile') {
          return await reconcileSession(args.sessionId)
        }
        if (action === 'cleanup') {
          return await cleanupMigratingLeftovers({ dryRun: args.dryRun === true })
        }
        if (action === 'repair-split') {
          return await repairSplitTails({ dryRun: args.dryRun === true })
        }
        throw new Error(`不支持的 action：${String(action)}`)
      },
    })
  }

  let toolRegistry

  // ── 数据面：同源 JSON 路由（浏览器半区用） ───────────────────────────────

  ctx.inject(['webServer'], (scope) => {
    scope.effect(
      () => scope.webServer.register({ kind: 'exact', path: API_ROUTE, handler: createApiHandler(scope) }),
      'dsh-session-migrate: data api',
    )
  })

  function createApiHandler(scope) {
    return async function handle(req, res) {
      const send = (status, value) => {
        const text = JSON.stringify(value)
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.setHeader('content-length', String(Buffer.byteLength(text)))
        res.end(text)
      }
      try {
        // 同源校验：挡住别的网页对本机路由的跨站调用。
        const origin = req.headers?.origin
        if (typeof origin === 'string' && origin !== '') {
          let expected = ''
          try {
            expected = scope.webServer.getOrigin()
          } catch {
            expected = ''
          }
          if (expected !== '' && !origin.startsWith(expected)) {
            send(403, { error: '跨源请求被拒绝' })
            return
          }
        }
        if (req.method !== 'POST') {
          send(405, { error: '仅支持 POST' })
          return
        }
        const contentType = String(req.headers?.['content-type'] ?? '')
        if (!/^application\/json\b/i.test(contentType)) {
          send(415, { error: '请求体必须是 application/json' })
          return
        }
        const body = await readJsonBody(req)
        const action = typeof body?.action === 'string' ? body.action : ''
        if (action === 'state') {
          send(200, { workspaces: describeWorkspaces() })
          return
        }
        if (action === 'scan') {
          send(200, await scanSessions())
          return
        }
        if (action === 'move') {
          send(200, await migrateSession({
            sessionId: body.sessionId,
            targetWorkspaceId: body.targetWorkspaceId,
            includeLineage: body.includeLineage !== false,
            force: body.force === true,
          }))
          return
        }
        if (action === 'repair') {
          send(200, await repairMembership({ sessionId: body.sessionId, workspaceId: body.workspaceId }))
          return
        }
        if (action === 'inspect') {
          send(200, await inspectSession(body.sessionId))
          return
        }
        if (action === 'probe') {
          send(200, await probeSession(body.sessionId))
          return
        }
        if (action === 'reconcile') {
          send(200, await reconcileSession(body.sessionId))
          return
        }
        if (action === 'cleanup') {
          send(200, await cleanupMigratingLeftovers({ dryRun: body.dryRun === true }))
          return
        }
        if (action === 'repair-split') {
          send(200, await repairSplitTails({ dryRun: body.dryRun === true }))
          return
        }
        send(400, { error: `不支持的 action「${action}」` })
      } catch (error) {
        send(500, { error: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 1024 * 1024) {
          reject(new Error('请求体超过 1 MiB'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (chunks.length === 0) {
          resolve({})
          return
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          reject(new Error(`请求体不是合法 JSON：${error instanceof Error ? error.message : error}`))
        }
      })
      req.on('error', reject)
    })
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────

  ctx.inject(['tools'], (scope) => {
    scope.effect(() => {
      registerTool()
      return () => {
        toolRegistry?.()
        toolRegistry = undefined
      }
    }, 'dsh-session-migrate: agent tool')
  })

  // 启动后兜底：修复「强制迁移 + 旧标签页继续写」造成的分裂日志。
  // 放在延迟里，等持久化与注册表就绪；仍被打开的会话会被跳过。
  ctx.effect(() => {
    const timer = setTimeout(() => {
      repairSplitTails({ dryRun: false }).then((result) => {
        if (result.repaired.length === 0) return
        for (const item of result.repaired) {
          ctx.logger?.warn?.(`dsh-session-migrate: 已合并分裂日志 ${item.id}（${item.seqFrom}..${item.seqTo}，${item.appendedEvents} 帧）`)
        }
      }).catch((error) => {
        ctx.logger?.warn?.(`dsh-session-migrate: 分裂日志自动修复失败：${error?.message ?? error}`)
      })
    }, 8000)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, 'dsh-session-migrate: split-tail autopair')

  ctx.logger?.info?.('dsh-session-migrate: 已挂载，数据面 ' + API_ROUTE)
}
