import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_OUTPUT_BASE_DIR = path.join(os.homedir(), 'Downloads', 'CraftFlow')
export const DEFAULT_PREVIEW_CACHE_DIR = path.join(os.homedir(), '.config', 'orca-craft-flow', 'preview-cache')
export const DEFAULT_CHUNK_BYTES = 40 * 1024 // 40 KiB raw -> ~53.3 KiB base64 (safely under Orca 64 KiB IPC cap)
export const PREVIEW_PROXY_THRESHOLD_BYTES = Math.round(1.2 * 1024 * 1024) // 1.2 MiB
export const MAX_PREVIEW_CACHE_FILES = 30
export const MAX_TRANSCODE_SOURCE_BYTES = 128 * 1024 * 1024
export const MAX_IMAGE_BYTES = 24 * 1024 * 1024
export const MAX_VIDEO_BYTES = 128 * 1024 * 1024
export const MAX_AUDIO_BYTES = 64 * 1024 * 1024

const MIME_BY_EXT = {
  '.png': { mimeType: 'image/png', kind: 'image' },
  '.jpg': { mimeType: 'image/jpeg', kind: 'image' },
  '.jpeg': { mimeType: 'image/jpeg', kind: 'image' },
  '.webp': { mimeType: 'image/webp', kind: 'image' },
  '.mp4': { mimeType: 'video/mp4', kind: 'video' },
  '.mov': { mimeType: 'video/quicktime', kind: 'video' },
  '.webm': { mimeType: 'video/webm', kind: 'video' },
  '.mp3': { mimeType: 'audio/mpeg', kind: 'audio' },
  '.wav': { mimeType: 'audio/wav', kind: 'audio' },
}

const inflightPreviewJobs = new Map()

export function resolveMediaBin(name, fileExists = fs.existsSync) {
  if (name === 'sips') {
    if (fileExists('/usr/bin/sips')) return '/usr/bin/sips'
    return 'sips'
  }
  const candidates = [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`]
  for (const p of candidates) {
    if (fileExists(p)) return p
  }
  return name
}

export function previewCacheKey(realPath, mtimeMs, size) {
  return crypto
    .createHash('sha256')
    .update(`${realPath}\0${Math.floor(Number(mtimeMs) || 0)}\0${Number(size) || 0}`)
    .digest('hex')
    .slice(0, 24)
}

export function previewCacheTarget(cacheDir, kind, key) {
  if (kind === 'video') {
    return { path: path.join(cacheDir, `v_${key}.mp4`), mimeType: 'video/mp4' }
  }
  if (kind === 'image') {
    return { path: path.join(cacheDir, `i_${key}.jpg`), mimeType: 'image/jpeg' }
  }
  return null
}

/**
 * Keeps at most `maxFiles` newest proxy files in `cacheDir`, removing the oldest entries.
 */
export async function prunePreviewCache(cacheDir, maxFiles = MAX_PREVIEW_CACHE_FILES) {
  let entries
  try {
    entries = await readdir(cacheDir, { withFileTypes: true })
  } catch {
    return 0
  }
  const items = []
  const nowMs = Date.now()
  for (const ent of entries) {
    if (!ent.isFile()) continue
    const full = path.join(cacheDir, ent.name)
    // Clean up orphaned temp files older than 10 minutes
    if (ent.name.includes('.tmp.')) {
      try {
        const st = await stat(full)
        if (nowMs - st.mtimeMs > 10 * 60 * 1000) {
          await rm(full, { force: true }).catch(() => {})
        }
      } catch {}
      continue
    }
    if (!/^[vi]_[a-f0-9]+\.(mp4|jpg)$/i.test(ent.name)) continue
    try {
      const st = await stat(full)
      items.push({ path: full, mtimeMs: st.mtimeMs })
    } catch {}
  }
  if (items.length <= maxFiles) return 0
  items.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const toDelete = items.slice(Math.max(0, maxFiles))
  let removed = 0
  for (const f of toDelete) {
    try {
      await rm(f.path, { force: true })
      removed++
    } catch {}
  }
  return removed
}

export const SAFE_MEDIA_EXTS = new Set(Object.keys(MIME_BY_EXT))

export function isSafeMediaExtension(filePath) {
  return SAFE_MEDIA_EXTS.has(path.extname(String(filePath || '')).toLowerCase())
}

export function normalizeProjectTitle(title, fallback = '') {
  let cleaned = String(title || '')
    .normalize('NFC')
    .replace(/[\u200b\ufeff]/g, '')
    .trim()
  cleaned = cleaned.replace(/\s*[-–—]\s*Google\s+Chrome\s*$/i, '').trim()
  cleaned = cleaned.replace(/^(?:Google\s+Flow\s*[-–—·:]\s*)+/i, '').trim()
  if (!cleaned || /^Google\s+Flow$/i.test(cleaned)) return fallback
  return cleaned
}

export function sanitizeFolderName(name, fallback = 'Default') {
  const cleaned = String(name || '')
    .normalize('NFC')
    .replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback
}

export function sanitizeFileStem(name, fallback = 'flow_asset') {
  const cleaned = String(name || '')
    .normalize('NFC')
    .replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\s+/g, '_')
    .trim()
    .slice(0, 80)
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback
}

export function defaultProjectOutputDir(projectName = 'Default', baseDir = DEFAULT_OUTPUT_BASE_DIR) {
  const normalized = normalizeProjectTitle(projectName, 'Default')
  return path.join(baseDir, sanitizeFolderName(normalized, 'Default'))
}

/**
 * Safely removes empty project folders created by earlier "Google Flow - <title>" prefix drift.
 * Never removes any folder containing non-hidden files or subdirectories.
 */
export async function pruneEmptyDriftedDirs(baseDir = DEFAULT_OUTPUT_BASE_DIR) {
  let entries
  try {
    entries = await readdir(baseDir, { withFileTypes: true })
  } catch {
    return 0
  }
  let removed = 0
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    if (!/^Google\s+Flow\s*[-–—·_]/i.test(ent.name)) continue
    const full = path.join(baseDir, ent.name)
    try {
      const inner = await readdir(full)
      const meaningful = inner.filter((n) => n !== '.DS_Store')
      if (meaningful.length === 0) {
        await rm(full, { recursive: true, force: true })
        removed++
      }
    } catch {}
  }
  return removed
}

/**
 * Detects actual file type from magic bytes for imported/saved media.
 */
export function sniffMediaBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: '.png', mimeType: 'image/png', kind: 'image' }
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mimeType: 'image/jpeg', kind: 'image' }
  }
  // WebP (RIFF....WEBP)
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: '.webp', mimeType: 'image/webp', kind: 'image' }
  }
  // MP4 (....ftyp)
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    return { ext: '.mp4', mimeType: 'video/mp4', kind: 'video' }
  }
  // WAV (RIFF....WAVE)
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return { ext: '.wav', mimeType: 'audio/wav', kind: 'audio' }
  }
  // MP3 (ID3 or MPEG frame sync)
  if (buf.toString('latin1', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe6) === 0xe2)) {
    return { ext: '.mp3', mimeType: 'audio/mpeg', kind: 'audio' }
  }
  return null
}

function timestampSlug(now = Date.now()) {
  const d = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/**
 * Copies a verified temporary original file into the target output directory safely.
 */
export async function saveOriginalFile(srcFile, { outputDir, mode, titleHint = '', now = Date.now() }) {
  const st = await lstat(srcFile)
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) {
    throw new Error('源文件无效，无法保存到成品库。')
  }
  const headerBuf = Buffer.alloc(16)
  const fh = await open(srcFile, 'r')
  try {
    await fh.read(headerBuf, 0, 16, 0)
  } finally {
    await fh.close()
  }
  const detected = sniffMediaBuffer(headerBuf)
  if (!detected) {
    throw new Error('未能识别媒体格式（仅支持 PNG/JPG/WebP/MP4/MP3/WAV）。')
  }
  if (mode === 'image' && detected.kind !== 'image') throw new Error('下载的文件不是图片原件。')
  if (mode === 'video' && detected.kind !== 'video') throw new Error('下载的文件不是 MP4 视频原件。')
  if (mode === 'audio' && detected.kind !== 'audio') throw new Error('下载的文件不是 MP3/WAV 配乐原件。')

  await mkdir(outputDir, { recursive: true })
  const stem = sanitizeFileStem(titleHint || `flow_${detected.kind}`, `flow_${detected.kind}`)
  const unique = `${stem}_${timestampSlug(now)}_${crypto.randomBytes(3).toString('hex')}${detected.ext}`
  const destPath = path.join(outputDir, unique)
  const tmpPath = `${destPath}.${process.pid}.part`
  const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0

  const inFh = await open(srcFile, fs.constants.O_RDONLY | O_NOFOLLOW)
  let outFh = null
  try {
    outFh = await open(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644)
    const buf = Buffer.allocUnsafe(256 * 1024)
    let offset = 0
    while (offset < st.size) {
      const { bytesRead } = await inFh.read(buf, 0, Math.min(buf.length, st.size - offset), offset)
      if (!bytesRead) break
      await outFh.write(buf, 0, bytesRead)
      offset += bytesRead
    }
    await outFh.close()
    outFh = null
    await rename(tmpPath, destPath)
  } catch (err) {
    if (outFh) await outFh.close().catch(() => {})
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  } finally {
    await inFh.close().catch(() => {})
  }

  const finalStat = await stat(destPath)
  return {
    id: crypto.createHash('sha1').update(destPath).digest('hex').slice(0, 16),
    name: path.basename(destPath),
    path: destPath,
    kind: detected.kind,
    mimeType: detected.mimeType,
    size: finalStat.size,
    mtimeMs: finalStat.mtimeMs,
  }
}

/**
 * Saves a verified raw Buffer (e.g., manual import or Lyria 4 MP3) into outputDir.
 */
export async function saveMediaBuffer(buffer, { outputDir, fileNameHint = '', expectedKind = null, now = Date.now() }) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw new Error('文件内容为空或格式无效。')
  }
  const detected = sniffMediaBuffer(buffer)
  if (!detected) {
    throw new Error('仅支持 PNG、JPG、WebP、MP4、MP3、WAV 作品文件。')
  }
  if (expectedKind && detected.kind !== expectedKind) {
    throw new Error(`文件类型不匹配，期望 ${expectedKind}。`)
  }
  const maxBytes = detected.kind === 'image' ? MAX_IMAGE_BYTES : detected.kind === 'audio' ? MAX_AUDIO_BYTES : MAX_VIDEO_BYTES
  if (buffer.length > maxBytes) {
    throw new Error(`文件超过大小上限（${Math.round(maxBytes / (1024 * 1024))} MB）。`)
  }
  await mkdir(outputDir, { recursive: true })
  const rawStem = path.basename(String(fileNameHint || ''), path.extname(String(fileNameHint || '')))
  const stem = sanitizeFileStem(rawStem || `flow_${detected.kind}`, `flow_${detected.kind}`)
  const unique = `${stem}_${timestampSlug(now)}_${crypto.randomBytes(3).toString('hex')}${detected.ext}`
  const destPath = path.join(outputDir, unique)
  const tmpPath = `${destPath}.${process.pid}.part`
  const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0

  let outFh = null
  try {
    outFh = await open(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644)
    await outFh.writeFile(buffer)
    await outFh.close()
    outFh = null
    await rename(tmpPath, destPath)
  } catch (err) {
    if (outFh) await outFh.close().catch(() => {})
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
  const finalStat = await stat(destPath)
  return {
    id: crypto.createHash('sha1').update(destPath).digest('hex').slice(0, 16),
    name: path.basename(destPath),
    path: destPath,
    kind: detected.kind,
    mimeType: detected.mimeType,
    size: finalStat.size,
    mtimeMs: finalStat.mtimeMs,
  }
}

/**
 * Lists saved media outputs in `outputDir` (and optionally one level of project subfolders).
 */
export async function listOutputFiles(outputDir, { includeSubdirs = true, limit = 120 } = {}) {
  const results = []
  const root = path.resolve(outputDir)
  async function scan(dir, projectLabel, depth) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory() && includeSubdirs && depth < 1) {
        await scan(full, ent.name, depth + 1)
        continue
      }
      if (!ent.isFile()) continue
      const ext = path.extname(ent.name).toLowerCase()
      const meta = MIME_BY_EXT[ext]
      if (!meta) continue
      try {
        const st = await lstat(full)
        if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) continue
        results.push({
          id: crypto.createHash('sha1').update(full).digest('hex').slice(0, 16),
          name: ent.name,
          path: full,
          project: projectLabel,
          kind: meta.kind,
          mimeType: meta.mimeType,
          size: st.size,
          mtimeMs: st.mtimeMs,
        })
      } catch {}
    }
  }
  await scan(root, path.basename(root), 0)
  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return results.slice(0, Math.max(1, Math.min(limit, 300)))
}

/**
 * Validates that `filePath` is a regular media file inside one of `allowedRoots`.
 */
export async function assertAllowedMediaPath(filePath, allowedRoots) {
  const target = path.resolve(String(filePath || ''))
  if (!isSafeMediaExtension(target)) {
    throw new Error('不支持预览或打开该文件类型。')
  }
  const st = await lstat(target).catch(() => null)
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error('文件不存在或不是普通文件。')
  }
  const realTarget = await realpath(target)
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [allowedRoots]).filter(Boolean)
  let inside = false
  for (const r of roots) {
    try {
      const realRoot = await realpath(path.resolve(r))
      if (realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)) {
        inside = true
        break
      }
    } catch {}
  }
  if (!inside) {
    throw new Error('拒绝访问输出目录之外的文件。')
  }
  const ext = path.extname(realTarget).toLowerCase()
  const meta = MIME_BY_EXT[ext]
  return { realPath: realTarget, stat: st, ...meta }
}

/**
 * Prepares a lightweight cached preview proxy for large videos (>1.2 MB or non-MP4)
 * and large images (>1.2 MB on macOS). Originals are never modified; failures fall back
 * cleanly to the original file.
 */
export async function prepareMediaPreview(
  filePath,
  {
    allowedRoots = [],
    cacheDir = DEFAULT_PREVIEW_CACHE_DIR,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    proxyThresholdBytes = PREVIEW_PROXY_THRESHOLD_BYTES,
    maxCacheFiles = MAX_PREVIEW_CACHE_FILES,
    execFileFn = execFileAsync,
    fileExists = fs.existsSync,
    platform = process.platform,
  } = {},
) {
  const { realPath, stat: st, mimeType, kind } = await assertAllowedMediaPath(filePath, allowedRoots)
  const perChunk = Math.max(4096, Math.min(Number(chunkBytes) || DEFAULT_CHUNK_BYTES, 48 * 1024))
  const ext = path.extname(realPath).toLowerCase()

  const fallback = () => ({
    filePath: realPath,
    previewPath: realPath,
    size: st.size,
    originalSize: st.size,
    mimeType,
    kind,
    chunkBytes: perChunk,
    totalChunks: Math.max(1, Math.ceil(st.size / perChunk)),
    isProxy: false,
    cacheHit: false,
  })

  const needsVideoProxy =
    kind === 'video' &&
    st.size <= MAX_TRANSCODE_SOURCE_BYTES &&
    (st.size > proxyThresholdBytes || ext !== '.mp4')
  const needsImageProxy =
    kind === 'image' &&
    platform === 'darwin' &&
    st.size > proxyThresholdBytes &&
    st.size <= MAX_IMAGE_BYTES

  if (!needsVideoProxy && !needsImageProxy) {
    return fallback()
  }

  const key = previewCacheKey(realPath, st.mtimeMs, st.size)
  const target = previewCacheTarget(cacheDir, kind, key)
  if (!target) return fallback()

  // Reuse existing cached preview if present and non-empty
  try {
    const cst = await stat(target.path)
    if (cst.isFile() && cst.size > 0) {
      const nowDate = new Date()
      await utimes(target.path, nowDate, nowDate).catch(() => {})
      return {
        filePath: realPath,
        previewPath: target.path,
        size: cst.size,
        originalSize: st.size,
        mimeType: target.mimeType,
        kind,
        chunkBytes: perChunk,
        totalChunks: Math.max(1, Math.ceil(cst.size / perChunk)),
        isProxy: true,
        cacheHit: true,
      }
    }
  } catch {}

  const jobKey = `${cacheDir}:${kind}:${key}`
  let job = inflightPreviewJobs.get(jobKey)
  if (!job) {
    job = (async () => {
      await mkdir(cacheDir, { recursive: true, mode: 0o700 })
      const tmpExt = kind === 'video' ? '.mp4' : '.jpg'
      const tmpPath = `${target.path}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp${tmpExt}`
      try {
        if (needsVideoProxy) {
          const ffmpegBin = resolveMediaBin('ffmpeg', fileExists)
          await execFileFn(
            ffmpegBin,
            [
              '-y',
              '-hide_banner',
              '-loglevel', 'error',
              '-i', realPath,
              '-vf', "scale='if(gte(iw,ih),min(854,iw),-2)':'if(gte(iw,ih),-2,min(854,ih))'",
              '-c:v', 'libx264',
              '-preset', 'veryfast',
              '-crf', '28',
              '-maxrate', '520k',
              '-bufsize', '1040k',
              '-pix_fmt', 'yuv420p',
              '-c:a', 'aac',
              '-b:a', '64k',
              '-ac', '2',
              '-movflags', '+faststart',
              tmpPath,
            ],
            { timeout: 30_000 },
          )
        } else if (needsImageProxy) {
          const sipsBin = resolveMediaBin('sips', fileExists)
          await execFileFn(
            sipsBin,
            ['-Z', '1600', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', realPath, '--out', tmpPath],
            { timeout: 10_000 },
          )
        }

        const pst = await stat(tmpPath)
        const worthwhile =
          pst.isFile() &&
          pst.size > 0 &&
          (kind === 'image' ? pst.size < st.size : ext !== '.mp4' || pst.size < st.size)
        if (!worthwhile) {
          await rm(tmpPath, { force: true }).catch(() => {})
          return null
        }
        await rename(tmpPath, target.path)
        await prunePreviewCache(cacheDir, maxCacheFiles).catch(() => {})
        return { path: target.path, size: pst.size, mimeType: target.mimeType }
      } catch {
        await rm(tmpPath, { force: true }).catch(() => {})
        return null
      }
    })().finally(() => {
      inflightPreviewJobs.delete(jobKey)
    })
    inflightPreviewJobs.set(jobKey, job)
  }

  const built = await job
  if (!built) return fallback()

  return {
    filePath: realPath,
    previewPath: built.path,
    size: built.size,
    originalSize: st.size,
    mimeType: built.mimeType,
    kind,
    chunkBytes: perChunk,
    totalChunks: Math.max(1, Math.ceil(built.size / perChunk)),
    isProxy: true,
    cacheHit: false,
  }
}

/**
 * Reads a bounded base64 chunk of an allowed media file (or its cached lightweight preview proxy)
 * for CSP-safe Blob URL rendering.
 */
export async function readMediaChunk(
  filePath,
  {
    chunkIndex = 0,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    allowedRoots = [],
    cacheDir = DEFAULT_PREVIEW_CACHE_DIR,
    useProxy = true,
    prepareIfMissing = false,
    proxyThresholdBytes = PREVIEW_PROXY_THRESHOLD_BYTES,
    maxCacheFiles = MAX_PREVIEW_CACHE_FILES,
    execFileFn = execFileAsync,
    fileExists = fs.existsSync,
    platform = process.platform,
  } = {},
) {
  const { realPath, stat: st, mimeType, kind } = await assertAllowedMediaPath(filePath, allowedRoots)
  const perChunk = Math.max(4096, Math.min(Number(chunkBytes) || DEFAULT_CHUNK_BYTES, 48 * 1024))
  const idx = Math.max(0, Math.floor(Number(chunkIndex) || 0))

  let readPath = realPath
  let readSize = st.size
  let readMime = mimeType
  let isProxy = false

  if (useProxy && (kind === 'video' || kind === 'image')) {
    const key = previewCacheKey(realPath, st.mtimeMs, st.size)
    const target = previewCacheTarget(cacheDir, kind, key)
    let hit = false
    if (target) {
      try {
        const cst = await stat(target.path)
        if (cst.isFile() && cst.size > 0) {
          readPath = target.path
          readSize = cst.size
          readMime = target.mimeType
          isProxy = true
          hit = true
        }
      } catch {}
    }
    if (!hit && prepareIfMissing && idx === 0) {
      const prepared = await prepareMediaPreview(realPath, {
        allowedRoots,
        cacheDir,
        chunkBytes: perChunk,
        proxyThresholdBytes,
        maxCacheFiles,
        execFileFn,
        fileExists,
        platform,
      })
      readPath = prepared.previewPath
      readSize = prepared.size
      readMime = prepared.mimeType
      isProxy = prepared.isProxy
    }
  }

  const totalChunks = Math.max(1, Math.ceil(readSize / perChunk))
  const offset = idx * perChunk
  if (offset >= readSize) {
    return {
      chunkIndex: idx,
      totalChunks,
      base64: '',
      size: readSize,
      originalSize: st.size,
      mimeType: readMime,
      kind,
      isProxy,
      previewPath: readPath,
    }
  }
  const toRead = Math.min(perChunk, readSize - offset)
  const fh = await open(readPath, 'r')
  try {
    const buf = Buffer.allocUnsafe(toRead)
    const { bytesRead } = await fh.read(buf, 0, toRead, offset)
    return {
      chunkIndex: idx,
      totalChunks,
      base64: buf.subarray(0, bytesRead).toString('base64'),
      size: readSize,
      originalSize: st.size,
      mimeType: readMime,
      kind,
      isProxy,
      previewPath: readPath,
    }
  } finally {
    await fh.close()
  }
}
