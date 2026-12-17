import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Resolves the Orca CLI binary across macOS, Windows, and Linux.
 * On Windows, avoids picking the Electron GUI `Orca.exe` by preferring `resources/bin/orca.exe`.
 */
export function resolveOrcaBin(
  platform = process.platform,
  env = process.env,
  cwd = process.cwd(),
  execPath = process.execPath,
  fileExists = existsSync,
) {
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

export function defaultOrcaCliRunner(args, timeoutMs = 20000) {
  const bin = resolveOrcaBin()
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    let stdout = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolve({ ok: false, code: 'TIMEOUT' })
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: 'ORCA_CLI_UNAVAILABLE' })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        const parsed = JSON.parse(stdout.trim())
        if (parsed && parsed.ok) {
          resolve({ ok: true, data: parsed })
          return
        }
        resolve({ ok: false, data: parsed, code: parsed?.error?.code || 'ORCA_CLI_FAILED' })
      } catch {
        resolve({ ok: code === 0, code: code === 0 ? undefined : 'ORCA_CLI_FAILED' })
      }
    })
  })
}

export async function listOrcaBots(orcaCli = defaultOrcaCliRunner) {
  const res = await orcaCli(['bot', 'list', '--json'], 8000).catch(() => ({ ok: false, data: null }))
  const rawBots = Array.isArray(res?.data?.result?.bots)
    ? res.data.result.bots
    : Array.isArray(res?.data?.bots)
      ? res.data.bots
      : []
  return rawBots
    .filter((b) => b?.name)
    .map((b) => {
      const name = String(b.name)
      const server = String(b?.server?.on || b?.server?.name || '').trim() || undefined
      return {
        name,
        purpose: String(b.purpose || b.specialty || '').slice(0, 80),
        ...(server ? { server } : {}),
      }
    })
}

/**
 * Dispatches a message to any local or paired-server Orca Bot via `bot chats` + `agent send`.
 */
export async function deliverToOrcaBot(orcaCli, { targetBot, text, server }) {
  const botName = String(targetBot || '').trim()
  const message = String(text || '').trim()
  if (!botName) return { ok: false, error: '请选择目标 Orca Bot' }
  if (!message) return { ok: false, error: '派发内容不能为空' }

  const envArgs = server ? ['--environment', String(server)] : []
  const chatsRes = await orcaCli(['bot', 'chats', '--bot', botName, ...envArgs, '--json'], 10000)
  if (!chatsRes.ok) {
    return { ok: false, error: chatsRes.code || '读取目标 Bot 会话列表失败' }
  }
  const rawChats = Array.isArray(chatsRes?.data?.result?.chats)
    ? chatsRes.data.result.chats
    : Array.isArray(chatsRes?.data?.chats)
      ? chatsRes.data.chats
      : []
  const openChats = rawChats.filter((c) => c?.id && !c.closed)
  const homeChat = openChats.find((c) => c.home) || openChats[0]
  if (!homeChat?.id) {
    return { ok: false, error: `未找到「${botName}」可用的 Home Chat，请先在 Orca 中打开一次该 Bot` }
  }
  const chatId = String(homeChat.id)
  const sendRes = await orcaCli(
    ['agent', 'send', '--id', `orca_session_id:${chatId}`, '--text', message, ...envArgs, '--json'],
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
  return { ok: true, chatId, requestId, server: server || undefined }
}
