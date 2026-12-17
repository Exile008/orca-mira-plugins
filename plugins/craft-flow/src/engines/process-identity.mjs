// Stale-PID protection before any SIGTERM:
// A PID can be recycled after a Chrome process exits, so a runtime state file
// alone is never proof of ownership. Only a process whose live command line
// carries `--user-data-dir=<one of our isolated profile folders>` as a whole
// argument may be signalled.
//
// Four distinct outcomes:
//   'ours'    -> live command line matches our profile folder -> safe to signal
//   'foreign' -> live process is something else (reused PID)  -> NEVER signal
//   'gone'    -> process does not exist                       -> nothing to signal
//   'unknown' -> command line could not be read               -> leave untouched
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const SAFE_PROFILE_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/

export function isValidProfileId(profileId) {
  return typeof profileId === 'string' && SAFE_PROFILE_ID_RE.test(profileId)
}

export function profilesRootDir(configDir) {
  return join(resolve(String(configDir)), 'profiles')
}

export function profileDirFor(configDir, profileId) {
  if (!isValidProfileId(profileId)) {
    throw new Error(`无效的账号 Profile ID: ${String(profileId || '')}`)
  }
  return join(profilesRootDir(configDir), profileId)
}

/**
 * Read-only lookup of a process's command line.
 * Returns { status: 'ok', commandLine } | { status: 'gone' } | { status: 'unknown' }.
 */
export async function processCommandLine(pid, { timeoutMs = 3000 } = {}) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return { status: 'gone' }
  try {
    process.kill(n, 0)
  } catch (err) {
    if (err?.code === 'ESRCH') return { status: 'gone' }
    // EPERM means the process exists under another owner; fall through to read cmdline.
  }
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${n}').CommandLine`],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      )
      const line = stdout.trim()
      return line ? { status: 'ok', commandLine: line } : { status: 'gone' }
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(n), '-o', 'command='], {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    })
    const line = stdout.trim()
    return line ? { status: 'ok', commandLine: line } : { status: 'gone' }
  } catch (err) {
    if (process.platform !== 'win32' && err?.code === 1 && !String(err?.stdout || '').trim()) {
      return { status: 'gone' }
    }
    return { status: 'unknown' }
  }
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * True only when `commandLine` carries `--user-data-dir=<profileDir>` as a whole
 * argument (bare, value-quoted, or whole-arg-quoted). Prefix collisions such as
 * `profiles/p1` vs `profiles/p10` return false.
 */
export function commandLineMatchesProfile(commandLine, profileDir) {
  if (typeof commandLine !== 'string' || !commandLine || !profileDir) return false
  const dir = resolve(String(profileDir)).replace(/[\\/]+$/, '')
  const candidates = new Set([dir, dir + '/'])
  if (process.platform === 'win32') candidates.add(dir.replace(/\//g, '\\'))
  for (const c of candidates) {
    const q = escapeRegExp(c)
    const forms = [
      `--user-data-dir=${q}`,
      `--user-data-dir="${q}"`,
      `--user-data-dir='${q}'`,
      `"--user-data-dir=${q}"`,
    ]
    const re = new RegExp(`(?:^|\\s)(?:${forms.join('|')})(?=\\s|$)`)
    if (re.test(commandLine)) return true
  }
  return false
}

/**
 * Classifies ownership of `pid`: 'ours' | 'foreign' | 'gone' | 'unknown'.
 * Never throws; `readCommandLine` is injectable for tests.
 */
export async function identifyPid(pid, profileDirs, { readCommandLine = processCommandLine } = {}) {
  const dirs = (Array.isArray(profileDirs) ? profileDirs : [profileDirs]).filter(Boolean)
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return 'gone'
  if (!dirs.length) return 'foreign'
  let res
  try {
    res = await readCommandLine(n)
  } catch {
    return 'unknown'
  }
  if (!res || res.status === 'unknown') return 'unknown'
  if (res.status === 'gone') return 'gone'
  return dirs.some((d) => commandLineMatchesProfile(res.commandLine, d)) ? 'ours' : 'foreign'
}

/**
 * Extracts the per-instance DevTools UUID from `ws://127.0.0.1:<port>/devtools/browser/<uuid>`.
 */
export function browserInstanceId(webSocketDebuggerUrl) {
  const m = /\/devtools\/browser\/([A-Za-z0-9-]+)\s*$/.exec(String(webSocketDebuggerUrl || ''))
  return m ? m[1] : ''
}
