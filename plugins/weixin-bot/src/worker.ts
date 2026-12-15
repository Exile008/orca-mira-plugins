import { execFile, spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  WeixinAttachment,
  WeixinAutoRouteConfig,
  WeixinBootstrapResult,
  WeixinChatMessage,
  WeixinCredentials,
  WeixinPeer,
} from './protocol'
import { renderQrSvgDataUrl } from './qr-svg.mjs'
import {
  createWeixinClient,
  DEFAULT_BASE_URL,
  DEFAULT_CDN_BASE_URL,
  fetchQrCode,
  normalizeInboundMessage,
  pollQrStatus,
} from './weixin-client.mjs'

const execFileAsync = promisify(execFile)
const PLUGIN_ID_SUFFIX = '.weixin-bot'
const STATUS_BAR_ID = 'weixin-bot-status'
const CONFIG_DIR = join(homedir(), '.config', 'orca-weixin-bot')
const PROXY_INFO_PATH = join(CONFIG_DIR, 'mcp-proxy.json')
const SAFE_DOWNLOAD_DIR = join(homedir(), 'Downloads', 'Weixin')

const SECRET_KEY = 'weixinCredentials'
const STORAGE_PEERS_KEY = 'wxPeers'
const STORAGE_MSGS_KEY = 'wxMessages'
const STORAGE_SYNC_BUF_KEY = 'wxSyncBuf'
const STORAGE_ACTIVE_PEER_KEY = 'wxActivePeer'
const STORAGE_NOTIFY_KEY = 'wxNotify'
const STORAGE_AUTOROUTE_KEY = 'wxAutoRoute'

const SAFE_DIRECT_OPEN_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.mp4', '.m4v', '.mov', '.webm',
  '.txt', '.md', '.markdown', '.pdf',
])

export function isSafeWeixinOpenExtension(filePath: string): boolean {
  return SAFE_DIRECT_OPEN_EXTS.has(extname(String(filePath || '')).toLowerCase())
}

export async function resolveSafeWeixinDownloadPath(fileName: string, baseDir: string = SAFE_DOWNLOAD_DIR): Promise<string> {
  const rootDir = resolve(baseDir)
  await mkdir(rootDir, { recursive: true })
  const realRoot = await realpath(rootDir)
  const raw = String(fileName || '').trim()
  if (!raw || raw === '.' || raw === '..' || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) {
    throw new Error('文件名无效：仅允许保存到 ~/Downloads/Weixin 下的安全文件名')
  }
  const clean = raw.replace(/^\.+/, '').replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim().slice(0, 110)
  if (!clean || clean === '.' || clean === '..') {
    throw new Error('文件名无效')
  }
  const dest = resolve(realRoot, clean)
  if (!dest.startsWith(realRoot + sep)) {
    throw new Error('拒绝写入：路径超出 ~/Downloads/Weixin 目录')
  }
  return dest
}

export type OrcaCliRunner = (args: string[], timeoutMs?: number) => Promise<{ ok: boolean; data?: any; code?: string }>

export function resolveOrcaBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  execPath: string = process.execPath,
  fileExists: (p: string) => boolean = existsSync,
): string {
  if (env.ORCA_CLI_COMMAND && fileExists(env.ORCA_CLI_COMMAND)) {
    return env.ORCA_CLI_COMMAND
  }
  if (platform === 'win32') {
    const candidates = [
      join(cwd, 'resources', 'bin', 'orca.exe'),
      join(dirname(execPath), 'resources', 'bin', 'orca.exe'),
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : '',
      env.ProgramFiles ? join(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe') : '',
    ].filter(Boolean)
    for (const p of candidates) {
      if (fileExists(p)) return p
    }
    return 'orca.exe'
  }
  const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (fileExists(appBin)) return appBin
  return 'orca'
}

export function defaultOrcaCliRunner(args: string[], timeoutMs = 20000): Promise<{ ok: boolean; data?: any; code?: string }> {
  const bin = resolveOrcaBin()
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    let stdout = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolvePromise({ ok: false, code: 'TIMEOUT' })
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ ok: false, code: 'ORCA_CLI_UNAVAILABLE' })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        const parsed = JSON.parse(stdout.trim())
        if (parsed && parsed.ok) { resolvePromise({ ok: true, data: parsed }); return }
        resolvePromise({ ok: false, data: parsed, code: parsed?.error?.code || 'ORCA_CLI_FAILED' })
      } catch {
        resolvePromise({ ok: code === 0, code: code === 0 ? undefined : 'ORCA_CLI_FAILED' })
      }
    })
  })
}

export interface WeixinWorkerOptions {
  orcaCli?: OrcaCliRunner
  clientFactory?: (creds: WeixinCredentials) => any
  qrFetcher?: typeof fetchQrCode
  qrPoller?: typeof pollQrStatus
  enableBackgroundPoll?: boolean
  enableLocalProxy?: boolean
  proxyInfoPath?: string
  downloadDir?: string
  writeMcpPointer?: boolean
}

let activeStopFns: (() => Promise<void> | void)[] = []

export function registerWorkerHandlers(orca: OrcaWorkerApi, options: WeixinWorkerOptions = {}): void {
  const orcaCli = options.orcaCli || defaultOrcaCliRunner
  const clientFactory = options.clientFactory || ((creds: WeixinCredentials) => createWeixinClient(creds))
  const qrFetcher = options.qrFetcher || fetchQrCode
  const qrPoller = options.qrPoller || pollQrStatus
  const enableBackgroundPoll = options.enableBackgroundPoll !== false
  const enableLocalProxy = options.enableLocalProxy !== false
  const proxyInfoPath = options.proxyInfoPath ?? PROXY_INFO_PATH
  const downloadDir = options.downloadDir ?? SAFE_DOWNLOAD_DIR

  let stopped = false
  let receiver: AbortController | null = null
  let pollState: 'idle' | 'starting' | 'polling' | 'processing' | 'retrying' | 'expired' = 'idle'
  let pollAttempts = 0
  let sessionVersion = 0
  let activeLoginSession: {
    cancelled: boolean
    qrcode: string
    qrcodeUrl: string
    baseUrl: string
    pendingVerifyCode?: string
  } | null = null
  let cachedSelfPluginKey: string | null = null
  let activeClient: any = null
  let activeCreds: WeixinCredentials | null = null
  let proxyServer: Server | null = null

  // In-memory state synced with storage:own
  let peers = new Map<string, WeixinPeer>()
  let messages: WeixinChatMessage[] = []
  let syncBuf = ''
  let activePeerId: string | null = null
  let notifyOnMessage = true
  let autoRoute: WeixinAutoRouteConfig = { enabled: false, targetBot: '' }
  let stateReady: Promise<void> | undefined

  if (options.writeMcpPointer !== false) {
    void (async () => {
      try {
        const mcpPath = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
        if (existsSync(mcpPath)) {
          await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
          await writeFile(join(CONFIG_DIR, 'mcp-entry.json'), JSON.stringify({ path: mcpPath }) + '\n', 'utf8')
        }
      } catch {}
    })()
  }

  async function resolveSelfPluginKey(): Promise<string> {
    if (cachedSelfPluginKey) return cachedSelfPluginKey
    try {
      const res = await orcaCli(['plugin', 'list', '--json'], 6000)
      const list = res.ok && Array.isArray(res.data?.result?.plugins) ? res.data.result.plugins : []
      const match = list.find((p: any) => typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(PLUGIN_ID_SUFFIX))
      if (match?.pluginKey) {
        cachedSelfPluginKey = String(match.pluginKey)
        return cachedSelfPluginKey
      }
    } catch {}
    return `local${PLUGIN_ID_SUFFIX}`
  }

  async function loadCreds(retryOnError = false): Promise<WeixinCredentials | null> {
    if (activeCreds) return activeCreds
    const version = sessionVersion
    try {
      const res = await orca.host.call('secrets.get', { key: SECRET_KEY })
      if (version !== sessionVersion || stopped) return activeCreds
      if (typeof res?.value === 'string' && res.value.trim()) {
        const parsed = JSON.parse(res.value) as WeixinCredentials
        if (parsed?.botToken) {
          activeCreds = parsed
          return parsed
        }
      }
    } catch (error) {
      if (retryOnError) throw error
    }
    return null
  }

  async function saveCreds(creds: WeixinCredentials): Promise<void> {
    stopLongPollLoop()
    activeCreds = creds
    activeClient = clientFactory(creds)
    await orca.host.call('secrets.set', { key: SECRET_KEY, value: JSON.stringify(creds) })
  }

  async function clearCreds(): Promise<void> {
    stopLongPollLoop()
    if (activeClient?.notifyStop) {
      await activeClient.notifyStop().catch(() => {})
    }
    activeCreds = null
    activeClient = null
    await orca.host.call('secrets.delete', { key: SECRET_KEY }).catch(() => {})
  }

  async function getClient(retryOnError = false): Promise<any | null> {
    if (activeClient) return activeClient
    const creds = await loadCreds(retryOnError)
    if (!creds) return null
    activeClient ??= clientFactory(creds)
    return activeClient
  }

  function loadState(): Promise<void> {
    // Activation, RPC and the sidebar must all wait for the same saved cursor and history.
    return stateReady ??= readState()
  }

  async function readState(): Promise<void> {
    try {
      const [pRes, mRes, bRes, aRes, nRes, rRes] = await Promise.all([
        orca.host.call('storage.get', { key: STORAGE_PEERS_KEY }),
        orca.host.call('storage.get', { key: STORAGE_MSGS_KEY }),
        orca.host.call('storage.get', { key: STORAGE_SYNC_BUF_KEY }),
        orca.host.call('storage.get', { key: STORAGE_ACTIVE_PEER_KEY }),
        orca.host.call('storage.get', { key: STORAGE_NOTIFY_KEY }),
        orca.host.call('storage.get', { key: STORAGE_AUTOROUTE_KEY }),
      ])
      if (Array.isArray(pRes?.value)) {
        for (const p of pRes.value as WeixinPeer[]) {
          if (p?.peerId) peers.set(p.peerId, p)
        }
      }
      if (Array.isArray(mRes?.value)) messages = (mRes.value as WeixinChatMessage[]).slice(-200)
      if (typeof bRes?.value === 'string') syncBuf = bRes.value
      if (typeof aRes?.value === 'string' && aRes.value) activePeerId = aRes.value
      if (typeof nRes?.value === 'boolean') notifyOnMessage = nRes.value
      if (rRes?.value && typeof rRes.value === 'object') {
        const rv = rRes.value as any
        autoRoute = { enabled: Boolean(rv.enabled), targetBot: String(rv.targetBot || '') }
      }
    } catch (error) {
      stateReady = undefined
      throw error
    }
  }

  async function persistState(): Promise<void> {
    const peerArr = Array.from(peers.values()).sort((a, b) => b.lastAt - a.lastAt).slice(0, 40)
    const msgArr = messages.slice(-200)
    await Promise.all([
      orca.host.call('storage.set', { key: STORAGE_PEERS_KEY, value: peerArr as any }).catch(() => {}),
      orca.host.call('storage.set', { key: STORAGE_MSGS_KEY, value: msgArr as any }).catch(() => {}),
      orca.host.call('storage.set', { key: STORAGE_ACTIVE_PEER_KEY, value: activePeerId || '' }).catch(() => {}),
    ])
  }

  function getSortedPeers(): WeixinPeer[] {
    return Array.from(peers.values()).sort((a, b) => b.lastAt - a.lastAt)
  }

  function totalUnread(): number {
    let n = 0
    for (const p of peers.values()) n += Number(p.unread || 0)
    return n
  }

  async function refreshStatusBar(): Promise<void> {
    try {
      const creds = await loadCreds()
      const unread = totalUnread()
      if (!creds) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: '微信 Bot (未登录)',
          tone: 'neutral',
          tooltip: '点开扫码登录微信 Bot (非官方 · Cmd+Option+W)',
        })
      } else if (unread > 0) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: `微信 Bot · ${unread}`,
          tone: 'accent',
          tooltip: `收到 ${unread} 条新微信消息 (Cmd+Option+W)`,
        })
      } else {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: '微信 Bot (非官方)',
          tone: 'neutral',
          tooltip: '微信 Bot 在线 · 手机微信双向直连 (Cmd+Option+W)',
        })
      }
    } catch {}
  }

  const botServerMap = new Map<string, string>()

  async function listOrcaTargets(): Promise<{
    bots: { name: string; purpose: string; server?: string }[]
    workspaces: { id: string; name: string; path: string }[]
  }> {
    const [botsRes, wsRes] = await Promise.all([
      orcaCli(['bot', 'list', '--json'], 6000).catch(() => ({ ok: false, data: null })),
      orca.host.call('workspace.list').catch(() => null),
    ])
    const rawBots = Array.isArray(botsRes?.data?.result?.bots)
      ? botsRes.data.result.bots
      : Array.isArray(botsRes?.data?.bots)
        ? botsRes.data.bots
        : []
    botServerMap.clear()
    const bots = rawBots
      .filter((b: any) => b?.name)
      .map((b: any) => {
        const name = String(b.name)
        const server = String(b?.server?.on || b?.server?.name || '').trim() || undefined
        if (server) botServerMap.set(name, server)
        return {
          name,
          purpose: String(b.purpose || b.specialty || '').slice(0, 80),
          ...(server ? { server } : {}),
        }
      })
    const workspaces = Array.isArray(wsRes?.workspaces)
      ? wsRes.workspaces.map((w: any) => ({ id: String(w.id), name: String(w.name || w.id), path: String(w.path || '') }))
      : []
    return { bots, workspaces }
  }

  async function deliverToOrcaBot(
    targetBot: string,
    text: string,
    explicitServer?: string,
  ): Promise<{ ok: boolean; chatId?: string; requestId?: string; server?: string; error?: string }> {
    const botName = String(targetBot || '').trim()
    if (!botName) return { ok: false, error: '缺少目标 Bot 名称' }
    const server = String(explicitServer || botServerMap.get(botName) || '').trim() || undefined
    const envArgs = server ? ['--environment', server] : []

    const chatsRes = await orcaCli(['bot', 'chats', '--bot', botName, ...envArgs, '--json'], 10000)
    if (!chatsRes.ok) {
      return { ok: false, error: chatsRes.code || '读取目标 Bot 会话列表失败' }
    }
    const rawChats = Array.isArray(chatsRes?.data?.result?.chats)
      ? chatsRes.data.result.chats
      : Array.isArray(chatsRes?.data?.chats)
        ? chatsRes.data.chats
        : []
    const openChats = rawChats.filter((c: any) => c?.id && !c.closed)
    const homeChat = openChats.find((c: any) => c.home) || openChats[0]
    if (!homeChat?.id) {
      return { ok: false, error: `未找到「${botName}」可用的 Home Chat，请先在 Orca 中打开一次该 Bot` }
    }
    const chatId = String(homeChat.id)
    const sendRes = await orcaCli(
      ['agent', 'send', '--id', `orca_session_id:${chatId}`, '--text', text, ...envArgs, '--json'],
      15000,
    )
    if (!sendRes.ok) {
      return { ok: false, error: sendRes.code || '派发到 Bot 失败' }
    }
    const requestId = String(
      sendRes?.data?.result?.receipt?.requestId ||
      sendRes?.data?.result?.requestId ||
      '',
    ).trim() || undefined
    return { ok: true, chatId, requestId, server }
  }

  async function waitAndRelayBotReply(
    msg: WeixinChatMessage,
    client: any,
    chatId: string,
    requestId: string,
    server: string | undefined,
    dispatchedAt: number,
  ): Promise<void> {
    try {
      const envArgs = server ? ['--environment', server] : []
      const waitRes = await orcaCli(
        ['agent', 'wait', '--request-id', requestId, '--timeout', '180', ...envArgs, '--json'],
        195000,
      )
      const outcome = String(waitRes?.data?.result?.outcome || waitRes?.data?.result?.status || '')
      if (!waitRes.ok && outcome !== 'done') return

      // Skip auto-relay if an outbound reply was already sent to this peer (e.g. via MCP tool).
      const alreadyReplied = messages.some(
        (m) => m.direction === 'out' && m.peerId === msg.peerId && m.createdAt > dispatchedAt,
      )
      if (alreadyReplied) return

      const readRes = await orcaCli(
        ['agent', 'read', '--id', `orca_session_id:${chatId}`, '--limit', '10', ...envArgs, '--json'],
        15000,
      )
      if (!readRes.ok) return
      const entries = Array.isArray(readRes?.data?.result?.entries) ? readRes.data.result.entries : []
      const lastAssistant = [...entries]
        .reverse()
        .find((e: any) => e?.kind === 'message' && e?.role === 'assistant' && String(e?.text || '').trim())
      const replyText = String(lastAssistant?.text || '').trim()
      if (!replyText || replyText === 'NO_REPLY') return

      const peerCtx = peers.get(msg.peerId)?.contextToken || msg.contextToken
      await client.sendText({
        toUserId: msg.peerId,
        text: replyText.slice(0, 3800),
        contextToken: peerCtx,
      })
      const outMsg: WeixinChatMessage = {
        id: `out-relay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        direction: 'out',
        peerId: msg.peerId,
        text: replyText.slice(0, 3800),
        attachments: [],
        createdAt: Date.now(),
      }
      messages.push(outMsg)
      if (messages.length > 200) messages = messages.slice(-200)
      const curPeer = peers.get(msg.peerId)
      if (curPeer) {
        curPeer.lastText = outMsg.text.slice(0, 80)
        curPeer.lastAt = outMsg.createdAt
      }
      await persistState()
      orca.panels.post('wx.messages', { peers: getSortedPeers(), activePeerId, added: [outMsg] })
    } catch {}
  }

  async function handleAutoRouteIfEnabled(msg: WeixinChatMessage, client: any): Promise<void> {
    if (!autoRoute.enabled || !autoRoute.targetBot || !msg.text.trim()) return
    const sendFailureNotice = async (reason: string) => {
      const text = `⚠️ 自动转交给 Orca Bot「${autoRoute.targetBot}」失败：${reason}`
      await client.sendText({
        toUserId: msg.peerId,
        text,
        contextToken: msg.contextToken,
      }).catch(() => {})
    }
    try {
      await client.sendTyping?.({ toUserId: msg.fromUserId || msg.peerId, contextToken: msg.contextToken, status: 1 })
      const prompt = `[来自手机微信消息]\n${msg.text}`
      const dispatchedAt = Date.now()
      const res = await deliverToOrcaBot(autoRoute.targetBot, prompt)
      if (res.ok) {
        msg.autoDispatchedTo = autoRoute.targetBot
        await client.sendText({
          toUserId: msg.peerId,
          text: `已自动转交给 Orca Bot「${autoRoute.targetBot}」处理。`,
          contextToken: msg.contextToken,
        }).catch(() => {})
        if (res.chatId && res.requestId) {
          void waitAndRelayBotReply(msg, client, res.chatId, res.requestId, res.server, dispatchedAt)
        }
      } else {
        await sendFailureNotice(res.error || '未知错误')
      }
    } catch (err: any) {
      await sendFailureNotice(String(err?.message || err || '内部异常'))
    }
  }

  async function processInboundRawMessages(rawMsgs: any[], client: any, signal?: AbortSignal): Promise<WeixinChatMessage[]> {
    const added: WeixinChatMessage[] = []
    for (const raw of rawMsgs) {
      signal?.throwIfAborted()
      // Only process user messages (message_type === 1 or absent when from_user_id is present)
      if (raw?.message_type === 2) continue
      const norm = normalizeInboundMessage(raw)
      if (!norm.fromUserId) continue
      if (messages.some((m) => m.id === norm.id)) continue

      // Download any inbound attachments into ~/Downloads/Weixin (best-effort)
      for (const att of norm.attachments) {
        signal?.throwIfAborted()
        if (att.encryptQueryParam || att.fullUrl) {
          try {
            const buf = await client.downloadMedia({
              encryptQueryParam: att.encryptQueryParam,
              aesKeyBase64: att.aesKeyBase64,
              fullUrl: att.fullUrl,
              signal,
            })
            signal?.throwIfAborted()
            const safeDest = await resolveSafeWeixinDownloadPath(att.name, downloadDir)
            await writeFile(safeDest, buf)
            att.localPath = safeDest
            att.size = buf.length
          } catch {}
        }
      }

      signal?.throwIfAborted()
      const chatMsg: WeixinChatMessage = {
        id: norm.id,
        direction: 'in',
        peerId: norm.fromUserId,
        text: norm.text,
        attachments: norm.attachments,
        createdAt: norm.createdAt,
        contextToken: norm.contextToken,
      }
      messages.push(chatMsg)
      if (messages.length > 200) messages = messages.slice(-200)

      const existingPeer = peers.get(norm.fromUserId)
      const snippet = chatMsg.text || (chatMsg.attachments[0] ? `[${chatMsg.attachments[0].kind}] ${chatMsg.attachments[0].name}` : '[消息]')
      peers.set(norm.fromUserId, {
        peerId: norm.fromUserId,
        label: existingPeer?.label || (norm.fromUserId === activeCreds?.userId ? '我的微信' : `微信用户 ${norm.fromUserId.slice(-6)}`),
        lastText: snippet.slice(0, 80),
        lastAt: chatMsg.createdAt,
        unread: (existingPeer?.unread || 0) + (activePeerId === norm.fromUserId ? 0 : 1),
        contextToken: norm.contextToken || existingPeer?.contextToken,
      })
      if (!activePeerId) activePeerId = norm.fromUserId
      added.push(chatMsg)

      if (notifyOnMessage) {
        void orca.host.call('notifications.show', {
          title: '微信 Bot 收到新消息',
          body: snippet.slice(0, 120),
        }).catch(() => {})
      }

      void handleAutoRouteIfEnabled(chatMsg, client)
    }

    if (added.length) {
      await persistState()
      await refreshStatusBar()
      orca.panels.post('wx.messages', {
        peers: getSortedPeers(),
        activePeerId,
        added,
      })
    }
    return added
  }

  function stopLongPollLoop(): void {
    sessionVersion++
    receiver?.abort()
    receiver = null
    pollState = 'idle'
  }

  function startLongPollLoop(): void {
    if (!enableBackgroundPoll || receiver || stopped) return
    const controller = new AbortController()
    receiver = controller
    const { signal } = controller
    pollState = 'starting'
    void (async () => {
      let backoffMs = 1500
      let initialized = false
      while (!signal.aborted) {
        try {
          await loadState()
          signal.throwIfAborted()
          const client = await getClient(true)
          signal.throwIfAborted()
          if (!client) return
          if (!initialized) {
            // The panel normally resolves remote bot names. Restore that mapping headlessly too.
            if (autoRoute.enabled) await listOrcaTargets()
            signal.throwIfAborted()
            try { await client.notifyStart?.() } catch {}
            initialized = true
          }
          signal.throwIfAborted()
          pollState = 'polling'
          pollAttempts++
          const resp = await client.getUpdates(syncBuf, 35000, signal)
          if (signal.aborted) return
          if (resp?.errcode === -14 || resp?.ret === -14) {
            pollState = 'expired'
            orca.panels.post('wx.status', { connected: false, error: '微信会话已过期，请重新扫码登录' })
            return
          }
          if (Number(resp?.ret) || Number(resp?.errcode)) throw new Error('getUpdates failed')
          pollState = 'processing'
          if (Array.isArray(resp?.msgs) && resp.msgs.length > 0) {
            await processInboundRawMessages(resp.msgs, client, signal)
          }
          // Checkpoint after processing, including batches made entirely of replayed messages.
          signal.throwIfAborted()
          const next = resp?.get_updates_buf
          if (typeof next === 'string' && next && next !== syncBuf) {
            await orca.host.call('storage.set', { key: STORAGE_SYNC_BUF_KEY, value: next })
            if (!signal.aborted) syncBuf = next
          }
          backoffMs = 1500
        } catch {
          if (signal.aborted) return
          pollState = 'retrying'
          await delay(backoffMs, undefined, { signal }).catch(() => {})
          backoffMs = Math.min(backoffMs * 2, 15000)
        }
      }
    })().finally(() => {
      if (receiver !== controller) return
      receiver = null
      if (pollState !== 'expired') pollState = 'idle'
    })
  }

  // Authenticated loopback RPC proxy for MCP server & Mirasim bridge (keeps botToken inside secrets:own)
  async function startLocalProxy(): Promise<void> {
    if (!enableLocalProxy) return
    const sessionToken = randomBytes(32).toString('hex')
    const expectedAuth = Buffer.from(`Bearer ${sessionToken}`, 'utf8')

    const srv = createServer(async (req, res) => {
      try {
        if (req.method !== 'POST' || req.url !== '/rpc') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
          return
        }
        const authBuf = Buffer.from(String(req.headers.authorization || ''), 'utf8')
        if (authBuf.length !== expectedAuth.length || !timingSafeEqual(authBuf, expectedAuth)) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }))
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of req) {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += b.length
          if (total > 256 * 1024) {
            res.writeHead(413, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'PAYLOAD_TOO_LARGE' }))
            return
          }
          chunks.push(b)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        const method = String(body?.method || '')
        const args = body?.args || {}

        await loadState()
        const creds = await loadCreds()

        if (method === 'status') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            result: {
              connected: Boolean(creds) && pollState !== 'expired',
              pollState,
              pollAttempts,
              accountId: creds?.accountId || null,
              userId: creds?.userId || null,
              peers: getSortedPeers(),
              activePeerId,
              messageCount: messages.length,
            },
          }))
          return
        }

        if (method === 'listMessages') {
          const peerId = args.peerId ? String(args.peerId) : activePeerId
          const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100)
          const filtered = peerId ? messages.filter((m) => m.peerId === peerId) : messages
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            result: {
              connected: Boolean(creds) && pollState !== 'expired',
              peerId: peerId || null,
              peers: getSortedPeers(),
              messages: filtered.slice(-limit),
            },
          }))
          return
        }

        if (method === 'sendText') {
          const client = await getClient()
          if (!client) {
            res.writeHead(503, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'WEIXIN_NOT_LOGGED_IN' }))
            return
          }
          const toUserId = String(args.peerId || activePeerId || creds?.userId || '').trim()
          const text = String(args.text || '').trim()
          if (!toUserId || !text) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: '缺少收件人或消息内容（请先从手机微信给 Bot 发一条消息建立会话）' }))
            return
          }
          const peer = peers.get(toUserId)
          const sent = await client.sendText({ toUserId, text, contextToken: peer?.contextToken })
          const outMsg: WeixinChatMessage = {
            id: sent.messageId,
            direction: 'out',
            peerId: toUserId,
            text,
            attachments: [],
            createdAt: Date.now(),
          }
          messages.push(outMsg)
          if (messages.length > 200) messages = messages.slice(-200)
          peers.set(toUserId, {
            peerId: toUserId,
            label: peer?.label || (toUserId === creds?.userId ? '我的微信' : `微信用户 ${toUserId.slice(-6)}`),
            lastText: text.slice(0, 80),
            lastAt: outMsg.createdAt,
            unread: 0,
            contextToken: peer?.contextToken,
          })
          await persistState()
          orca.panels.post('wx.messages', { peers: getSortedPeers(), activePeerId, added: [outMsg] })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, result: { messageId: sent.messageId, peerId: toUserId } }))
          return
        }

        if (method === 'sendFile') {
          const client = await getClient()
          if (!client) {
            res.writeHead(503, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'WEIXIN_NOT_LOGGED_IN' }))
            return
          }
          const toUserId = String(args.peerId || activePeerId || creds?.userId || '').trim()
          const filePath = String(args.filePath || '').trim()
          if (!toUserId || !filePath || !existsSync(filePath)) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: '文件不存在或缺少收件人' }))
            return
          }
          const peer = peers.get(toUserId)
          const sent = await client.sendFile({
            toUserId,
            filePath,
            caption: args.caption ? String(args.caption) : undefined,
            contextToken: peer?.contextToken,
          })
          const outMsg: WeixinChatMessage = {
            id: sent.messageId,
            direction: 'out',
            peerId: toUserId,
            text: args.caption ? String(args.caption) : '',
            attachments: [{ id: sent.messageId, kind: sent.kind, name: sent.fileName, localPath: filePath, size: sent.size }],
            createdAt: Date.now(),
          }
          messages.push(outMsg)
          if (messages.length > 200) messages = messages.slice(-200)
          await persistState()
          orca.panels.post('wx.messages', { peers: getSortedPeers(), activePeerId, added: [outMsg] })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, result: sent }))
          return
        }

        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'METHOD_NOT_ALLOWED' }))
      } catch (err: any) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err || 'RPC_FAILED') }))
      }
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once('error', rejectListen)
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', rejectListen)
        resolveListen()
      })
    })
    srv.unref()
    proxyServer = srv
    const addr = srv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    if (proxyInfoPath && port > 0) {
      await mkdir(dirname(proxyInfoPath), { recursive: true, mode: 0o700 })
      await writeFile(proxyInfoPath, JSON.stringify({ port, token: sessionToken, pid: process.pid }) + '\n', { mode: 0o600 })
      await chmod(proxyInfoPath, 0o600).catch(() => {})
    }
  }

  void startLocalProxy().catch(() => {})
  startLongPollLoop()

  activeStopFns.push(async () => {
    stopped = true
    stopLongPollLoop()
    if (activeLoginSession) activeLoginSession.cancelled = true
    if (activeClient?.notifyStop) await activeClient.notifyStop().catch(() => {})
    if (proxyServer) {
      const s = proxyServer
      proxyServer = null
      await new Promise<void>((r) => s.close(() => r()))
    }
    if (enableLocalProxy && proxyInfoPath) {
      await rm(proxyInfoPath, { force: true }).catch(() => {})
    }
  })

  // --- Commands ---
  orca.commands.register('weixin-bot.openPanel', async () => {
    const pluginKey = await resolveSelfPluginKey()
    await orcaCli(['plugin', 'open', pluginKey, '--panel', 'weixin-bot-chat', '--json'], 10000)
    return { opened: true }
  })

  // --- Panel RPC Handlers ---
  orca.panels.handle('wx.bootstrap', async (): Promise<WeixinBootstrapResult> => {
    await loadState()
    const [creds, targets] = await Promise.all([loadCreds(), listOrcaTargets()])
    await refreshStatusBar()
    const peerList = getSortedPeers()
    if (!activePeerId && peerList.length) activePeerId = peerList[0].peerId
    if (!activePeerId && creds?.userId) activePeerId = creds.userId
    const visibleMsgs = activePeerId ? messages.filter((m) => m.peerId === activePeerId) : messages
    return {
      connected: Boolean(creds) && pollState !== 'expired',
      accountId: creds?.accountId || null,
      userId: creds?.userId || null,
      peers: peerList,
      activePeerId,
      messages: visibleMsgs.slice(-100),
      notifyOnMessage,
      autoRoute,
      orcaBots: targets.bots,
      workspaces: targets.workspaces,
    }
  })

  orca.panels.handle('wx.startLogin', async () => {
    if (activeLoginSession) activeLoginSession.cancelled = true
    try {
      const qr = await qrFetcher({ baseUrl: DEFAULT_BASE_URL })
      const session = {
        cancelled: false,
        qrcode: qr.qrcode,
        qrcodeUrl: qr.qrcodeUrl,
        baseUrl: DEFAULT_BASE_URL,
      }
      activeLoginSession = session
      const qrSvgDataUrl = renderQrSvgDataUrl(qr.qrcodeUrl, 6, 3)

      // Background poll for scan / verifycode / confirm
      void (async () => {
        const deadline = Date.now() + 4 * 60 * 1000
        while (!stopped && !session.cancelled && Date.now() < deadline) {
          try {
            const st = await qrPoller({
              baseUrl: session.baseUrl,
              qrcode: session.qrcode,
              verifyCode: session.pendingVerifyCode,
              timeoutMs: 30000,
            })
            if (stopped || session.cancelled) break
            const status = String(st?.status || 'wait')

            if (status === 'scaned_but_redirect' && st?.redirect_host) {
              session.baseUrl = `https://${st.redirect_host}`
              orca.panels.post('wx.loginState', { status: 'scaned', message: '已扫码，请在手机微信上点确认…' })
              continue
            }
            if (status === 'scaned') {
              session.pendingVerifyCode = undefined
              orca.panels.post('wx.loginState', { status: 'scaned', message: '已扫码，请在手机微信上点确认…' })
            } else if (status === 'need_verifycode') {
              const wrong = Boolean(session.pendingVerifyCode)
              session.pendingVerifyCode = undefined
              orca.panels.post('wx.loginState', {
                status: 'need_verifycode',
                message: wrong ? '配对数字不匹配，请重新输入手机上显示的数字' : '请输入手机微信上显示的数字配对码',
              })
              // Wait until user submits verifyCode or cancels
              while (!stopped && !session.cancelled && !session.pendingVerifyCode && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 300))
              }
              continue
            } else if (status === 'expired' || status === 'verify_code_blocked') {
              orca.panels.post('wx.loginState', {
                status: 'expired',
                message: status === 'verify_code_blocked' ? '配对码输入错误次数过多，请重新获取二维码' : '二维码已过期，请点击刷新重试',
              })
              break
            } else if (status === 'confirmed' && st?.bot_token && st?.ilink_bot_id) {
              const creds: WeixinCredentials = {
                botToken: String(st.bot_token),
                accountId: String(st.ilink_bot_id),
                baseUrl: String(st.baseurl || DEFAULT_BASE_URL),
                userId: st.ilink_user_id ? String(st.ilink_user_id) : undefined,
                cdnBaseUrl: DEFAULT_CDN_BASE_URL,
              }
              await saveCreds(creds)
              if (creds.userId && !peers.has(creds.userId)) {
                peers.set(creds.userId, {
                  peerId: creds.userId,
                  label: '我的微信',
                  lastText: '扫码连接成功',
                  lastAt: Date.now(),
                  unread: 0,
                })
                activePeerId = creds.userId
                await persistState()
              }
              startLongPollLoop()
              await refreshStatusBar()
              orca.panels.post('wx.loginState', {
                status: 'confirmed',
                accountId: creds.accountId,
                userId: creds.userId || null,
                message: '微信扫码连接成功！现在可以在手机微信与 Orca 双向发消息了。',
              })
              break
            }
          } catch {
            await new Promise((r) => setTimeout(r, 1500))
          }
          await new Promise((r) => setTimeout(r, 800))
        }
      })()

      return { ok: true, qrSvgDataUrl, qrcodeUrl: qr.qrcodeUrl }
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err || '获取二维码失败') }
    }
  })

  orca.panels.handle('wx.submitVerifyCode', async ({ code }) => {
    if (!activeLoginSession || activeLoginSession.cancelled) {
      return { ok: false, error: '当前没有进行中的登录会话' }
    }
    const clean = String(code || '').trim()
    if (!clean) return { ok: false, error: '请输入配对数字' }
    activeLoginSession.pendingVerifyCode = clean
    return { ok: true }
  })

  orca.panels.handle('wx.logout', async () => {
    if (activeLoginSession) activeLoginSession.cancelled = true
    await clearCreds()
    await refreshStatusBar()
    return { ok: true }
  })

  orca.panels.handle('wx.selectPeer', async ({ peerId }) => {
    await loadState()
    const pid = String(peerId || '')
    activePeerId = pid || null
    const p = peers.get(pid)
    if (p && p.unread > 0) {
      p.unread = 0
      peers.set(pid, p)
      await persistState()
      await refreshStatusBar()
    }
    return {
      activePeerId,
      peers: getSortedPeers(),
      messages: activePeerId ? messages.filter((m) => m.peerId === activePeerId).slice(-100) : [],
    }
  })

  orca.panels.handle('wx.send', async ({ peerId, text, filePaths }) => {
    await loadState()
    const client = await getClient()
    const creds = await loadCreds()
    if (!client || !creds) return { ok: false, error: '请先扫码登录微信 Bot' }

    const toUserId = String(peerId || activePeerId || creds.userId || '').trim()
    if (!toUserId) return { ok: false, error: '请先从手机微信给 Bot 发一条消息以建立会话' }

    const cleanText = String(text || '').trim()
    const files = Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === 'string' && existsSync(p)) : []
    if (!cleanText && !files.length) return { ok: false, error: '请输入消息或选择附件' }

    const peer = peers.get(toUserId)
    try {
      const sentMsgs: WeixinChatMessage[] = []
      if (files.length) {
        for (let i = 0; i < files.length; i++) {
          const fp = files[i]
          const res = await client.sendFile({
            toUserId,
            filePath: fp,
            caption: i === 0 && cleanText ? cleanText : undefined,
            contextToken: peer?.contextToken,
          })
          sentMsgs.push({
            id: res.messageId,
            direction: 'out',
            peerId: toUserId,
            text: i === 0 ? cleanText : '',
            attachments: [{ id: res.messageId, kind: res.kind, name: res.fileName, localPath: fp, size: res.size }],
            createdAt: Date.now(),
          })
        }
      } else {
        const res = await client.sendText({ toUserId, text: cleanText, contextToken: peer?.contextToken })
        sentMsgs.push({
          id: res.messageId,
          direction: 'out',
          peerId: toUserId,
          text: cleanText,
          attachments: [],
          createdAt: Date.now(),
        })
      }

      for (const m of sentMsgs) messages.push(m)
      if (messages.length > 200) messages = messages.slice(-200)

      const last = sentMsgs[sentMsgs.length - 1]
      peers.set(toUserId, {
        peerId: toUserId,
        label: peer?.label || (toUserId === creds.userId ? '我的微信' : `微信用户 ${toUserId.slice(-6)}`),
        lastText: (last.text || `[${last.attachments[0]?.kind || '文件'}] ${last.attachments[0]?.name || ''}`).slice(0, 80),
        lastAt: last.createdAt,
        unread: 0,
        contextToken: peer?.contextToken,
      })
      activePeerId = toUserId
      await persistState()
      return { ok: true, added: sentMsgs, peers: getSortedPeers() }
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err || '发送失败') }
    }
  })

  orca.panels.handle('wx.stageClipboardImage', async () => {
    if (process.platform !== 'darwin') return { ok: false, error: '当前快捷贴图仅支持 macOS' }
    try {
      const stageDir = join(tmpdir(), 'orca-weixin-bot-stage')
      await mkdir(stageDir, { recursive: true })
      const outPng = join(stageDir, `clip-${Date.now()}.png`)
      const outJpg = join(stageDir, `clip-${Date.now()}.jpg`)
      const script = `
        set outFile to POSIX file "${outPng}"
        try
          set imgData to the clipboard as «class PNGf»
          set f to open for access outFile with write permission
          set eof f to 0
          write imgData to f
          close access f
          return "OK"
        on error
          return "NO_IMG"
        end try
      `
      const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 6000 })
      if (!stdout.includes('OK') || !existsSync(outPng)) return { ok: false, error: '剪贴板中没有图片' }
      const st = await stat(outPng)
      if (st.size > 500 * 1024) {
        await execFileAsync('sips', ['-Z', '1920', '-s', 'format', 'jpeg', '-s', 'formatOptions', '84', outPng, '--out', outJpg], { timeout: 8000 }).catch(() => null)
        if (existsSync(outJpg)) return { ok: true, filePath: outJpg, name: basename(outJpg) }
      }
      return { ok: true, filePath: outPng, name: basename(outPng) }
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err || '读取剪贴板失败') }
    }
  })

  orca.panels.handle('wx.openAttachment', async ({ localPath, reveal }) => {
    const p = String(localPath || '')
    if (!p || !existsSync(p)) return { ok: false, error: '文件不存在' }
    if (process.platform === 'darwin') {
      const args = reveal || !isSafeWeixinOpenExtension(p) ? ['-R', p] : [p]
      await execFileAsync('open', args, { timeout: 6000 }).catch(() => {})
      return { ok: true }
    }
    if (process.platform === 'win32') {
      if (reveal || !isSafeWeixinOpenExtension(p)) {
        const child = spawn('explorer.exe', [`/select,${p}`], { detached: true, stdio: 'ignore' })
        child.unref()
      } else {
        const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', p], { detached: true, stdio: 'ignore' })
        child.unref()
      }
      return { ok: true }
    }
    if (process.platform === 'linux') {
      const target = reveal || !isSafeWeixinOpenExtension(p) ? dirname(p) : p
      await execFileAsync('xdg-open', [target], { timeout: 6000 }).catch(() => {})
      return { ok: true }
    }
    return { ok: false, error: '不支持的系统打开命令' }
  })

  orca.panels.handle('wx.setNotify', async ({ enabled }) => {
    notifyOnMessage = Boolean(enabled)
    await orca.host.call('storage.set', { key: STORAGE_NOTIFY_KEY, value: notifyOnMessage }).catch(() => {})
    return { ok: true, notifyOnMessage }
  })

  orca.panels.handle('wx.setAutoRoute', async ({ enabled, targetBot }) => {
    autoRoute = { enabled: Boolean(enabled), targetBot: String(targetBot || '').trim() }
    await orca.host.call('storage.set', { key: STORAGE_AUTOROUTE_KEY, value: autoRoute as any }).catch(() => {})
    return { ok: true, autoRoute }
  })

  orca.panels.handle('wx.openWorkbench', async () => {
    try {
      await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
      const wbPath = join(CONFIG_DIR, 'workbench.wxchat')
      if (!existsSync(wbPath)) {
        await writeFile(wbPath, JSON.stringify({ type: 'orca-weixin-bot-workbench', version: 1 }, null, 2) + '\n', 'utf8')
      }
      const pluginKey = await resolveSelfPluginKey()
      await orcaCli(['plugin', 'open', pluginKey, '--editor', wbPath, '--json'], 10000)
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err || '打开大屏失败') }
    }
  })

  orca.panels.handle('wx.dispatchToOrca', async ({ mode, targetBot, targetServer, workspacePath, text }) => {
    const clean = String(text || '').trim()
    if (!clean) return { ok: false, error: '内容为空' }
    if (mode === 'bot' && targetBot) {
      const res = await deliverToOrcaBot(
        String(targetBot),
        `以下是手机微信发来的指令，请处理：\n\n${clean}`,
        targetServer ? String(targetServer) : undefined,
      )
      return res.ok ? { ok: true } : { ok: false, error: res.error || '派发失败' }
    }
    if (workspacePath) {
      const res = await orcaCli(
        [
          'agent',
          'launch',
          '--agent',
          'antigravity',
          '--worktree',
          `path:${workspacePath}`,
          '--surface',
          'chat',
          '--focus',
          '--prompt',
          `以下是手机微信发来的任务，请据此执行：\n\n${clean}`,
          '--json',
        ],
        20000
      )
      return res.ok ? { ok: true } : { ok: false, error: res.code || '启动工作区对话失败' }
    }
    return { ok: false, error: '请选择目标 Bot 或工作区' }
  })

  // Test helper hook to feed mock inbound messages cleanly in unit tests
  orca.panels.handle('wx._ingestForTest', async ({ rawMsgs }) => {
    await loadState()
    const client = await getClient()
    if (!client) return { ok: false, count: 0 }
    const added = await processInboundRawMessages(Array.isArray(rawMsgs) ? rawMsgs : [], client)
    return { ok: true, count: added.length }
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  registerWorkerHandlers(orca)
}

export async function deactivate(): Promise<void> {
  const fns = activeStopFns
  activeStopFns = []
  for (const fn of fns) {
    await Promise.resolve(fn()).catch(() => {})
  }
}
