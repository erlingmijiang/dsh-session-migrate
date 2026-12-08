/**
 * 会话日志的物理格式工具（与 dsh-session-persistence-jsonl 保持同一契约）。
 *
 * 会话日志是「首帧 header + 每批一个 zstd 帧」的拼接，每帧独立可解压。
 * 因此改 header 里的 cwd 只需重写首帧，后续帧字节原样保留——既快又不会碰到历史数据。
 * 这里的三个编码函数（encodeSegment / projectKey / 帧扫描）必须与 DSH 后端逐字节一致，
 * 否则会话会落到错误的桶目录或读不出来。
 */
import { promises as fs } from 'node:fs'
import { promisify } from 'node:util'
import { constants, zstdCompress, zstdDecompress } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528
const compressZstd = promisify(zstdCompress)
const decompressZstd = promisify(zstdDecompress)
/** 与 DSH 一致：带内容校验和的独立帧。 */
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

/** 把任意字符串转义成一个安全路径段（会话 id 用）。 */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** 由 cwd 生成 `--<可读桶名>--`（分隔符归一为 `-`，其他字符 `~XXXX`）。 */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/**
 * 扫描首个 zstd 帧的边界（不解压）。
 * @param {Buffer} buffer 文件内容（可以是前缀）
 * @returns {{needMore: boolean, end?: number}}
 */
export function firstFrameEnd(buffer) {
  if (buffer.length < 4) return { needMore: true }
  if (buffer.readUInt32LE(0) !== ZSTD_MAGIC) throw new Error('会话日志首帧魔数不符，拒绝改写')
  let offset = 4
  if (buffer.length < offset + 1) return { needMore: true }
  const descriptor = buffer.readUInt8(offset)
  offset += 1
  if ((descriptor & 0x18) !== 0) throw new Error('会话日志首帧头保留位异常，拒绝改写')
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const checksum = (descriptor & 0x04) !== 0
  const dictionaryFlag = descriptor & 0x03
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
  const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
  if (buffer.length < offset + remainingHeaderBytes) return { needMore: true }
  offset += remainingHeaderBytes
  for (;;) {
    if (buffer.length < offset + 3) return { needMore: true }
    const blockHeader = buffer.readUIntLE(offset, 3)
    offset += 3
    const lastBlock = (blockHeader & 1) !== 0
    const blockType = (blockHeader >>> 1) & 0x03
    const blockSize = blockHeader >>> 3
    const payloadBytes = blockType === 0x01 ? 1 : blockSize
    if (buffer.length < offset + payloadBytes) return { needMore: true }
    offset += payloadBytes
    if (lastBlock) break
  }
  if (checksum) {
    if (buffer.length < offset + 4) return { needMore: true }
    offset += 4
  }
  return { needMore: false, end: offset }
}

/**
 * 列出文件里所有完整 zstd 帧的字节区间（只做结构扫描，不解压）。
 * @param {Buffer} buffer 完整文件内容
 * @returns {{start: number, end: number, tornStart?: number}[]} 帧区间
 */
export function frameRanges(buffer) {
  const ranges = []
  let offset = 0
  while (offset < buffer.length) {
    const frame = firstFrameEnd(buffer.subarray(offset))
    if (frame.end === undefined) {
      ranges.tornStart = offset
      break
    }
    ranges.push({ start: offset, end: offset + frame.end })
    offset += frame.end
  }
  return ranges
}

/** 解压单个帧（按区间）。 */
export async function decodeFrame(buffer, range) {
  return await decompressZstd(buffer.subarray(range.start, range.end))
}

/** 只读首帧拿到 header，不解码历史。 */
export async function readHeaderOnly(filePath) {
  const stat = await fs.stat(filePath)
  let size = 16 * 1024
  for (;;) {
    const length = Math.min(size, stat.size)
    const handle = await fs.open(filePath, 'r')
    let buffer
    try {
      buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, 0)
    } finally {
      await handle.close()
    }
    const frame = firstFrameEnd(buffer)
    if (frame.end !== undefined) {
      const plain = await decompressZstd(buffer.subarray(0, frame.end))
      return JSON.parse(plain.toString('utf8').trimEnd())
    }
    if (length >= stat.size) throw new Error(`会话日志首帧不完整：${filePath}`)
    size *= 4
  }
}

/** 只替换 header 里 cwd 那个 JSON 字符串值，其余字节保持原样。 */
export function rewriteCwdText(text, targetCwd) {
  const trimmed = text.trimEnd()
  const parsed = JSON.parse(trimmed)
  if (typeof parsed.cwd !== 'string') throw new Error('会话 header 没有 cwd 字段，无法迁移')
  const pattern = /("cwd"\s*:\s*)(?:"(?:\\.|[^"\\])*")/
  if (!pattern.test(trimmed)) throw new Error('会话 header 的 cwd 不是字符串字面量，拒绝改写')
  const next = trimmed.replace(pattern, (_match, prefix) => prefix + JSON.stringify(targetCwd))
  if (JSON.parse(next).cwd !== targetCwd) throw new Error('重写 cwd 后校验失败，已中止')
  return next + '\n'
}

/**
 * 读出整个日志并返回重写首帧后的新字节。
 * @param {string} filePath 会话日志绝对路径
 * @param {string} targetCwd 目标工作区路径
 * @returns {Promise<{header: object, buffer: Buffer}>}
 */
export async function buildMigratedLog(filePath, targetCwd) {
  const whole = await fs.readFile(filePath)
  const frame = firstFrameEnd(whole)
  if (frame.end === undefined) throw new Error('会话日志首帧不完整，拒绝改写')
  const plain = await decompressZstd(whole.subarray(0, frame.end))
  const header = JSON.parse(plain.toString('utf8').trimEnd())
  const headerText = rewriteCwdText(plain.toString('utf8'), targetCwd)
  const newFrame = await compressZstd(Buffer.from(headerText, 'utf8'), CHECKSUM_OPTIONS)
  return { header, buffer: Buffer.concat([newFrame, whole.subarray(frame.end)]) }
}

/** 写文件并 fsync，避免断电后留下半截日志。 */
export async function writeDurable(filePath, buffer) {
  const handle = await fs.open(filePath, 'w')
  try {
    await handle.writeFile(buffer)
    await handle.sync()
  } finally {
    await handle.close()
  }
}
