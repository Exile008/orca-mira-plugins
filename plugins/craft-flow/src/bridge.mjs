// Mutual-auth HMAC-SHA256 loopback HTTP bridge for Craft Flow Orca plugin.
// Adapted from the hardened loopback bridge architecture in orca-mira-plugins.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const BRIDGE_PROTOCOL = 1
export const BRIDGE_HANDLE_NAME = 'bridge.json'
export const DEFAULT_BRIDGE_HANDLE_DIR = join(homedir(), '.config', 'orca-craft-flow')
const MAX_BODY_BYTES = 1024 * 1024
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const CALL_TIMEOUT_MS = 60_000
const HELLO_PREFIX = 'craft-flow-bridge-hello:'

export const BRIDGE_METHODS = Object.freeze([
  'flow_status',
  'flow_list_accounts',
  'flow_check_quote',
  'flow_submit_generation',
  'flow_check_recovery',
  'flow_collect_item',
  'flow_list_outputs',
  'flow_music_status',
  'studio_get_project',
  'studio_manage_layers',
  'studio_extract_layers',
  'studio_edit_svg_text',
  'studio_timeline_edit',
  'studio_timeline_export',
  'studio_list_workflows',
  'studio_run_workflow',
  'studio_api_status',
])

const ALLOWED_METHODS = new Set(BRIDGE_METHODS)

export function isLoopbackAddress(address) {
  const a = String(address || '')
  if (a === '::1' || a === '::ffff:127.0.0.1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a)
}

function tokenMatches(header, token) {
  const m = /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(String(header || ''))
  if (!m) return false
  const given = Buffer.from(m[1])
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export function helloProof(token, nonce) {
  return createHmac('sha256', token).update(HELLO_PREFIX + nonce).digest('hex')
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const parsed = text ? JSON.parse(text) : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('body must be a JSON object')
        }
        resolve(parsed)
      } catch (err) {
        reject(Object.assign(new Error(`invalid JSON body: ${err?.message || err}`), { code: 'BAD_BODY' }))
      }
    })
    req.on('error', reject)
  })
}

export function createBridgeRequestHandler({ token, dispatch, log = () => {} }) {
  if (typeof token !== 'string' || token.length < 16) throw new Error('bridge token too short')
  if (typeof dispatch !== 'function') throw new Error('dispatch handler is required')

  return async function handleBridgeRequest(req, res) {
    try {
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        log(`craft-flow bridge: refused non-loopback request from ${String(req.socket?.remoteAddress || 'unknown')}`)
        sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'loopback only' })
        req.destroy()
        return
      }

      if (req.method === 'POST' && req.url === '/hello') {
        let body
        try {
          body = await readJsonBody(req, 4096)
        } catch (err) {
          sendJson(res, 400, { ok: false, code: err?.code || 'BAD_BODY', message: String(err?.message || err) })
          return
        }
        const nonce = typeof body.nonce === 'string' && /^[0-9a-f]{32,128}$/.test(body.nonce) ? body.nonce : ''
        if (!nonce) {
          sendJson(res, 400, { ok: false, code: 'BAD_NONCE', message: 'nonce must be 32-128 hex characters' })
          return
        }
        sendJson(res, 200, { ok: true, result: { protocol: BRIDGE_PROTOCOL, proof: helloProof(token, nonce) } })
        return
      }

      if (!tokenMatches(req.headers?.authorization, token)) {
        sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'bad bridge token' })
        return
      }

      if (req.method !== 'POST' || req.url !== '/call') {
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'POST /hello or /call' })
        return
      }

      let body
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES)
      } catch (err) {
        sendJson(res, 400, { ok: false, code: err?.code || 'BAD_BODY', message: String(err?.message || err) })
        return
      }

      const method = typeof body.method === 'string' ? body.method : ''
      const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {}
      if (method === 'ping') {
        sendJson(res, 200, { ok: true, result: { protocol: BRIDGE_PROTOCOL, ok: true } })
        return
      }
      if (!ALLOWED_METHODS.has(method)) {
        sendJson(res, 400, { ok: false, code: 'UNKNOWN_METHOD', message: `unknown bridge method: ${method.slice(0, 48)}` })
        return
      }

      try {
        const result = await dispatch(method, args)
        sendJson(res, 200, { ok: true, result: result === undefined ? null : result })
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          code: String(err?.code || err?.macCode || 'FLOW_ERROR'),
          message: String(err?.message || err || 'bridge call failed'),
        })
      }
    } catch (err) {
      log(`craft-flow bridge: request failed: ${err?.message || err}`)
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, code: 'BRIDGE_ERROR', message: String(err?.message || err) })
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }
}

const POSIX = process.platform !== 'win32'
const O_NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0

async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!POSIX) return
  let st = await lstat(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error(`${dir} is not a directory`), { code: 'HANDLE_DIR_INVALID' })
  }
  if ((st.mode & 0o077) !== 0) {
    await chmod(dir, 0o700)
    st = await lstat(dir)
  }
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
    throw Object.assign(new Error(`${dir} must be a private directory owned by this user`), { code: 'HANDLE_DIR_INVALID' })
  }
}

async function publishHandle(handlePath, payload) {
  const tmp = `${handlePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fh
  try {
    fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600)
    await fh.writeFile(JSON.stringify(payload) + '\n')
    await fh.close()
    fh = null
    await rename(tmp, handlePath)
  } catch (err) {
    if (fh) await fh.close().catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export async function startCraftFlowBridge({ handleDir = DEFAULT_BRIDGE_HANDLE_DIR, dispatch, log = () => {} }) {
  const token = randomBytes(32).toString('base64url')
  const server = http.createServer(createBridgeRequestHandler({ token, dispatch, log }))
  server.keepAliveTimeout = 60_000
  server.headersTimeout = 65_000
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref()
  const port = server.address().port
  const handlePath = join(handleDir, BRIDGE_HANDLE_NAME)
  try {
    await ensurePrivateDir(handleDir)
    await publishHandle(handlePath, { protocol: BRIDGE_PROTOCOL, port, token, pid: process.pid })
  } catch (err) {
    server.close()
    throw err
  }
  let closed = false
  return {
    port,
    token,
    handlePath,
    async close() {
      if (closed) return
      closed = true
      try {
        const current = JSON.parse(await readFile(handlePath, 'utf8'))
        if (current?.token === token) await rm(handlePath, { force: true })
      } catch {}
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

export async function readBridgeHandle(handleDir = DEFAULT_BRIDGE_HANDLE_DIR) {
  const handlePath = join(handleDir, BRIDGE_HANDLE_NAME)
  let fh
  try {
    fh = await open(handlePath, constants.O_RDONLY | O_NOFOLLOW)
  } catch {
    return null
  }
  let parsed
  let st
  try {
    st = await fh.stat()
    if (!st.isFile()) return null
    if (POSIX && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) return null
    if (st.size > 4096) return null
    parsed = JSON.parse(await fh.readFile('utf8'))
  } catch {
    return null
  } finally {
    await fh.close().catch(() => {})
  }
  if (!parsed || parsed.protocol !== BRIDGE_PROTOCOL) return null
  if (!Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) return null
  if (typeof parsed.token !== 'string' || parsed.token.length < 16) return null
  if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
  try {
    process.kill(parsed.pid, 0)
  } catch (err) {
    if (err?.code === 'ESRCH') return null
  }
  return { port: parsed.port, token: parsed.token, pid: parsed.pid, mtimeMs: st.mtimeMs }
}

function bridgeError(code, message) {
  return Object.assign(new Error(message), { code })
}

export function createCraftFlowBridgeClient(handle, { agent } = {}) {
  const rpcAgent = agent || new http.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 4, timeout: 55_000 })
  const headers = { authorization: `Bearer ${handle.token}`, 'content-type': 'application/json' }
  let verified = null

  function request(path, payload, { timeoutMs = CALL_TIMEOUT_MS, withToken = true } = {}) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify(payload)
      const req = http.request(
        {
          host: '127.0.0.1',
          port: handle.port,
          method: 'POST',
          path,
          agent: rpcAgent,
          headers: {
            ...(withToken ? headers : { 'content-type': 'application/json' }),
            'content-length': Buffer.byteLength(body),
          },
          timeout: timeoutMs,
        },
        (res) => resolve(res),
      )
      req.on('timeout', () => req.destroy(bridgeError('BRIDGE_TIMEOUT', 'Craft Flow 回环桥调用超时')))
      req.on('error', (err) => {
        if (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET') {
          reject(bridgeError('BRIDGE_UNAVAILABLE', 'Craft Flow 插件未运行，请先在 Orca 中启用 Craft Flow 插件'))
        } else {
          reject(err)
        }
      })
      req.end(body)
    })
  }

  async function readAll(res, limit = MAX_RESPONSE_BYTES) {
    const chunks = []
    let size = 0
    for await (const chunk of res) {
      size += chunk.length
      if (size > limit) {
        res.destroy()
        throw bridgeError('BRIDGE_ERROR', 'Craft Flow 回环桥响应过大')
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  function parseEnvelope(res, text) {
    if (res.statusCode === 401) throw bridgeError('BRIDGE_UNAUTHORIZED', 'Craft Flow 回环桥令牌无效')
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw bridgeError('BRIDGE_ERROR', `Craft Flow 回环桥返回 HTTP ${res.statusCode}`)
    }
    if (res.statusCode !== 200 || !parsed || parsed.ok !== true) {
      throw bridgeError(parsed?.code || 'BRIDGE_ERROR', parsed?.message || `Craft Flow 回环桥返回 HTTP ${res.statusCode}`)
    }
    return parsed.result
  }

  function ensureVerified() {
    if (!verified) {
      verified = (async () => {
        const nonce = randomBytes(32).toString('hex')
        const res = await request('/hello', { nonce }, { withToken: false, timeoutMs: 10_000 })
        let result
        try {
          result = parseEnvelope(res, await readAll(res, 65_536))
        } catch (err) {
          throw bridgeError('BRIDGE_UNVERIFIED', `回环桥身份握手失败 (${err?.code || err?.message || err})`)
        }
        const expected = Buffer.from(helloProof(handle.token, nonce))
        const given = Buffer.from(String(result?.proof || ''))
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
          throw bridgeError('BRIDGE_UNVERIFIED', '回环桥端口响应方未通过 HMAC 身份核验')
        }
      })().catch((err) => {
        verified = null
        throw err
      })
    }
    return verified
  }

  async function call(method, args = {}) {
    await ensureVerified()
    const res = await request('/call', { method, args })
    return parseEnvelope(res, await readAll(res))
  }

  return {
    handleKey: `${handle.port}:${handle.token}`,
    ping: () => call('ping'),
    call,
    close: () => {
      rpcAgent.destroy()
    },
  }
}
