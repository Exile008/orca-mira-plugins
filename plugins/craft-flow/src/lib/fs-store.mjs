import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const POSIX = process.platform !== 'win32'
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

export function ensurePrivateDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!POSIX) return
  let st = fs.lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`数据目录不可用: ${dir}`)
  }
  if ((st.mode & 0o077) !== 0) {
    fs.chmodSync(dir, 0o700)
    st = fs.lstatSync(dir)
  }
  if (typeof process.getuid === 'function' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) {
    throw new Error(`数据目录权限不安全: ${dir}`)
  }
}

/**
 * Exclusive cross-process lockfile with PID liveness verification and
 * ownership token checks (adapted from ZSeven-W/craft-flow).
 */
export function acquirePackLock(baseDir, slug) {
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 })
  const safeSlug = String(slug || 'lock').replace(/[^a-zA-Z0-9._-]/g, '_')
  const lockPath = path.join(baseDir, `.lock-${safeSlug}`)
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() })

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd = null
    try {
      fd = fs.openSync(
        lockPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
        0o600,
      )
      fs.writeFileSync(fd, payload, 'utf8')
      fs.closeSync(fd)
      fd = null

      const isStillHeld = () => {
        try {
          const st = fs.lstatSync(lockPath)
          if (!st.isFile() || st.isSymbolicLink()) return false
          const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
          return parsed?.token === token
        } catch {
          return false
        }
      }

      const release = () => {
        try {
          if (isStillHeld()) fs.unlinkSync(lockPath)
        } catch {}
      }
      release.isStillHeld = isStillHeld
      release.token = token
      return release
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd) } catch {}
      }
      if (err?.code === 'EEXIST' && attempt === 0) {
        let stale = false
        try {
          const st = fs.lstatSync(lockPath)
          if (!st.isFile() || st.isSymbolicLink()) throw Object.assign(new Error('lock file invalid'), { code: 'PACK_LOCKED' })
          const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
          const holderPid = Number(parsed?.pid)
          if (
            Number.isInteger(holderPid) &&
            holderPid > 0 &&
            !isPidAlive(holderPid) &&
            Date.now() - st.mtimeMs > 15_000
          ) {
            stale = true
          }
        } catch (inspectErr) {
          if (inspectErr?.code === 'ENOENT') continue
          if (inspectErr?.code === 'PACK_LOCKED') throw inspectErr
        }
        if (stale) {
          try { fs.unlinkSync(lockPath) } catch {}
          continue
        }
      }
      throw Object.assign(new Error('当前已有另一个 Craft Flow 操作正在进行，请稍候。'), { code: 'PACK_LOCKED' })
    }
  }
  throw Object.assign(new Error('当前已有另一个 Craft Flow 操作正在进行，请稍候。'), { code: 'PACK_LOCKED' })
}

/**
 * Atomically writes JSON with O_EXCL | O_NOFOLLOW and optional preCommitCheck.
 */
export function atomicWriteJson(file, data, mode = 0o600, opts = {}) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  let fd = null
  try {
    fd = fs.openSync(
      tmp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
      mode,
    )
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8')
    fs.closeSync(fd)
    fd = null
    if (typeof opts?.preCommitCheck === 'function') {
      opts.preCommitCheck()
    }
    fs.renameSync(tmp, file)
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw err
  }
}
