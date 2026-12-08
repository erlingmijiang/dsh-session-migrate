/**
 * 自测：只在副本上验证「重写首帧 cwd」的正确性，不碰任何真实会话文件。
 *
 * 用法：node scripts/selftest.mjs <某个真实会话日志的路径>
 * 步骤：
 *   1. 校验桶名编码与 DSH 一致（含中文、空格、Windows 盘符）；
 *   2. 复制真实日志到临时目录，改写 cwd；
 *   3. 断言新文件首帧 header 的 cwd 已更新、其余帧字节完全一致、全部帧可解压。
 */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'
import {
  buildMigratedLog, firstFrameEnd, projectKey, readHeaderOnly,
} from '../lib/session-log.js'

const decompressZstd = promisify(zstdDecompress)

function assert(condition, message) {
  if (!condition) throw new Error(`断言失败：${message}`)
}

function allFrameBounds(buffer) {
  const bounds = []
  let offset = 0
  while (offset < buffer.length) {
    const frame = firstFrameEnd(buffer.subarray(offset))
    assert(frame.end !== undefined, `偏移 ${offset} 处的帧不完整`)
    bounds.push([offset, offset + frame.end])
    offset += frame.end
  }
  return bounds
}

// 1) 桶名编码：与磁盘上观察到的真实目录名比对
const cases = [
  ['D:\\.dsh\\local-plugin', '--D-.dsh-local-plugin--'],
  ['D:\\桌面\\AI开发笔记', '--D-~684C~9762-AI~5F00~53D1~7B14~8BB0--'],
  ['D:\\备份中转站\\.verysync\\Archive\\工作已完成\\AI-RPA  20261104\\.venv\\Lib\\site-packages', null],
]
for (const [cwd, expected] of cases) {
  const key = projectKey(cwd)
  if (expected !== null) assert(key === expected, `projectKey(${cwd}) = ${key}，期望 ${expected}`)
  console.log('projectKey OK', key)
}

// 2) 真实日志副本上的 header 重写
const source = process.argv[2]
if (source === undefined) {
  console.log('（未提供会话日志路径，跳过文件级自测）')
  process.exit(0)
}

const work = await fs.mkdtemp(join(tmpdir(), 'dsm-selftest-'))
const copy = join(work, 'session.v4.jsonl.zstd')
await fs.copyFile(source, copy)
const original = await fs.readFile(copy)
const before = await readHeaderOnly(copy)
assert(typeof before.cwd === 'string', '原 header 应有 cwd')

const target = 'D:\\__dsh_session_migrate_selftest__'
const built = await buildMigratedLog(copy, target)
const migrated = join(work, 'migrated.v4.jsonl.zstd')
await fs.writeFile(migrated, built.buffer)

const after = await readHeaderOnly(migrated)
assert(after.cwd === target, `新 header 的 cwd 应为 ${target}，实际 ${after.cwd}`)
assert(after.id === before.id, '会话 id 不应改变')
assert(after.createdAt === before.createdAt, 'createdAt 不应改变')

const oldFrames = allFrameBounds(original)
const newFrames = allFrameBounds(built.buffer)
assert(oldFrames.length === newFrames.length, '帧数应保持不变')

const oldFirst = oldFrames[0]
const newFirst = newFrames[0]
const oldHeaderPlain = await decompressZstd(original.subarray(oldFirst[0], oldFirst[1]))
const newHeaderPlain = await decompressZstd(built.buffer.subarray(newFirst[0], newFirst[1]))
assert(newHeaderPlain.toString('utf8').trimEnd().includes(JSON.stringify(target)), '首帧应包含新 cwd')

if (oldFrames.length > 1) {
  const oldTail = original.subarray(oldFirst[1])
  const newTail = built.buffer.subarray(newFirst[1])
  assert(oldTail.equals(newTail), '首帧之后的所有字节应逐字节不变')
}

// 每一帧都能独立解压（等价于 DSH 读日志时的帧扫描 + 校验和检查）
for (const [start, end] of newFrames) {
  await decompressZstd(built.buffer.subarray(start, end))
}

const totalOld = Buffer.concat(await Promise.all(oldFrames.map(([s, e]) => decompressZstd(original.subarray(s, e)))))
const totalNew = Buffer.concat(await Promise.all(newFrames.map(([s, e]) => decompressZstd(built.buffer.subarray(s, e)))))
const oldText = totalOld.toString('utf8')
const newText = totalNew.toString('utf8')
assert(oldText.replace(JSON.stringify(before.cwd), JSON.stringify(target)) === newText, '除 cwd 外，解压后的全部内容应完全一致')

console.log(`自测通过：帧数=${newFrames.length}，首帧字节 ${oldFirst[1]} → ${newFirst[1]}，其余帧逐字节一致`)
await fs.rm(work, { recursive: true, force: true })
