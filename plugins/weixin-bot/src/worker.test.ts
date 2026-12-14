import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createMcpHandler, defaultProxyCaller } from './mcp-server.mjs'
import { renderQrSvgDataUrl } from './qr-svg.mjs'
import { aesEcbPaddedSize, decryptAesEcb, encryptAesEcb, normalizeInboundMessage, parseAesKey } from './weixin-client.mjs'
import { isSafeWeixinOpenExtension, registerWorkerHandlers, resolveOrcaBin, resolveSafeWeixinDownloadPath } from './worker'

test('qr-svg generates valid SVG data URL and AES-128-ECB helpers round-trip cleanly', () => {
  const url = 'https://liteapp.weixin.qq.com/q/7SDNF1?qrcode=abcdef123456'
  const svgUrl = renderQrSvgDataUrl(url)
  assert.ok(svgUrl.startsWith('data:image/svg+xml;base64,'))
  const svgText = Buffer.from(svgUrl.split(',')[1], 'base64').toString('utf8')
  assert.ok(svgText.includes('<svg'))
  assert.ok(svgText.includes('<path'))

  const key = randomBytes(16)
  const plain = Buffer.from('你好，微信 Bot 测试载荷 12345', 'utf8')
  const cipher = encryptAesEcb(plain, key)
  assert.equal(cipher.length, aesEcbPaddedSize(plain.length))
  assert.deepEqual(decryptAesEcb(cipher, key), plain)

  // parseAesKey supports both raw 16-byte base64 and hex-encoded base64
  assert.deepEqual(parseAesKey(key.toString('base64')), key)
  const hexB64 = Buffer.from(key.toString('hex'), 'ascii').toString('base64')
  assert.deepEqual(parseAesKey(hexB64), key)
})

test('QR login stores credentials in secrets:own and inbound/outbound messaging + auto-route work cleanly', async () => {
  const dlDir = await mkdtemp(join(tmpdir(), 'wx-dl-test-'))
  const proxyInfoPath = join(dlDir, 'mcp-proxy.json')
  const sentTexts: { toUserId: string; text: string; contextToken?: string }[] = []
  const dispatchedCmds: string[][] = []

  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'notifications.show': { ok: true },
      'workspace.list': { workspaces: [{ id: 'w1', name: 'Demo', path: '/tmp/demo' }] },
    },
  })

  let pollStep = 0
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, {
        enableBackgroundPoll: false,
        enableLocalProxy: true,
        proxyInfoPath,
        downloadDir: dlDir,
        writeMcpPointer: false,
        orcaCli: async (args) => {
          dispatchedCmds.push(args)
          if (args[0] === 'bot' && args[1] === 'list') {
            return {
              ok: true,
              data: {
                result: {
                  bots: [
                    { name: 'Grok bot', specialty: '测试助手' },
                    { name: 'Remote Bot', specialty: '远程助手', server: { name: 'mac-mini', on: 'mac-mini' } },
                  ],
                },
              },
            }
          }
          if (args[0] === 'bot' && args[1] === 'chats') {
            if (args.includes('Missing Bot')) {
              return { ok: true, data: { result: { chats: [] } } }
            }
            return {
              ok: true,
              data: {
                result: {
                  chats: [
                    { id: 'chat-closed-1', home: true, closed: true },
                    { id: 'chat-home-1', home: true, closed: false },
                  ],
                },
              },
            }
          }
          if (args[0] === 'agent' && args[1] === 'send') {
            return {
              ok: true,
              data: {
                result: {
                  receipt: { requestId: 'req-wx-1' },
                },
              },
            }
          }
          if (args[0] === 'agent' && args[1] === 'wait') {
            return { ok: true, data: { result: { outcome: 'done' } } }
          }
          if (args[0] === 'agent' && args[1] === 'read') {
            return {
              ok: true,
              data: {
                result: {
                  entries: [
                    { kind: 'message', role: 'user', text: '[来自手机微信消息]\n帮我看看今天的 PR' },
                    { kind: 'message', role: 'assistant', text: 'PR 已检查完毕，全部绿色。' },
                  ],
                },
              },
            }
          }
          return { ok: true, data: { ok: true } }
        },
        qrFetcher: async () => ({
          qrcode: 'qr-tok-1',
          qrcodeUrl: 'https://liteapp.weixin.qq.com/q/7SDNF1?qrcode=qr-tok-1',
        }),
        qrPoller: async () => {
          pollStep++
          if (pollStep === 1) return { status: 'scaned' }
          return {
            status: 'confirmed',
            bot_token: 'secret-bot-tok-999',
            ilink_bot_id: 'bot-123@im.bot',
            ilink_user_id: 'user-owner@im.wechat',
            baseurl: 'https://ilinkai.weixin.qq.com',
          }
        },
        clientFactory: () => ({
          async sendText(p: any) {
            sentTexts.push(p)
            return { messageId: `out-${sentTexts.length}` }
          },
          async sendFile({ filePath }: any) {
            return { messageId: 'out-file-1', fileName: 'demo.txt', size: 5, kind: 'file', filePath }
          },
          async sendTyping() {},
          async notifyStart() {},
          async notifyStop() {},
          async downloadMedia() {
            return Buffer.from('hello-attachment', 'utf8')
          },
        }),
      })
    },
  }

  try {
    const worker = await mountWorker(mod, { host })
    const b0: any = await worker.request('wx.bootstrap', {})
    assert.equal(b0.connected, false)

    // 1. QR login flow stores credentials inside Orca secrets:own
    const qrRes: any = await worker.request('wx.startLogin', {})
    assert.equal(qrRes.ok, true)
    assert.ok(qrRes.qrSvgDataUrl.startsWith('data:image/svg+xml;base64,'))

    // Wait for background QR poller to reach 'confirmed'
    for (let i = 0; i < 30; i++) {
      if (worker.posts.some((p: any) => p.event === 'wx.loginState' && p.payload?.status === 'confirmed')) break
      await new Promise((r) => setTimeout(r, 100))
    }
    const storedSecret = host.data().secrets.weixinCredentials as string
    assert.ok(storedSecret && storedSecret.includes('secret-bot-tok-999'))

    // 2. Enable auto-route and ingest an inbound WeChat message with attachment
    await worker.request('wx.setAutoRoute', { enabled: true, targetBot: 'Grok bot' })
    const ingestRes: any = await worker.request('wx._ingestForTest', {
      rawMsgs: [
        {
          message_id: 1001,
          from_user_id: 'user-owner@im.wechat',
          message_type: 1,
          context_token: 'ctx-abc',
          create_time_ms: Date.now(),
          item_list: [
            { type: 1, text_item: { text: '帮我看看今天的 PR' } },
            { type: 4, file_item: { file_name: 'notes.md', media: { encrypt_query_param: 'p1', aes_key: '' } } },
          ],
        },
      ],
    })
    assert.equal(ingestRes.ok, true)
    assert.equal(ingestRes.count, 1)

    // Downloaded attachment is saved cleanly inside downloadDir
    const downloadedPath = join(dlDir, 'notes.md')
    assert.equal(existsSync(downloadedPath), true)
    assert.equal(await readFile(downloadedPath, 'utf8'), 'hello-attachment')

    // Auto-route delivers via bot chats + agent send (no terminal required) and auto-relays final reply
    await new Promise((r) => setTimeout(r, 80))
    assert.ok(dispatchedCmds.some((c) => c[0] === 'bot' && c[1] === 'chats' && c.includes('Grok bot')))
    assert.ok(dispatchedCmds.some((c) => c[0] === 'agent' && c[1] === 'send' && c.includes('orca_session_id:chat-home-1')))
    assert.ok(dispatchedCmds.some((c) => c[0] === 'agent' && c[1] === 'wait' && c.includes('req-wx-1')))
    assert.ok(dispatchedCmds.some((c) => c[0] === 'agent' && c[1] === 'read' && c.includes('orca_session_id:chat-home-1')))
    assert.ok(sentTexts.some((s) => s.text.includes('PR 已检查完毕，全部绿色。')))
    assert.ok(
      worker.posts.some(
        (p: any) =>
          p.event === 'wx.messages' &&
          Array.isArray(p.payload?.added) &&
          p.payload.added.some((m: any) => String(m?.text || '').includes('PR 已检查完毕，全部绿色。')),
      ),
    )

    // Manual dispatch to remote paired server bot includes --environment <server> and omits undefined error key
    const remoteDisp: any = await worker.request('wx.dispatchToOrca', {
      mode: 'bot',
      targetBot: 'Remote Bot',
      text: '检查远端构建',
    })
    assert.equal(remoteDisp.ok, true)
    assert.equal('error' in remoteDisp, false)
    assert.ok(
      dispatchedCmds.some(
        (c) => c[0] === 'agent' && c[1] === 'send' && c.includes('--environment') && c.includes('mac-mini'),
      ),
    )

    // 3. Outbound send passes contextToken
    const sendRes: any = await worker.request('wx.send', { text: '收到，已经处理完了' })
    assert.equal(sendRes.ok, true)
    assert.ok(sentTexts.some((s) => s.text === '收到，已经处理完了' && s.contextToken === 'ctx-abc'))

    // 3b. Auto-route failure sends an explicit error notice back to Weixin instead of failing silently
    await worker.request('wx.setAutoRoute', { enabled: true, targetBot: 'Missing Bot' })
    await worker.request('wx._ingestForTest', {
      rawMsgs: [
        {
          message_id: 1002,
          from_user_id: 'user-owner@im.wechat',
          message_type: 1,
          context_token: 'ctx-fail',
          create_time_ms: Date.now(),
          item_list: [{ type: 1, text_item: { text: '测试转交失败提醒' } }],
        },
      ],
    })
    await new Promise((r) => setTimeout(r, 80))
    assert.ok(sentTexts.some((s) => s.text.includes('自动转交给 Orca Bot「Missing Bot」失败')))

    // 4. Authenticated loopback MCP proxy works with valid token and rejects unauthorized calls
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(existsSync(proxyInfoPath), true)
    const proxyMeta = JSON.parse(await readFile(proxyInfoPath, 'utf8'))
    assert.equal(proxyMeta.botToken, undefined)

    const unauth = await fetch(`http://127.0.0.1:${proxyMeta.port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'status', args: {} }),
    })
    assert.equal(unauth.status, 401)

    const mcpHandle = createMcpHandler((m, a) => defaultProxyCaller(m, a, proxyInfoPath))
    const mcpSt: any = await mcpHandle('weixin_status', {})
    assert.equal(mcpSt.isError, false)
    assert.equal(JSON.parse(mcpSt.content[0].text).connected, true)

    const mcpSend: any = await mcpHandle('weixin_send_text', { text: 'MCP 推送测试' })
    assert.equal(Boolean(mcpSend.isError), false)
    assert.ok(sentTexts.some((s) => s.text === 'MCP 推送测试'))

    await worker.deactivate()
  } finally {
    await rm(dlDir, { recursive: true, force: true })
  }
})

test('security boundaries: download path confines to ~/Downloads/Weixin and open allowlist blocks scripts', async () => {
  const dlDir = await mkdtemp(join(tmpdir(), 'wx-sec-test-'))
  try {
    const okDest = await resolveSafeWeixinDownloadPath('photo.png', dlDir)
    assert.ok(okDest.endsWith(`${sep}photo.png`))

    await assert.rejects(() => resolveSafeWeixinDownloadPath('../.zshrc', dlDir))
    await assert.rejects(() => resolveSafeWeixinDownloadPath('/etc/passwd', dlDir))
    await assert.rejects(() => resolveSafeWeixinDownloadPath('..', dlDir))

    assert.equal(isSafeWeixinOpenExtension('/tmp/a.png'), true)
    assert.equal(isSafeWeixinOpenExtension('/tmp/b.mp4'), true)
    assert.equal(isSafeWeixinOpenExtension('/tmp/c.pdf'), true)
    assert.equal(isSafeWeixinOpenExtension('/tmp/evil.command'), false)
    assert.equal(isSafeWeixinOpenExtension('/tmp/evil.sh'), false)
    assert.equal(isSafeWeixinOpenExtension('/tmp/evil.webloc'), false)

    const norm = normalizeInboundMessage({
      message_id: 9,
      from_user_id: 'u1',
      item_list: [{ type: 3, voice_item: { text: '语音转文字测试' } }],
    })
    assert.equal(norm.text, '[语音] 语音转文字测试')
  } finally {
    await rm(dlDir, { recursive: true, force: true })
  }
})

test('resolveOrcaBin finds resources/bin/orca.exe on Windows instead of colliding with Orca.exe', () => {
  const cwdBin = join('C:\\Users\\me\\AppData\\Local\\Programs\\orca', 'resources', 'bin', 'orca.exe')
  const foundCwd = resolveOrcaBin(
    'win32',
    { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
    'C:\\Users\\me\\AppData\\Local\\Programs\\orca',
    'C:\\Users\\me\\AppData\\Local\\Programs\\orca\\Orca.exe',
    (p) => p === cwdBin,
  )
  assert.equal(foundCwd, cwdBin)

  const fallbackWin = resolveOrcaBin('win32', {}, 'C:\\orca', 'C:\\orca\\Orca.exe', () => false)
  assert.equal(fallbackWin, 'orca.exe')
})
