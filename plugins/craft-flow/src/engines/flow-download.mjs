// Adapted from ZSeven-W/craft-flow (MIT License, Copyright (c) 2026 Fini Yang)
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const LIMIT = 128 * 1024 * 1024
const MUSIC_LIMIT = 64 * 1024 * 1024
const unavailable = '无法确认这次下载的原件。请将官网下载的图片或 MP4 手动导入成品库，无需重新生成。'
const musicUnavailable = '无法确认这次下载的配乐。请将下载的 MP3 或 WAV 手动导入成品库，无需重新生成。'
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0

export function flowDownloadName(title, mode = 'video', tile = false) {
  const clipped = tile && typeof title === 'string' && /^.{32}…$/u.test(title)
  if (typeof title !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]{0,159}$/u.test(clipped ? title.slice(0, -1) : title)) {
    throw new Error('无法匹配这件作品的文件名。请下载原件后手动导入。')
  }
  const prefix = title.normalize('NFC').trim().replace(/ +/g, '_') + '_'
  return (name) => {
    if (typeof name !== 'string') return false
    const normalized = name.normalize('NFC')
    const suffix =
      mode === 'image'
        ? /^[a-f0-9]{8}(?: \([1-9]\d{0,5}\))?\.(?:jpe?g|png|webp)$/
        : /^[a-f0-9]{8}(?: \([1-9]\d{0,5}\))?\.mp4$/
    return normalized.startsWith(prefix) && suffix.test(normalized.slice(prefix.length))
  }
}

function regular(info) {
  return (
    info.isFile() &&
    info.nlink === 1 &&
    info.size > 0 &&
    info.size <= LIMIT &&
    (typeof process.getuid !== 'function' || info.uid === process.getuid())
  )
}

function sameFile(a, b) {
  return regular(b) && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

function copyOriginal(file, expected, output, mode = 'video') {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (!sameFile(expected, fs.fstatSync(fd))) throw new Error(unavailable)
    const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, expected.size))
    const dest = fs.openSync(output, 'wx', 0o600)
    try {
      let offset = 0
      while (offset < expected.size) {
        const bytes = fs.readSync(fd, buffer, 0, Math.min(buffer.length, expected.size - offset), offset)
        if (!bytes || (mode === 'video' && !offset && (bytes < 12 || buffer.toString('latin1', 4, 8) !== 'ftyp'))) {
          throw new Error(unavailable)
        }
        if (fs.writeSync(dest, buffer, 0, bytes) !== bytes) throw new Error(unavailable)
        offset += bytes
      }
      if (!sameFile(expected, fs.fstatSync(fd)) || !sameFile(expected, fs.lstatSync(file))) throw new Error(unavailable)
    } finally {
      fs.closeSync(dest)
    }
  } finally {
    fs.closeSync(fd)
  }
}

export function copyNamedFlowDownload({ title, filename, mode, started }, output, directory = path.join(os.homedir(), 'Downloads')) {
  try {
    if (
      !['image', 'video'].includes(mode) ||
      !Number.isFinite(started) ||
      !flowDownloadName(title, mode)(filename) ||
      !fs.lstatSync(directory).isDirectory()
    ) {
      throw new Error()
    }
    const file = path.join(directory, filename)
    const info = fs.lstatSync(file)
    if (!regular(info) || info.birthtimeMs < started || info.mtimeMs < started || (mode === 'image' && info.size > 6 * 1024 * 1024)) {
      throw new Error()
    }
    copyOriginal(file, info, output, mode)
  } catch {
    throw new Error('未找到这次下载的作品。请将下载的原图或 MP4 手动导入成品库，无需重新生成。')
  }
}

export function watchFlowOriginal(
  title,
  output,
  { signal, mode = 'video', tile = false, directory = path.join(os.homedir(), 'Downloads'), timeout = 60_000 } = {},
) {
  signal?.throwIfAborted()
  if (mode !== 'image' && mode !== 'video') throw new Error(unavailable)
  const matches = flowDownloadName(title, mode, tile)
  return watchOriginal(matches, output, { signal, mode, directory, timeout })
}

export function watchMusicOriginal(
  title,
  output,
  { signal, format = 'mp3', directory = path.join(os.homedir(), 'Downloads'), timeout = 60_000 } = {},
) {
  signal?.throwIfAborted()
  if (
    (format !== 'mp3' && format !== 'wav') ||
    typeof title !== 'string' ||
    !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _'’&,()+-]{0,159}$/u.test(title) ||
    title.trim() !== title ||
    / \(\d+\)$/.test(title)
  ) {
    throw new Error(musicUnavailable)
  }
  const expected = title.normalize('NFC')
  function matches(name) {
    if (typeof name !== 'string' || !name.endsWith('.' + format)) return false
    const stem = name.slice(0, -4).normalize('NFC')
    return stem === expected || (stem.startsWith(expected) && /^ \([1-9]\d{0,5}\)$/.test(stem.slice(expected.length)))
  }
  return watchOriginal(matches, output, { signal, mode: 'music', directory, timeout })
}

function watchOriginal(matches, output, { signal, mode, directory, timeout }) {
  const music = mode === 'music'
  const maxBytes = music ? MUSIC_LIMIT : mode === 'image' ? 6 * 1024 * 1024 : LIMIT
  const start = Date.now()
  const limit = Math.min(timeout, 60_000)
  let watcher
  let deadline
  let settle
  let candidate
  let stopped = false
  let resolve
  let reject
  const result = new Promise((ok, fail) => {
    resolve = ok
    reject = fail
  })
  result.catch(() => {})
  function stop(error) {
    if (stopped) return
    stopped = true
    clearTimeout(deadline)
    clearTimeout(settle)
    watcher?.close()
    signal?.removeEventListener('abort', cancel)
    if (error) reject(error)
    else resolve()
  }
  const cancel = () => stop(new Error(music ? musicUnavailable : unavailable))
  function inspect(name) {
    if (stopped || !matches(name)) return
    try {
      const file = path.join(directory, name)
      const info = fs.lstatSync(file, { throwIfNoEntry: false })
      if (!info || info.birthtimeMs < start || info.mtimeMs < start || !info.size) return
      if (
        !regular(info) ||
        info.size > maxBytes ||
        (candidate && (candidate.name !== name || candidate.dev !== info.dev || candidate.ino !== info.ino))
      ) {
        return cancel()
      }
      candidate = { name, dev: info.dev, ino: info.ino }
      clearTimeout(settle)
      settle = setTimeout(() => {
        if (stopped) return
        try {
          if (Date.now() >= start + limit || !sameFile(info, fs.lstatSync(file))) return cancel()
          watcher.close()
          copyOriginal(file, info, output, mode)
          stop()
        } catch {
          cancel()
        }
      }, 650)
    } catch {
      cancel()
    }
  }
  try {
    if (!fs.lstatSync(directory).isDirectory()) throw new Error()
    watcher = fs.watch(directory, { recursive: false }, (_, name) => inspect(name))
    watcher.on('error', cancel)
  } catch {
    throw new Error(music ? musicUnavailable : '无法接收「下载」文件夹中的原片。请下载后手动导入。')
  }
  deadline = setTimeout(
    () =>
      stop(
        new Error(
          music
            ? '60 秒内未收到配乐。请将下载的 MP3 或 WAV 手动导入成品库，无需重新生成。'
            : '60 秒内未收到原件。请检查 Chrome 下载位置，或将作品手动导入成品库。',
        ),
      ),
    limit,
  )
  signal?.addEventListener('abort', cancel, { once: true })
  return { result, cancel }
}
