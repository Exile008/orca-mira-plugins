// Adapted from ZSeven-W/craft-flow (MIT License, Copyright (c) 2026 Fini Yang)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { acquirePackLock } from '../lib/fs-store.mjs'
import { inspectMusic } from './music-file.mjs'
import { watchMusicOriginal } from './flow-download.mjs'
import { createMusicMac } from './flow-music-mac.mjs'

const digest = (value) => createHash('sha256').update(value).digest('hex')
const identity = (page) => digest(JSON.stringify([page.profile, page.ref.url]))
const stale = '音乐对话或本次确认已失效，请重新连接。'
const pendingMessage = '请在原工程检查这次配乐。请勿重复发送。'
const uncertain = '无法确定制作人是否收到了这条消息。请核对原对话，未自动重发。'
const hash = /^[0-9a-f]{64}$/
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
const samePage = (a, b) =>
  a.profile === b.profile &&
  a.model === b.model &&
  a.ref.pid === b.ref.pid &&
  a.ref.doc === b.ref.doc &&
  a.ref.window === b.ref.window &&
  a.ref.url === b.ref.url

export function createFlowMusic({
  directory,
  verifyProject = () => {},
  save,
  mac = createMusicMac(),
  now = Date.now,
  watch = watchMusicOriginal,
  results = {
    async find(page, job, signal) {
      return (await mac({ ...page, op: 'find', promptHash: job.promptHash }, signal)).candidate
    },
    async download(page, job, candidate, signal, arm) {
      const reply = await mac({ ...page, op: 'download', promptHash: job.promptHash, candidate }, signal, arm)
      if (!reply.downloaded) throw new Error('未能确认下载结果，请检查原曲，切勿重复生成。')
    },
  },
} = {}) {
  let connection
  let approval
  function connect(page, projectId, pending) {
    const { profile, model, credits, plan, grantPending } = page
    const connectionId = randomUUID()
    connection = { page, projectId, connectionId, expiresAt: now() + 15 * 60_000 }
    return { connectionId, profile, model, credits, plan, grantPending, ...pending }
  }
  function read(file) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!st) return null
    try {
      if (
        !st.isFile() ||
        st.nlink !== 1 ||
        st.size > 2048 ||
        (process.platform !== 'win32' && (st.mode & 0o077)) ||
        (typeof process.getuid === 'function' && st.uid !== process.getuid())
      ) {
        throw new Error()
      }
      const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try {
        const check = fs.fstatSync(fd)
        if (st.ino !== check.ino || st.dev !== check.dev || st.size !== check.size) throw new Error()
        const job = JSON.parse(fs.readFileSync(fd, 'utf8'))
        if (!hash.test(job.session) || !hash.test(job.promptHash) || !/^[a-f0-9-]{36}$/.test(job.id) || !Number.isSafeInteger(job.createdAt)) {
          throw new Error()
        }
        return job
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      throw new Error('无法核实本地音乐任务，请查看原对话，避免重复生成。')
    }
  }

  function peekPending(projectId) {
    if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{3,80}$/.test(projectId)) return null
    const file = path.join(directory, 'flow-music-' + digest(projectId) + '.json')
    try {
      const job = read(file)
      return job ? { pending: true, pendingId: job.id, createdAt: job.createdAt } : null
    } catch {
      return { pending: true, pendingId: null, error: '无法核实本地音乐任务' }
    }
  }

  async function request(args, signal) {
    const { projectId, action } = args
    signal?.throwIfAborted()
    if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{3,80}$/.test(projectId)) {
      throw new Error('请先选择一个本地项目。')
    }
    verifyProject(projectId)
    const release = acquirePackLock(directory, 'flow-music')
    try {
      const file = path.join(directory, 'flow-music-' + digest(projectId) + '.json')
      const job = read(file)
      const pending = job ? { pending: true, pendingId: job.id, createdAt: job.createdAt } : {}
      if (action === 'peek') {
        return {
          connected: Boolean(connection && connection.projectId === projectId && connection.expiresAt > now()),
          ...(connection && connection.projectId === projectId && connection.expiresAt > now()
            ? {
                connectionId: connection.connectionId,
                profile: connection.page.profile,
                model: connection.page.model,
                credits: connection.page.credits,
                plan: connection.page.plan,
                grantPending: connection.page.grantPending,
              }
            : {}),
          ...pending,
        }
      }
      if (action === 'inspect') {
        connection = approval = null
        const page = await mac({ op: 'inspect' }, signal)
        return connect(page, projectId, pending)
      }
      if (action === 'forget' || action === 'collect') {
        if (!job || job.id !== args.pendingId) throw new Error('未找到对应的本机音乐任务。请重新连接。')
        if (action === 'forget') {
          fs.unlinkSync(file)
          connection = approval = null
          return { pending: false, forgotten: true }
        }
        const page = await mac({ op: 'locate' }, signal)
        if (identity(page) !== job.session) throw new Error('请先选中原来的 Flow Music 账号和对话。')
        const candidate = await results.find(page, job, signal)
        if (!candidate) {
          return {
            ...pending,
            retryable: true,
            message: '尚未识别到唯一匹配的歌曲。可稍后再检查或从官网手动导入，请勿重复生成。',
          }
        }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-music-'))
        const output = path.join(dir, 'original.mp3')
        let listener
        try {
          await results.download(page, job, candidate, signal, () => {
            signal?.throwIfAborted()
            if (listener || !release.isStillHeld() || read(file)?.id !== job.id) throw new Error(stale)
            listener = watch(candidate.title, output, { signal, format: 'mp3' })
          })
          if (!listener) throw new Error('未启动本次 MP3 接收，请核对原作品。')
          await listener.result
          signal?.throwIfAborted()
          const buffer = fs.readFileSync(output)
          const info = inspectMusic(buffer)
          if (info.ext !== '.mp3' || (candidate.durationSec && Math.abs(candidate.durationSec - info.durationSec) > 1.2)) {
            throw new Error('下载的音轨与官网不符，未导入。')
          }
          verifyProject(projectId)
          if (!release.isStillHeld() || read(file)?.id !== job.id) throw new Error(stale)
          const saved = await save(projectId, { buffer, ...info }, candidate.title, job.id)
          fs.unlinkSync(file)
          return { ...saved, pending: false }
        } finally {
          listener?.cancel()
          fs.rmSync(dir, { recursive: true, force: true })
        }
      }
      if (job) throw new Error(pendingMessage)
      if (action === 'draft') {
        approval = null
        const c = connection
        if (!c || c.connectionId !== args.connectionId || c.projectId !== projectId || c.expiresAt <= now() || !c.page.model) {
          throw new Error(stale)
        }
        const prompt = args.prompt?.trim()
        if (!prompt || prompt.length > 4000) throw new Error('请输入不超过 4000 字的配乐描述。')
        const page = await mac({ ...c.page, op: 'draft', prompt }, signal)
        if (!page.drafted || !samePage(c.page, page)) throw new Error(stale)
        const data = connect(page, projectId)
        if (!Number.isSafeInteger(page.credits) || page.credits <= 0 || !['MEMBER', 'PLUS', 'STARTER', 'FREE'].includes(page.plan)) {
          return data
        }
        approval = { projectId, prompt, page, id: randomUUID(), expiresAt: now() + 120_000 }
        return { ...data, approvalId: approval.id, expiresAt: approval.expiresAt }
      }
      if (action !== 'confirmSend') throw new Error('不支持的音乐操作。')
      const a = approval
      approval = null
      if (!a || a.id !== args.approvalId || projectId !== a.projectId || args.acceptUnpriced !== true || a.expiresAt <= now() || a.prompt !== args.prompt?.trim()) {
        throw new Error(stale)
      }
      signal?.throwIfAborted()
      const record = { id: randomUUID(), session: identity(a.page), promptHash: digest(a.prompt), createdAt: now() }
      fs.writeFileSync(file, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      connection = null
      try {
        const result = await mac({ ...a.page, op: 'confirmSend', prompt: a.prompt, approvedOnce: true, expiresAt: a.expiresAt }, signal)
        if (!result.sent) throw new Error(uncertain)
      } catch (err) {
        if (err?.beforeSend === true) {
          fs.unlinkSync(file)
          throw err
        }
        throw new Error(uncertain)
      }
      return { pending: true, pendingId: record.id, createdAt: record.createdAt }
    } finally {
      release()
    }
  }

  request.peekPending = peekPending
  return request
}
