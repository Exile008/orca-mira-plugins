// Adapted from ZSeven-W/craft-flow (MIT License, Copyright (c) 2026 Fini Yang)
import fs from 'node:fs'
import path from 'node:path'
import { canonicalProject } from './flow-mac-start.mjs'
import { acquirePackLock, atomicWriteJson } from '../lib/fs-store.mjs'

export const trackingLifetime = 30 * 60_000
export const reviewDeadline = (job) => job.expires - trackingLifetime + 7 * 86400_000
const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
const isId = (value) => typeof value === 'string' && /^(?:mac|cdp)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0

function receipt(job, now) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return null
  const { id, url, mode, projectHash, titleHash, beforeHashes, expires, uncertain, mediaHash, candidateHash, reopened, tracking, woke, attempt } = job
  if (
    !isId(id) ||
    !url ||
    canonicalProject(url) !== url ||
    (mode !== 'image' && mode !== 'video') ||
    !isHash(projectHash) ||
    !isHash(titleHash) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(expires) ||
    expires <= 0 ||
    expires - now > trackingLifetime ||
    !Number.isSafeInteger(reviewDeadline(job)) ||
    typeof uncertain !== 'boolean' ||
    (attempt !== undefined && (!mediaHash || !Number.isSafeInteger(attempt) || attempt < 1)) ||
    (job.accountHash !== undefined && !isHash(job.accountHash)) ||
    (mediaHash !== undefined && !isHash(mediaHash)) ||
    (candidateHash !== undefined && (!isHash(candidateHash) || (mediaHash !== undefined && mediaHash !== candidateHash))) ||
    (reopened !== undefined && typeof reopened !== 'boolean') ||
    (tracking !== undefined && tracking !== true) ||
    (woke !== undefined && woke !== true) ||
    !Array.isArray(beforeHashes) ||
    beforeHashes.length > 1800
  ) {
    return null
  }
  const result = { id, url, mode, projectHash, titleHash, beforeHashes: [], expires, uncertain }
  for (let i = 0; i < beforeHashes.length; i++) {
    const hash = beforeHashes[i]
    if (!isHash(hash)) return null
    result.beforeHashes.push(hash)
  }
  if (mediaHash !== undefined) result.mediaHash = mediaHash
  if (candidateHash !== undefined) result.candidateHash = candidateHash
  if (reopened !== undefined) result.reopened = reopened
  if (tracking) result.tracking = true
  if (woke) result.woke = true
  if (attempt) result.attempt = attempt
  if (job.accountHash) result.accountHash = job.accountHash
  return result
}

function regular(info) {
  return info.isFile() && info.nlink === 1 && (typeof process.getuid !== 'function' || info.uid === process.getuid())
}

export function macReceipt(directory, writeJson = atomicWriteJson) {
  const file = path.join(directory, 'flow-pending.json')
  function checkDirectory() {
    const root = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (root && !root.isDirectory()) throw new Error('无法访问 Craft Flow 的本机数据目录。')
  }
  function readRecord(now) {
    try {
      checkDirectory()
      const entry = fs.lstatSync(file)
      if (!regular(entry) || !entry.size || entry.size > 144 * 1024 || (process.platform !== 'win32' && (entry.mode & 0o077))) {
        return null
      }
      const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try {
        const info = fs.fstatSync(fd)
        if (!regular(info) || entry.dev !== info.dev || entry.ino !== info.ino || entry.ctimeMs !== info.ctimeMs || entry.size !== info.size) {
          return null
        }
        const bytes = Buffer.allocUnsafe(info.size)
        if (fs.readSync(fd, bytes, 0, info.size, 0) !== info.size) return null
        const raw = JSON.parse(bytes.toString('utf8'))
        const valid = receipt(raw, now)
        return valid && Object.keys(valid).length === Object.keys(raw).length ? valid : null
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return null
    }
  }
  function saveRecord(job, now, manual) {
    const data = receipt(job, now)
    if (!data || now >= (manual ? reviewDeadline(data) : data.expires)) {
      throw new Error('无法保存这次 Flow 任务的恢复记录。')
    }
    checkDirectory()
    const entry = fs.lstatSync(file, { throwIfNoEntry: false })
    if (entry && !regular(entry)) throw new Error('无法写入 Flow 任务的恢复记录。')
    writeJson(file, data, 0o600)
  }
  function lock() {
    checkDirectory()
    return acquirePackLock(directory, 'flow-generation')
  }
  return {
    lock,
    read(now = Date.now()) {
      const job = readRecord(now)
      return job && now < job.expires ? job : null
    },
    readForReview(now = Date.now()) {
      const job = readRecord(now)
      if (!job || now < reviewDeadline(job)) return job
      let release
      try {
        release = lock()
        const current = readRecord(now)
        if (current && now >= reviewDeadline(current)) fs.rmSync(file, { force: true })
        else return current
      } catch {}
      finally {
        release?.()
      }
      return null
    },
    save(job, now = Date.now()) {
      saveRecord(job, now, false)
    },
    saveForReview(job, now = Date.now()) {
      saveRecord(job, now, true)
    },
    forget() {
      checkDirectory()
      fs.rmSync(file, { force: true })
    },
  }
}
