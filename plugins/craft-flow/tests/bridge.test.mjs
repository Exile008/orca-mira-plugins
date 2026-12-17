import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import {
  BRIDGE_HANDLE_NAME,
  createBridgeRequestHandler,
  createCraftFlowBridgeClient,
  helloProof,
  isLoopbackAddress,
  readBridgeHandle,
  startCraftFlowBridge,
} from '../src/bridge.mjs'

test('isLoopbackAddress allows loopback and rejects remote IPs', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('192.168.1.20'), false)
  assert.equal(isLoopbackAddress('10.0.0.5'), false)
  assert.equal(isLoopbackAddress(''), false)
})

test('bridge handler refuses non-loopback requests with 403', async () => {
  const handler = createBridgeRequestHandler({
    token: 'a'.repeat(32),
    dispatch: async () => ({ ok: true }),
  })
  const req = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: '/hello',
    headers: {},
    socket: { remoteAddress: '192.168.0.12' },
    destroyed: false,
    destroy() { this.destroyed = true },
  })
  let statusCode = 0
  let body = ''
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(code) { statusCode = code; this.headersSent = true },
    end(data) { body = String(data || ''); this.writableEnded = true },
  }
  await handler(req, res)
  assert.equal(statusCode, 403)
  assert.equal(req.destroyed, true)
  assert.equal(JSON.parse(body).code, 'FORBIDDEN')
})

test('HMAC loopback bridge performs mutual auth handshake, enforces permissions, and cleans up handle', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-bridge-test-'))
  const received = []
  const srv = await startCraftFlowBridge({
    handleDir: dir,
    dispatch: async (method, args) => {
      received.push({ method, args })
      return { echoed: method, args }
    },
  })

  try {
    const handlePath = path.join(dir, BRIDGE_HANDLE_NAME)
    if (process.platform !== 'win32') {
      const st = fs.statSync(handlePath)
      assert.equal(st.mode & 0o777, 0o600)
    }

    const handle = await readBridgeHandle(dir)
    assert.ok(handle)
    assert.equal(handle.port, srv.port)
    assert.equal(handle.token, srv.token)

    // Direct call with wrong token fails 401
    const badRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: srv.port,
          method: 'POST',
          path: '/call',
          headers: { authorization: 'Bearer wrong_token_1234567890', 'content-type': 'application/json' },
        },
        (res) => resolve(res.statusCode),
      )
      req.on('error', reject)
      req.end(JSON.stringify({ method: 'flow_status', args: {} }))
    })
    assert.equal(badRes, 401)

    // Client completes /hello HMAC verification and calls whitelisted method
    const client = createCraftFlowBridgeClient(handle)
    const out = await client.call('flow_status', { refresh: false })
    assert.deepEqual(out, { echoed: 'flow_status', args: { refresh: false } })
    assert.equal(received.length, 1)

    // Unknown method rejected
    await assert.rejects(() => client.call('evil_exec', {}), /unknown bridge method/)

    // Impostor server failing /hello HMAC proof is rejected BEFORE token is sent
    const impostor = http.createServer((req, res) => {
      assert.equal(req.url, '/hello')
      assert.equal(req.headers.authorization, undefined, 'token must never be sent before HMAC proof')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { protocol: 1, proof: helloProof('wrong-secret-key-0000', '0'.repeat(64)) } }))
    })
    await new Promise((r) => impostor.listen(0, '127.0.0.1', r))
    const impClient = createCraftFlowBridgeClient({ port: impostor.address().port, token: srv.token })
    await assert.rejects(() => impClient.call('flow_status', {}), (err) => err.code === 'BRIDGE_UNVERIFIED')
    impClient.close()
    await new Promise((r) => impostor.close(r))

    client.close()
  } finally {
    await srv.close()
    assert.equal(fs.existsSync(path.join(dir, BRIDGE_HANDLE_NAME)), false)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('readBridgeHandle ignores stale handle owned by dead PID', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-bridge-dead-'))
  try {
    const file = path.join(dir, BRIDGE_HANDLE_NAME)
    fs.writeFileSync(file, JSON.stringify({ protocol: 1, port: 45555, token: 'x'.repeat(32), pid: 99999999 }), { mode: 0o600 })
    const handle = await readBridgeHandle(dir)
    assert.equal(handle, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
