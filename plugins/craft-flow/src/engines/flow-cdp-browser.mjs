// Zero-dependency native Chrome CDP browser manager for Craft Flow.
// Modeled on muse-browser v0.8.1: persistent CDP connection, 10-min idle auto-reap,
// strict stale-PID verification, isolated multi-Gmail profiles, visible login -> headless handoff,
// and exact CDP Browser.setDownloadBehavior direct downloads.
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { browserInstanceId, identifyPid, processCommandLine } from './process-identity.mjs'

export const FLOW_ORIGIN = 'https://flow.google.com'
export const FLOW_HOME_URL = 'https://flow.google.com/'
export const FLOW_MUSIC_URL = 'https://www.flowmusic.app/'

const DEFAULT_IDLE_REAP_MS = (() => {
  const v = Number(process.env.CRAFT_FLOW_IDLE_REAP_MS ?? 10 * 60 * 1000)
  if (!(v > 0)) return 0
  return Math.max(v, 30_000)
})()
const DEFAULT_CDP_IDLE_CLOSE_MS = Number(process.env.CRAFT_FLOW_CDP_IDLE_MS ?? 60_000)
const DISK_CACHE_BYTES = Number(process.env.CRAFT_FLOW_CHROME_DISK_CACHE_BYTES ?? 48 * 1024 * 1024)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Moves mouse cursor to `(x, y)` via native CDP `Input.dispatchMouseEvent`.
 */
export async function cdpMoveMouse(cdp, x, y, { delayMs = 40, sleep: sleepFn = sleep } = {}) {
  const px = Math.round(Number(x) || 0)
  const py = Math.round(Number(y) || 0)
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py })
  if (delayMs > 0) await sleepFn(delayMs)
  return { x: px, y: py }
}

/**
 * Executes a real trusted (`isTrusted: true`) mouse click via CDP
 * (`mouseMoved` -> `mousePressed` -> `mouseReleased`).
 */
export async function cdpClickPoint(
  cdp,
  x,
  y,
  { button = 'left', clickCount = 1, moveDelayMs = 60, pressDelayMs = 40, sleep: sleepFn = sleep } = {},
) {
  const px = Math.round(Number(x) || 0)
  const py = Math.round(Number(y) || 0)
  const btn = button === 'right' ? 'right' : 'left'
  const buttons = btn === 'right' ? 2 : 1
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py })
  if (moveDelayMs > 0) await sleepFn(moveDelayMs)
  await cdp.call('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: px,
    y: py,
    button: btn,
    buttons,
    clickCount,
  })
  if (pressDelayMs > 0) await sleepFn(pressDelayMs)
  await cdp.call('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: px,
    y: py,
    button: btn,
    buttons: 0,
    clickCount,
  })
  return { x: px, y: py, button: btn }
}

/**
 * Clicks an editor (e.g. ProseMirror `[role="textbox"]`) to focus it, selects all
 * (`Meta+A` on macOS / `Control+A` elsewhere) + `Backspace` to clear existing text,
 * and inserts `text` via real CDP `Input.insertText`.
 */
export async function cdpClearAndInsertText(
  cdp,
  x,
  y,
  text,
  { platform = process.platform, sleep: sleepFn = sleep, skipClear = false } = {},
) {
  await cdpClickPoint(cdp, x, y, { button: 'left', clickCount: 1, sleep: sleepFn })
  await sleepFn(80)
  if (!skipClear) {
    const isMac = platform === 'darwin'
    const selectModifiers = isMac ? 4 : 2 // 4 = Meta (Cmd), 2 = Control
    await cdp.call('Input.dispatchKeyEvent', {
      type: 'keyDown',
      modifiers: selectModifiers,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      commands: ['selectAll'],
    })
    await cdp.call('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: selectModifiers,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
    })
    await sleepFn(40)
    await cdp.call('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    })
    await cdp.call('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    })
    await sleepFn(50)
  }
  const value = String(text ?? '')
  if (value) {
    await cdp.call('Input.insertText', { text: value })
  }
  await sleepFn(80)
  return { ok: true, length: value.length }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

export function resolveChromeBinary(fileExists = existsSync) {
  const envBin = process.env.CRAFT_FLOW_CHROME_BIN || process.env.CHROME_BIN
  if (envBin && fileExists(envBin)) return envBin
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
          ]
  for (const c of candidates) {
    if (fileExists(c)) return c
  }
  return null
}

/**
 * Builds Chrome launch arguments for isolated profile mode.
 * Security / anti-detection invariant: NEVER passes `--enable-automation`.
 */
export function buildChromeArgs({ profileDir, cacheDir, port, headless, startUrl = FLOW_HOME_URL }) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-blink-features=AutomationControlled',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-breakpad',
    '--no-pings',
  ]
  if (cacheDir) {
    args.push(`--disk-cache-dir=${cacheDir}`, `--disk-cache-size=${DISK_CACHE_BYTES}`, `--media-cache-size=${DISK_CACHE_BYTES}`)
  }
  if (headless) {
    args.push(
      '--headless=new',
      '--disable-gpu',
      '--mute-audio',
      '--disable-extensions',
      '--renderer-process-limit=2',
      '--window-size=1366,900',
      startUrl,
    )
  } else {
    args.push('--window-size=1200,840', startUrl)
  }
  return args
}

/**
 * Persistent CDP WebSocket session with method RPC + event subscription support.
 */
export class CdpSession {
  constructor(wsUrl, { idleCloseMs = DEFAULT_CDP_IDLE_CLOSE_MS, WebSocketImpl = globalThis.WebSocket } = {}) {
    this.wsUrl = wsUrl
    this.WebSocketImpl = WebSocketImpl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map() // eventMethod -> Set<fn>
    this.opening = null
    this.idleCloseMs = idleCloseMs
    this.idleTimer = null
    this.calls = 0
    this.connects = 0
  }

  #failAll(message) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(message))
    }
    this.pending.clear()
  }

  #armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.idleCloseMs > 0 && this.listeners.size === 0) {
      this.idleTimer = setTimeout(() => {
        if (this.pending.size === 0 && this.listeners.size === 0) this.close()
      }, this.idleCloseMs)
      this.idleTimer.unref?.()
    }
  }

  onEvent(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set())
    this.listeners.get(method).add(handler)
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    return () => this.offEvent(method, handler)
  }

  offEvent(method, handler) {
    const set = this.listeners.get(method)
    if (!set) return
    set.delete(handler)
    if (set.size === 0) this.listeners.delete(method)
    if (this.pending.size === 0 && this.listeners.size === 0) this.#armIdle()
  }

  open() {
    if (this.ws && this.ws.readyState === 1) return Promise.resolve()
    if (this.opening) return this.opening
    this.opening = new Promise((resolve, reject) => {
      let ws
      try {
        ws = new this.WebSocketImpl(this.wsUrl)
      } catch (err) {
        reject(err)
        return
      }
      const connectTimer = setTimeout(() => {
        try {
          ws.close()
        } catch {}
        reject(new Error('CDP connect timeout'))
      }, 8000)
      ws.onopen = () => {
        clearTimeout(connectTimer)
        this.ws = ws
        this.connects++
        resolve()
      }
      ws.onmessage = (ev) => {
        let msg
        try {
          msg = JSON.parse(String(ev.data))
        } catch {
          return
        }
        if (msg.id === undefined) {
          if (msg.method) {
            const set = this.listeners.get(msg.method)
            if (set) {
              for (const fn of Array.from(set)) {
                try {
                  fn(msg.params || {})
                } catch {}
              }
            }
          }
          return
        }
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else p.resolve(msg.result)
        if (this.pending.size === 0) this.#armIdle()
      }
      ws.onerror = () => {
        clearTimeout(connectTimer)
        if (this.ws !== ws) reject(new Error('CDP WebSocket error'))
        this.ws = null
        this.#failAll('CDP WebSocket error')
      }
      ws.onclose = () => {
        clearTimeout(connectTimer)
        if (this.ws !== ws) reject(new Error('CDP WebSocket closed'))
        this.ws = null
        this.#failAll('CDP WebSocket closed before reply')
      }
    }).finally(() => {
      this.opening = null
    })
    return this.opening
  }

  async call(method, params = {}, timeoutMs = 25_000) {
    await this.open()
    if (this.idleTimer) clearTimeout(this.idleTimer)
    const id = this.nextId++
    this.calls++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
        if (this.pending.size === 0) this.#armIdle()
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  close() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        ws.close()
      } catch {}
    }
    this.#failAll('CDP session closed')
    this.listeners.clear()
  }
}

export function createCdpBrowserManager({
  profileStore,
  idleReapMs = DEFAULT_IDLE_REAP_MS,
  cdpIdleCloseMs = DEFAULT_CDP_IDLE_CLOSE_MS,
  log = () => {},
  spawn = nodeSpawn,
  kill = (pid, signal) => process.kill(pid, signal),
  readCommandLine = processCommandLine,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  resolveChrome = resolveChromeBinary,
  getPort = getFreePort,
  now = Date.now,
} = {}) {
  const tmpDir = path.join(profileStore.paths.configDir, 'tmp')

  // Active in-memory connection (kept for one profile at a time to conserve RAM)
  let active = null // { profileId, port, mode, wsUrl, browserWsUrl, browserId, targetId, url }
  let pageSession = null
  let browserSession = null
  let lastUsedAt = 0
  let lastTouchAt = 0
  let reapTimer = null

  async function fetchJson(url, timeoutMs = 2500) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const res = await fetchImpl(url, { signal: ac.signal })
      if (!res.ok) return null
      return await res.json()
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  function cdpOnce(wsUrl, method, params = {}, timeoutMs = 5000) {
    const s = new CdpSession(wsUrl, { idleCloseMs: 0, WebSocketImpl })
    return s.call(method, params, timeoutMs).finally(() => s.close())
  }

  async function readRuntimeState(profileId) {
    try {
      const txt = await readFile(profileStore.getRuntimeStateFile(profileId), 'utf8')
      const parsed = JSON.parse(txt)
      if (parsed && typeof parsed.port === 'number') return parsed
    } catch {}
    return null
  }

  async function writeRuntimeState(profileId, st) {
    const file = profileStore.getRuntimeStateFile(profileId)
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, JSON.stringify({ ...st, profileId, updatedAt: now() }, null, 2) + '\n', 'utf8')
  }

  async function clearRuntimeState(profileId) {
    await rm(profileStore.getRuntimeStateFile(profileId), { force: true }).catch(() => {})
  }

  async function clearRuntimeStateIf(profileId, expected) {
    const cur = await readRuntimeState(profileId)
    if (cur && (cur.port !== expected.port || cur.pid !== expected.pid)) return false
    await clearRuntimeState(profileId)
    return true
  }

  async function getBrowserVersion(port) {
    return fetchJson(`http://127.0.0.1:${port}/json/version`, 2500)
  }

  async function listTargets(port) {
    const arr = await fetchJson(`http://127.0.0.1:${port}/json/list`, 2500)
    return Array.isArray(arr) ? arr : null
  }

  async function isRecordedBrowser(st, ver, identity) {
    if (!ver?.webSocketDebuggerUrl) return false
    if (st.browserId) return browserInstanceId(ver.webSocketDebuggerUrl) === st.browserId
    return identity === 'ours'
  }

  function dropConnection() {
    if (pageSession) pageSession.close()
    if (browserSession) browserSession.close()
    pageSession = null
    browserSession = null
    active = null
  }

  function armReap() {
    if (!(idleReapMs > 0)) return
    if (reapTimer) clearTimeout(reapTimer)
    reapTimer = setTimeout(async () => {
      reapTimer = null
      if (!active || active.mode === 'login') return
      const idleHere = pageSession && pageSession.pending.size > 0 ? 0 : now() - lastUsedAt
      if (idleHere < idleReapMs - 50) {
        armReap()
        return
      }
      const profileId = active.profileId
      try {
        const st = await stat(profileStore.getRuntimeStateFile(profileId))
        if (now() - st.mtimeMs < idleReapMs - 50) {
          armReap()
          return
        }
      } catch {
        dropConnection()
        return
      }
      log(`后台静默 Chrome 空闲超过 ${Math.round(idleReapMs / 60_000)} 分钟，自动回收释放内存 (${profileId})`)
      await stopProfileEngine(profileId).catch(() => {})
    }, idleReapMs + 100)
    reapTimer.unref?.()
  }

  async function touch(profileId) {
    const ts = now()
    lastUsedAt = ts
    if (ts - lastTouchAt < 5000) return
    lastTouchAt = ts
    if (profileId) {
      const t = new Date(ts)
      await utimes(profileStore.getRuntimeStateFile(profileId), t, t).catch(() => {})
    }
    armReap()
  }

  /**
   * Stops the Chrome instance recorded for `profileId`.
   * Strict stale-PID guard:
   * - Never sends Browser.close unless DevTools browserId matches.
   * - Never sends SIGTERM unless live process command line matches our isolated `--user-data-dir`.
   * - If PID identity is 'unknown', leaves record intact and returns `{ stopped: false }`.
   */
  async function stopProfileEngine(profileId) {
    if (active?.profileId === profileId) {
      dropConnection()
      if (reapTimer) {
        clearTimeout(reapTimer)
        reapTimer = null
      }
    }
    const st = await readRuntimeState(profileId)
    if (!st) return { stopped: true, alreadyStopped: true }

    const knownDirs = profileStore.allKnownProfileDirs()
    let identity = st.pid ? await identifyPid(st.pid, knownDirs, { readCommandLine }) : 'gone'
    if (identity === 'unknown') {
      log(`无法读取 pid ${st.pid} 命令行，保留 runtime 记录，拒绝盲杀`)
      return { stopped: false, reason: 'unknown-identity', identity }
    }

    const ver = await getBrowserVersion(st.port)
    const recorded = await isRecordedBrowser(st, ver, identity)
    let closedViaCdp = false
    let signalled = false

    if (ver?.webSocketDebuggerUrl && !recorded) {
      log(`端口 ${st.port} 上的浏览器不是本插件登记实例，跳过 Browser.close`)
    }
    if (recorded) {
      await cdpOnce(ver.webSocketDebuggerUrl, 'Browser.close', {}, 4000).catch(() => {})
      closedViaCdp = true
      for (let i = 0; i < 15; i++) {
        const alive = await getBrowserVersion(st.port)
        if (!alive) break
        await sleep(150)
      }
      identity = await identifyPid(st.pid, knownDirs, { readCommandLine })
      if (identity === 'unknown') {
        await clearRuntimeStateIf(profileId, st)
        return { stopped: true, closedViaCdp, signalled: false, identity }
      }
    }

    if (identity === 'ours') {
      try {
        kill(st.pid, 'SIGTERM')
        signalled = true
      } catch {}
    } else if (identity === 'foreign') {
      log(`pid ${st.pid} 已被其他进程复用（命令行不含隔离资料目录），绝不发送 SIGTERM，仅清理过期记录`)
    }

    await clearRuntimeStateIf(profileId, st)
    return { stopped: true, closedViaCdp, signalled, identity }
  }

  async function stopAllEngines() {
    dropConnection()
    if (reapTimer) {
      clearTimeout(reapTimer)
      reapTimer = null
    }
    const state = profileStore.getState()
    const results = []
    for (const p of state.profiles) {
      const res = await stopProfileEngine(p.id).catch((err) => ({ stopped: false, error: err?.message }))
      results.push({ profileId: p.id, ...res })
    }
    return results
  }

  async function spawnChrome(profileId, { headless, startUrl = FLOW_HOME_URL }) {
    const bin = resolveChrome()
    if (!bin) {
      throw new Error('未找到本机 Google Chrome / Chromium。请先安装 Google Chrome，或通过环境变量 CRAFT_FLOW_CHROME_BIN 指定路径。')
    }
    // Stop any other running profile browser to keep memory footprint low.
    if (active && active.profileId !== profileId) {
      await stopProfileEngine(active.profileId).catch(() => {})
    }

    const profileDir = profileStore.getProfileDir(profileId)
    const cacheDir = profileStore.getCacheDir(profileId)
    await mkdir(profileDir, { recursive: true, mode: 0o700 })
    await mkdir(cacheDir, { recursive: true, mode: 0o700 })
    await mkdir(tmpDir, { recursive: true, mode: 0o700 })

    const port = await getPort()
    const args = buildChromeArgs({ profileDir, cacheDir, port, headless, startUrl })

    let spawnError = null
    const child = spawn(bin, args, {
      stdio: 'ignore',
      detached: true,
      env: { ...process.env, TMPDIR: tmpDir },
    })
    child.on('error', (err) => {
      spawnError = err
    })
    child.unref?.()

    let targets = null
    for (let i = 0; i < 50; i++) {
      if (spawnError) break
      targets = await listTargets(port)
      if (targets && targets.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break
      await sleep(150)
    }
    if (spawnError || !targets || !targets.length) {
      try {
        child.kill('SIGTERM')
      } catch {}
      throw new Error(spawnError ? `Chrome 启动失败：${spawnError.message || spawnError}` : 'Chrome CDP 启动超时，请重试。')
    }

    const ver = await getBrowserVersion(port)
    const browserId = browserInstanceId(ver?.webSocketDebuggerUrl)
    if (!browserId) {
      try {
        child.kill('SIGTERM')
      } catch {}
      throw new Error('Chrome 未返回有效的 DevTools 实例 ID，无法安全管理，已终止启动。')
    }

    const state = {
      pid: child.pid,
      port,
      mode: headless ? 'headless' : 'login',
      bin,
      profileId,
      profileDir,
      browserId,
      browserWsUrl: ver.webSocketDebuggerUrl,
    }
    await writeRuntimeState(profileId, state)
    lastTouchAt = now()
    lastUsedAt = now()
    return { state, targets }
  }

  function pickFlowTarget(targets, preferredOrigin = FLOW_ORIGIN) {
    const pages = (targets || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    return (
      pages.find((t) => typeof t.url === 'string' && t.url.startsWith(preferredOrigin)) ||
      pages.find((t) => typeof t.url === 'string' && /^https?:\/\//.test(t.url)) ||
      pages[0] ||
      null
    )
  }

  async function ensureConnected(profileId, { allowSpawn = true, startUrl = FLOW_HOME_URL } = {}) {
    if (active && active.profileId === profileId && pageSession) {
      const ver = await getBrowserVersion(active.port)
      if (ver?.webSocketDebuggerUrl && browserInstanceId(ver.webSocketDebuggerUrl) === active.browserId) {
        if (active.mode === 'login') {
          const liveTargets = await listTargets(active.port)
          const preferred = pickFlowTarget(liveTargets)
          if (preferred && preferred.id === active.targetId) {
            if (preferred.url) active.url = preferred.url
            return active
          }
          dropConnection()
        } else {
          return active
        }
      } else {
        dropConnection()
      }
    } else if (active && active.profileId !== profileId) {
      dropConnection()
    }

    const knownDirs = profileStore.allKnownProfileDirs()
    let st = await readRuntimeState(profileId)
    let targets = null
    let ver = null

    if (st) {
      ver = await getBrowserVersion(st.port)
      const identity = ver?.webSocketDebuggerUrl && !st.browserId
        ? await identifyPid(st.pid, knownDirs, { readCommandLine })
        : 'unknown'
      if (ver?.webSocketDebuggerUrl && (await isRecordedBrowser(st, ver, identity))) {
        targets = await listTargets(st.port)
      }
    }

    if (!targets) {
      if (!allowSpawn) return null
      const spawned = await spawnChrome(profileId, { headless: true, startUrl })
      st = spawned.state
      targets = spawned.targets
      ver = { webSocketDebuggerUrl: st.browserWsUrl }
      await sleep(1200)
      targets = (await listTargets(st.port)) || targets
    }

    const target = pickFlowTarget(targets)
    if (!target) throw new Error('后台静默 Chrome 未找到可用的 Google Flow 页面标签。')

    active = {
      profileId,
      port: st.port,
      mode: st.mode || 'headless',
      wsUrl: target.webSocketDebuggerUrl,
      browserWsUrl: ver?.webSocketDebuggerUrl || st.browserWsUrl || '',
      browserId: st.browserId,
      targetId: target.id,
      url: target.url || startUrl,
    }
    pageSession = new CdpSession(active.wsUrl, { idleCloseMs: cdpIdleCloseMs, WebSocketImpl })
    if (active.browserWsUrl) {
      browserSession = new CdpSession(active.browserWsUrl, { idleCloseMs: cdpIdleCloseMs, WebSocketImpl })
    }
    armReap()
    return active
  }

  async function evaluate(profileId, expression, { timeoutMs = 25_000, allowSpawn = true, startUrl = FLOW_HOME_URL } = {}) {
    await touch(profileId)
    const runOnce = async () => {
      const conn = await ensureConnected(profileId, { allowSpawn, startUrl })
      if (!conn) throw new Error('后台静默浏览器未运行。')
      const res = await pageSession.call(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        timeoutMs,
      )
      if (res?.exceptionDetails) {
        const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面脚本执行异常'
        throw new Error(msg)
      }
      return { value: res?.result?.value, conn }
    }
    try {
      const out = await runOnce()
      lastUsedAt = now()
      return out
    } catch (err) {
      if (/WebSocket|CDP connect|closed|ECONNREFUSED|fetch failed/i.test(String(err?.message || err))) {
        dropConnection()
        const out = await runOnce()
        lastUsedAt = now()
        return out
      }
      throw err
    }
  }

  async function insertText(profileId, text, { timeoutMs = 15_000 } = {}) {
    await touch(profileId)
    const conn = await ensureConnected(profileId, { allowSpawn: false })
    if (!conn) throw new Error('后台静默浏览器未运行。')
    await pageSession.call('Input.insertText', { text: String(text ?? '') }, timeoutMs)
    lastUsedAt = now()
    return { ok: true }
  }

  async function moveMouse(profileId, x, y, opts = {}) {
    await touch(profileId)
    const conn = await ensureConnected(profileId, { allowSpawn: false })
    if (!conn) throw new Error('后台静默浏览器未运行。')
    const out = await cdpMoveMouse(pageSession, x, y, opts)
    lastUsedAt = now()
    return out
  }

  async function clickPoint(profileId, x, y, opts = {}) {
    await touch(profileId)
    const conn = await ensureConnected(profileId, { allowSpawn: false })
    if (!conn) throw new Error('后台静默浏览器未运行。')
    const out = await cdpClickPoint(pageSession, x, y, opts)
    lastUsedAt = now()
    return out
  }

  async function clearAndInsertText(profileId, x, y, text, opts = {}) {
    await touch(profileId)
    const conn = await ensureConnected(profileId, { allowSpawn: false })
    if (!conn) throw new Error('后台静默浏览器未运行。')
    const out = await cdpClearAndInsertText(pageSession, x, y, text, opts)
    lastUsedAt = now()
    return out
  }

  async function navigate(profileId, url, { waitMs = 1800, timeoutMs = 25_000 } = {}) {
    await touch(profileId)
    const conn = await ensureConnected(profileId, { allowSpawn: true, startUrl: url })
    await pageSession.call('Page.enable', {}, 8000).catch(() => {})
    await pageSession.call('Page.navigate', { url }, timeoutMs)
    if (waitMs > 0) await sleep(waitMs)
    const freshTargets = await listTargets(conn.port)
    const updated = (freshTargets || []).find((t) => t.id === conn.targetId)
    if (updated?.url) active.url = updated.url
    lastUsedAt = now()
    return active
  }

  /**
   * Opens a visible real Chrome window (never `--enable-automation`) on the profile
   * so the user can sign in to Google Flow or complete any CAPTCHA / 2FA challenge.
   */
  async function startVisibleLogin(profileId, { url = FLOW_HOME_URL } = {}) {
    const stopped = await stopProfileEngine(profileId)
    if (!stopped.stopped) {
      throw new Error('无法安全确认上一个后台进程状态，暂未打开登录窗口，请稍后重试。')
    }
    const { state } = await spawnChrome(profileId, { headless: false, startUrl: url })
    return {
      ok: true,
      mode: 'login',
      profileId,
      port: state.port,
      pid: state.pid,
      profileDir: state.profileDir,
    }
  }

  /**
   * Closes the visible login window gracefully (flushing cookies/IndexedDB to disk)
   * and starts the headless silent Chrome on the exact same profile directory.
   */
  async function switchToHeadless(profileId, { startUrl = FLOW_HOME_URL } = {}) {
    const stopped = await stopProfileEngine(profileId)
    if (!stopped.stopped) {
      throw new Error('无法安全关闭登录窗口，请先手动关闭登录窗口再重试。')
    }
    await sleep(300)
    const { state } = await spawnChrome(profileId, { headless: true, startUrl })
    await sleep(1200)
    const conn = await ensureConnected(profileId, { allowSpawn: false })
    return { ok: true, mode: 'headless', profileId, port: state.port, conn }
  }

  /**
   * Configures exact Chrome CDP download directory & events so originals land directly
   * in `downloadPath` (e.g. `~/Downloads/CraftFlow/<项目名>/`).
   */
  async function setDownloadBehavior(profileId, downloadPath, { behavior = 'allowAndName', eventsEnabled = true } = {}) {
    await ensureConnected(profileId, { allowSpawn: true })
    await mkdir(downloadPath, { recursive: true })
    const params = { behavior, downloadPath, eventsEnabled }
    const sess = browserSession || pageSession
    try {
      await sess.call('Browser.setDownloadBehavior', params, 10_000)
      return { ok: true, method: 'Browser.setDownloadBehavior', params }
    } catch {
      await pageSession.call('Page.setDownloadBehavior', { behavior: behavior === 'allowAndName' ? 'allow' : behavior, downloadPath }, 10_000)
      return { ok: true, method: 'Page.setDownloadBehavior', params }
    }
  }

  /**
   * Executes `triggerFn()` after arming CDP download behavior + event listeners,
   * returning `{ guid, suggestedFilename, downloadedPath }` once Chrome finishes writing.
   */
  async function captureDownload(profileId, downloadPath, triggerFn, { timeoutMs = 90_000, behavior = 'allowAndName' } = {}) {
    await touch(profileId)
    await ensureConnected(profileId, { allowSpawn: true })
    const cfg = await setDownloadBehavior(profileId, downloadPath, { behavior, eventsEnabled: true })
    const sess = cfg.method === 'Browser.setDownloadBehavior' && browserSession ? browserSession : pageSession

    let targetGuid = null
    let suggestedFilename = ''
    let settled = false

    return await new Promise((resolve, reject) => {
      let timer = null
      const unsubs = []

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        for (const fn of unsubs) {
          try {
            fn()
          } catch {}
        }
      }

      const done = (err, value) => {
        if (settled) return
        settled = true
        cleanup()
        if (err) reject(err)
        else resolve(value)
      }

      const onBegin = (params) => {
        if (!params?.guid) return
        if (!targetGuid) {
          targetGuid = String(params.guid)
          suggestedFilename = String(params.suggestedFilename || '')
        }
      }

      const onProgress = (params) => {
        if (!params?.guid) return
        if (targetGuid && params.guid !== targetGuid) return
        if (!targetGuid) targetGuid = String(params.guid)
        if (params.state === 'completed') {
          const filename = behavior === 'allowAndName' ? targetGuid : suggestedFilename || targetGuid
          const resolvedFilePath =
            typeof params.filePath === 'string' && params.filePath.trim()
              ? params.filePath.trim()
              : path.join(downloadPath, filename)
          done(null, {
            guid: targetGuid,
            suggestedFilename,
            downloadedPath: resolvedFilePath,
            downloadPath,
            behavior,
          })
        } else if (params.state === 'canceled') {
          done(new Error('Google Flow 原件下载已取消，请重试。'))
        }
      }

      unsubs.push(sess.onEvent('Browser.downloadWillBegin', onBegin))
      unsubs.push(sess.onEvent('Browser.downloadProgress', onProgress))
      if (pageSession && pageSession !== sess) {
        unsubs.push(pageSession.onEvent('Page.downloadWillBegin', onBegin))
        unsubs.push(pageSession.onEvent('Page.downloadProgress', onProgress))
      }

      timer = setTimeout(() => {
        done(new Error('等待 Google Flow 原件下载超时，请重试或手动下载后导入成品库。'))
      }, timeoutMs)

      const dlCtx = {
        hasStarted: () => Boolean(targetGuid),
        isCompleted: () => settled,
      }

      Promise.resolve()
        .then(() => triggerFn(dlCtx))
        .catch((err) => done(err))
    })
  }

  async function getRunningStatus(profileId) {
    const st = await readRuntimeState(profileId)
    if (!st) return { running: false, mode: 'stopped', port: null, profileId }
    const ver = await getBrowserVersion(st.port)
    const knownDirs = profileStore.allKnownProfileDirs()
    const identity = ver?.webSocketDebuggerUrl && !st.browserId
      ? await identifyPid(st.pid, knownDirs, { readCommandLine })
      : 'unknown'
    const alive = Boolean(ver?.webSocketDebuggerUrl) && (await isRecordedBrowser(st, ver, identity))
    return {
      running: alive,
      mode: alive ? st.mode || 'headless' : 'stopped',
      port: alive ? st.port : null,
      profileId,
    }
  }

  return {
    ensureConnected,
    evaluate,
    insertText,
    moveMouse,
    clickPoint,
    clearAndInsertText,
    navigate,
    startVisibleLogin,
    switchToHeadless,
    stopProfileEngine,
    stopAllEngines,
    setDownloadBehavior,
    captureDownload,
    getRunningStatus,
    touch,
    stats: () => ({
      activeProfileId: active?.profileId || null,
      mode: active?.mode || 'stopped',
      cdpConnects: pageSession?.connects || 0,
      cdpCalls: pageSession?.calls || 0,
      hasPage: Boolean(active),
    }),
  }
}
