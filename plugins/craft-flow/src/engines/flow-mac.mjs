// Adapted from ZSeven-W/craft-flow (MIT License, Copyright (c) 2026 Fini Yang)
// All host permission & user-facing hints updated for Orca.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { macScript } from './flow-mac-ui.mjs'
import { canonicalProject, macOnboarding } from './flow-mac-start.mjs'
import { reviewDeadline, trackingLifetime } from './flow-receipt.mjs'
import { accountKey } from './flow-account-book.mjs'
import { accountActions, flowAccounts, publicAccount } from './flow-mac-accounts.mjs'
import { flowDownloadName, watchFlowOriginal } from './flow-download.mjs'

export const FLOW_ERRORS = {
  PERMISSION: '请在 Mac 系统设置的「隐私与安全性 → 辅助功能」中打开 Orca 的权限，然后重新检查。',
  PRECHECK: '未完成官网复核。请先核对账号和项目，再查看所需积分。',
  CONNECT: '未检测到可连接的 Google Flow 项目页。请把普通 Chrome 切回已打开的 Google Flow 项目素材库标签页，且保持窗口在当前桌面、不要最小化，再点「连接当前项目」。',
  HOME: '请将想使用的 Flow 首页放在 Chrome 最前面，再点「使用当前 Flow 窗口」。',
  CHANGED: '项目、标签页、设置或报价已变化。请返回原项目并重新查价。',
  PAGE: '未能识别当前项目，请检查登录状态并打开 Flow 的素材库。',
  MENU: '请先收起官网打开的菜单，再试一次。',
  CONTROL: '官网的控件不可用。请检查该项目，未自动重试。',
  MODEL: '当前账号未显示指定模型。请使用其他创作方式。',
  DRAFT: '项目中已有草稿、参考素材或已启用 Flow Agent。请在官网处理后再查价。',
  INPUT: '未能核实提示词或报价。请检查官网草稿，未点击生成。',
  COST: '未能核实单份价格或设置，未提交。',
  ITEM: '无法唯一识别本次作品。请在官网查看结果并手动导入原件，不要重复生成。',
  ORIGINAL: '未识别到原始尺寸，未选择放大。请手动下载原件后导入成品库。',
  BUSY: '当前已在处理 Google Flow 请求，请稍候。',
  UNCERTAIN: '无法确认官网是否已接收本次生成。请先查看原项目，不要重复提交。',
  RESUME: '请在 Chrome 打开刚才的 Flow 项目。连接后只核对新作品，不会重复生成。',
  PENDING: '还没有找到唯一的新作品。请等官网生成完成，再检查原项目，无需重新生成。',
  WINDOW: '无法确认本次打开的 Chrome 窗口。请在 Chrome 中打开项目，再点「连接当前项目」。',
  CLOSED: '原项目窗口已关闭，请重新连接并检查结果。',
  MULTIPLE: '检测到多个已打开的 Google Flow 窗口。请将要使用的目标窗口置于 Chrome 最前方，再点「连接当前项目」。',
  RECEIPT: '无法保存本次生成记录。请确认本机数据目录可写后再查价，尚未提交。',
  REVIEW: '上次生成还没有核对，请先检查原项目中的作品。',
  STALE: '作品列表已变化或选择已过期。请刷新作品，再核对要取回的那一份。',
  ACCOUNT: '无法确认当前 Flow 账号。请在 Chrome 核对项目和账号，关闭账号面板后再检查连接。',
}

function fail(code) {
  throw Object.assign(new Error(FLOW_ERRORS[code] || FLOW_ERRORS.PAGE), { macCode: code }, code === 'REVIEW' ? { code: 'FLOW_REVIEW' } : {})
}
export { fail as failFlow }

const digest = (text) => createHash('sha256').update(text).digest('hex')
const projectHash = (id) => digest(JSON.stringify(['project', id ?? null]))
const titleHash = (title) => digest(JSON.stringify(['title', title]))
const itemHash = (item) => digest(JSON.stringify([item.mode, item.title]))
const hashes = (items) => items.map(itemHash).sort()
const trackable = (job) => !!(job?.tracking && !job.uncertain && !job.mediaHash)
const manualActions = new Set(['macReview', 'macOpenOriginal', 'macCollect'])

function trackingView(job, stage = 'waiting', percent = null) {
  const view = { tracking: true, linkId: job.id, mode: job.mode, expires: job.expires, stage }
  if (Number.isInteger(percent) && percent >= 0 && percent <= 100) view.percent = percent
  return view
}

function trackBusy() {
  throw Object.assign(new Error(FLOW_ERRORS.BUSY), { code: 'FLOW_TRACK_BUSY' })
}

const preSubmitFailures = new Set(['PERMISSION', 'CONNECT', 'CHANGED', 'MENU', 'MODEL', 'DRAFT', 'INPUT', 'COST', 'BUSY', 'CONTROL', 'PRECHECK', 'ACCOUNT'])

function runMac(payload, signal) {
  if (process.platform !== 'darwin') return Promise.resolve({ mac: 'missing' })
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', macScript],
      { timeout: 35_000, signal, maxBuffer: 256 * 1024, env: { PATH: '/usr/bin:/bin', HOME: os.homedir() } },
      (error, out) => {
        try {
          signal?.throwIfAborted()
          if (error) fail(payload.op === 'submit' ? 'UNCERTAIN' : 'PAGE')
          const result = JSON.parse(out)
          if (result.error) fail(result.error)
          resolve(result)
        } catch (err) {
          reject(err)
        }
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload))
  })
}

export async function openMac(settings, url = 'https://flow.google.com/', background = false) {
  if (process.platform !== 'darwin') fail('CONNECT')
  if (url && url !== 'https://flow.google.com/' && !canonicalProject(url)) fail('CHANGED')
  await promisify(execFile)(
    '/usr/bin/open',
    settings
      ? ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']
      : [...(background ? ['-g'] : []), '-b', 'com.google.Chrome', ...(url ? [url] : [])],
    { timeout: 12_000 },
  )
}

function selectable(items, mode) {
  const same = items.filter((i) => i.mode === mode)
  const counts = new Map()
  const keys = same.map(({ title }) => {
    try {
      flowDownloadName(title, mode, true)
    } catch {
      return ''
    }
    const key = title.normalize('NFC').trim().replace(/ +/g, '_')
    counts.set(key, (counts.get(key) || 0) + 1)
    return key
  })
  return same.map(({ title }, index) => ({ title, index })).filter(({ index }) => counts.get(keys[index]) === 1)
}

const first = (items, mode) => selectable(items, mode).find((item) => item.index === 0)?.title || ''

function view(link, items) {
  const library = { image: selectable(items, 'image'), video: selectable(items, 'video') }
  link.library = library
  return {
    connected: true,
    direct: true,
    mac: 'ready',
    linkId: link.id,
    title: link.ref.title,
    url: canonicalProject(link.ref.url),
    ...(link.account ? { account: { ...link.account } } : link.needsAccount ? { accountRequired: true } : {}),
    images: items.filter((i) => i.mode === 'image').length,
    videos: items.filter((i) => i.mode === 'video').length,
    firstImage: library.image.find((i) => i.index === 0)?.title || '',
    firstVideo: library.video.find((i) => i.index === 0)?.title || '',
    library,
  }
}

function newItem(before, mode, items, pending) {
  const previous = new Set(before.map((item) => item.mode + '/' + item.title))
  const added = items.filter((item) => !previous.has(item.mode + '/' + item.title))
  if (!added.length) return ''
  if (pending || added.length !== 1 || added[0].mode !== mode || !added[0].title) fail('ITEM')
  return added[0].title
}

function recoveredTitle(job, items) {
  const title = first(items, job.mode)
  if (!title || items.length !== job.beforeHashes.length + 1) return ''
  const candidate = itemHash({ mode: job.mode, title })
  if (
    job.beforeHashes.includes(candidate) ||
    (job.mediaHash && job.mediaHash !== candidate) ||
    (job.candidateHash && job.candidateHash !== candidate)
  ) {
    return ''
  }
  const remaining = hashes(items.filter((i) => itemHash(i) !== candidate))
  return remaining.length === job.beforeHashes.length && remaining.every((v, index) => v === job.beforeHashes[index]) ? title : ''
}

function reviewChoices(job, items) {
  const before = new Set(job.beforeHashes)
  const pinned = job.mediaHash || job.candidateHash
  return selectable(items, job.mode).filter(({ title }) => {
    const hash = itemHash({ mode: job.mode, title })
    return !before.has(hash) && (!pinned || pinned === hash)
  })
}

function inventoryKey({ ref, items }) {
  return digest(JSON.stringify([ref.pid, ref.window, ref.doc, ref.url, ref.title, items.map(itemHash)]))
}

async function nextItem(before, mode, inspect, sleep, signal, progress) {
  let candidate
  for (let i = 0; i < 100; i++) {
    await sleep(3200, undefined, { signal })
    const { items, percent, pending, queued, unavailable } = await inspect()
    if (unavailable) {
      candidate = undefined
      continue
    }
    if (queued && i % 4 === 0) progress(5, 100, 'Google Flow · 官网正在排队，请勿重复提交')
    if (Number.isInteger(percent) && percent >= 0 && percent <= 100) {
      progress(5 + Math.floor(percent * 0.65), 100, 'Google Flow · 官网生成进度 ' + percent + '%')
    }
    if (pending === 1) {
      candidate = undefined
      continue
    }
    if (pending) fail('ITEM')
    const title = newItem(before, mode, items, pending)
    if (!title && !candidate) continue
    if (candidate && candidate !== title) fail('ITEM')
    if (candidate === title) return title
    candidate = title
  }
  fail('ITEM')
}

export function createMacFlow({ run = runMac, open = openMac, watch = watchFlowOriginal, now = Date.now, sleep = wait, bookmark, receipt, book } = {}) {
  let link
  let quote
  let busy = false
  let loginStep
  let verifyingLogin
  let tracker
  let selection
  let switching
  const accounts = flowAccounts({ book, now, run })
  const readPending = () => (receipt?.readForReview ? receipt.readForReview(now()) : receipt?.read(now()))
  let recovery = readPending() || null

  function resetRecovery(rotate = true) {
    if (rotate && link && link.id === recovery?.id) link.id = 'mac-' + randomUUID()
    quote = null
    recovery = null
    tracker = null
    selection = null
  }
  function syncRecovery() {
    if (!receipt) return
    const disk = readPending()
    if (recovery && disk?.id !== recovery.id) resetRecovery()
    if (disk) quote = null
    recovery = disk
  }
  function forgetJob(rotate = true) {
    receipt?.forget()
    resetRecovery(rotate)
  }
  function rememberJob() {
    try {
      receipt?.save(recovery, now())
    } catch {}
  }
  function persistJob(job) {
    try {
      receipt?.save(job, now())
    } catch {
      throw Object.assign(new Error('生成后未能更新本地记录。请在原项目核对作品，不要重复生成。'), { macCode: 'RECEIPT' })
    }
  }
  const onboarding = macOnboarding({ run, open, now, sleep })
  let previous = canonicalProject(bookmark?.read())
  function syncConnection(action) {
    if (!book || !bookmark) return
    const url = canonicalProject(bookmark.read())
    const changed = url !== previous || (link?.accountKey && accounts.savedFor(url)?.key !== link.accountKey)
    if (!changed) return
    quote = null
    accounts.clear()
    link = null
    previous = url
    switching = undefined
    onboarding.stop()
    if (action !== 'status') fail('CHANGED')
  }
  function attach(result, expected) {
    const url = canonicalProject(result.ref?.url)
    if (!url || !Array.isArray(result.items)) fail('CONNECT')
    const recorded = accounts.savedFor(url)?.key
    const owner = accountKey(result.account?.email) || expected
    if (recorded && recorded !== owner) fail('ACCOUNT')
    onboarding.stop()
    accounts.clear()
    switching = undefined
    quote = null
    link = { id: 'mac-' + randomUUID(), ref: result.ref, account: result.account, accountKey: owner, needsAccount: !!book }
    let notSaved = false
    if (book && result.account) {
      try {
        book.remember(result.account.email, url)
      } catch {
        notSaved = true
      }
    }
    if (bookmark && url !== previous) {
      try {
        bookmark.save(url)
        previous = url
      } catch {
        previous = ''
        return { ...view(link, result.items), notSaved: true }
      }
    }
    return { ...view(link, result.items), ...(notSaved ? { notSaved: true } : {}) }
  }
  async function connect(result, signal, expected, strict = false, ticket) {
    expected ??= accounts.savedFor(result.ref.url)?.key
    let verified = result
    if (book) {
      try {
        verified = await accounts.read(result.ref, signal, expected)
      } catch (error) {
        signal?.throwIfAborted()
        if (strict || (expected && error.macCode === 'ACCOUNT')) throw error
        verified = { ...result, account: undefined }
      }
    }
    if (ticket?.cancelled) fail('CHANGED')
    return attach(verified, expected)
  }
  async function followLogin(args, signal) {
    const ticket = { id: args.taskId, cancelled: false }
    const transition = switching
    verifyingLogin = ticket
    try {
      const result = await onboarding.follow(args, signal)
      if (ticket.cancelled) fail('CHANGED')
      if (!result.ref) return result.paused && transition ? { paused: { ...result.paused, switching: true } } : result
      if (transition?.url && canonicalProject(result.ref.url) !== transition.url) fail('ACCOUNT')
      const expected = transition?.key || accounts.savedFor(result.ref.url)?.key
      return await connect(result, signal, expected, !!transition || !!expected, ticket)
    } finally {
      if (verifyingLogin === ticket) verifyingLogin = undefined
    }
  }
  function forgetCurrent() {
    const record = accounts.savedFor(previous)
    if (record) book.forget(record.key)
    bookmark?.forget()
    previous = ''
    accounts.clear()
    switching = undefined
  }
  async function accountRequest(args, signal) {
    quote = null
    if (!book || args.linkId !== link?.id || onboarding.pending()) fail('CHANGED')
    if (args.action === 'macAccounts') return accounts.list(link, args.projectId, signal)
    if (args.action === 'macAddAccount') {
      accounts.clear()
      const start = await onboarding.start('', signal)
      switching = {}
      return start
    }
    const selected = accounts.take(args, link)
    if (args.action === 'macForgetAccount') {
      if (!selected.remembered || link?.accountKey === selected.key) fail('CHANGED')
      if (accounts.savedFor(previous)?.key === selected.key) {
        bookmark?.forget()
        previous = ''
      }
      book.forget(selected.key)
      return accounts.list(link, args.projectId, signal)
    }
    if (selected.ref) {
      const verified = await accounts.read(selected.ref, signal, selected.key)
      if (now() >= selected.until) fail('STALE')
      return attach(verified)
    }
    const openProject = await find(selected.url, signal)
    if (now() >= selected.until) fail('STALE')
    if (openProject) return connect(openProject, signal, selected.key, true)
    const start = await onboarding.start(selected.url, signal)
    switching = { key: selected.key, url: selected.url }
    return start
  }
  async function find(url, signal) {
    const target = canonicalProject(url)
    if (!target) fail('CHANGED')
    const result = await run({ op: 'find', url: target }, signal)
    if (result.missing) return null
    if (canonicalProject(result.ref?.url) !== target) fail('CHANGED')
    return result
  }
  const support = async (signal) => {
    try {
      return (await run({ op: 'support' }, signal)).mac
    } catch {
      signal?.throwIfAborted()
      return 'unavailable'
    }
  }
  const active = () => !!link || !!previous || !!loginStep || !!onboarding.pending() || !!recovery || !!readPending()

  async function reviewOriginal(args, signal, importOriginal) {
    const { action, linkId, projectId, mode, mediaTitle, mediaIndex, taskId } = args
    const job = recovery
    const choice = selection
    selection = null
    if (
      !job ||
      job.id !== linkId ||
      job.projectHash !== projectHash(projectId) ||
      job.mode !== mode ||
      now() >= reviewDeadline(job) ||
      canonicalProject(job.url) !== job.url
    ) {
      fail('RESUME')
    }
    const collecting = action === 'macCollect'
    const selected = (item) => item.title === mediaTitle && item.index === mediaIndex
    const revision = digest(JSON.stringify(job))
    if (collecting && (!choice || choice.id !== taskId || choice.revision !== revision || now() >= choice.until || !choice.items.some(selected))) {
      fail('STALE')
    }
    let result = await find(job.url, signal)
    signal?.throwIfAborted()
    if (now() >= reviewDeadline(job) || (result && titleHash(result.ref.title) !== job.titleHash)) fail('RESUME')
    if (result && job.accountHash) {
      result = await accounts.read(result.ref, signal, job.accountHash)
      if (now() >= reviewDeadline(job)) fail('RESUME')
    }
    if (action === 'macOpenOriginal') {
      if (!result) await open(false, job.url, false)
      else {
        const { pid, window } = result.ref
        if (!pid || !window || !(await run({ op: 'show', target: { pid, window } }, signal)).shown) fail('WINDOW')
      }
      return { opened: true }
    }
    if (result && !Array.isArray(result.items)) fail('PAGE')
    const pending = !!result?.pending
    const items = result && !pending ? reviewChoices(job, result.items) : []
    if (!collecting) {
      if (items.length) {
        selection = {
          id: randomUUID(),
          revision,
          inventory: inventoryKey(result),
          until: Math.min(now() + 5 * 60_000, reviewDeadline(job)),
          items,
        }
      }
      return {
        review: {
          title: result?.ref.title || '',
          items: items.map((item) => ({ ...item })),
          taskId: selection?.id || '',
          pending,
          attempted: !!job.mediaHash,
          ...(!result ? { needsOpen: true } : {}),
        },
      }
    }
    if (!items.some(selected) || now() >= choice.until || choice.inventory !== inventoryKey(result)) fail('STALE')
    const attempted = { ...job, mediaHash: itemHash({ mode, title: mediaTitle }), attempt: (job.attempt || 0) + 1 }
    delete attempted.tracking
    try {
      if (receipt?.saveForReview) receipt.saveForReview(attempted, now())
      else receipt?.save(attempted, now())
    } catch {
      throw new Error('无法记录取回进度。请检查本机存储后再查找作品，尚未下载。')
    }
    recovery = attempted
    tracker = null
    try {
      return await importOriginal(result.ref, mediaTitle, result.items)
    } catch {
      throw Object.assign(new Error('未能确认导入。请先核对成品库和下载文件夹，再刷新作品取回。未重新生成。'), { code: 'FLOW_RECOVER' })
    }
  }

  async function locateResult(job, signal) {
    signal?.throwIfAborted()
    let result = await find(job.url, signal)
    if (!result && !job.reopened) {
      job.reopened = true
      if (job.tracking) persistJob(job)
      else rememberJob()
      signal?.throwIfAborted()
      const target = await onboarding.launch(job.url, signal)
      for (let i = 0; i < 30 && !result; i++) {
        await sleep(900, undefined, { signal })
        const read = await onboarding.readPage(target, job.url, false, signal)
        if (read.ref) result = read
      }
    }
    if (!result || canonicalProject(result.ref.url) !== canonicalProject(job.url) || titleHash(result.ref.title) !== job.titleHash || !Array.isArray(result.items)) {
      fail('RESUME')
    }
    return job.accountHash ? accounts.read(result.ref, signal, job.accountHash) : result
  }

  async function observe(job, signal, importing = false) {
    if (importing && (tracker?.id !== job.id || !tracker.ready)) fail('RESUME')
    if (tracker?.id !== job.id) tracker = { id: job.id }
    const state = tracker
    const pin = (candidate) => {
      if (job.candidateHash && job.candidateHash !== candidate) fail('ITEM')
      if (!job.candidateHash) {
        job.candidateHash = candidate
        persistJob(job)
      }
    }
    const waiting = (stage) => ({ view: trackingView(job, stage) })
    if (!state.ref) state.ref = (await locateResult(job, signal)).ref
    const read = async () => {
      signal?.throwIfAborted()
      if (now() >= job.expires || canonicalProject(state.ref?.url) !== job.url || titleHash(state.ref.title) !== job.titleHash) fail('RESUME')
      const snap = await run({ op: 'wait', ref: state.ref, onlyPending: true }, signal)
      signal?.throwIfAborted()
      if (now() >= job.expires || !Array.isArray(snap.items) || ![0, 1].includes(snap.pending)) fail('ITEM')
      return snap
    }
    try {
      const snap = await read()
      const title = !snap.pending && recoveredTitle(job, snap.items)
      if (importing) {
        if (snap.deferred) fail('PENDING')
        if (!title || state.ready !== itemHash({ mode: job.mode, title })) fail('ITEM')
        return { ref: state.ref, title, items: snap.items }
      }
      state.ready = undefined
      if (title) {
        const candidate = itemHash({ mode: job.mode, title })
        pin(candidate)
        if (snap.deferred) return { view: { ...trackingView(job), needsWindow: true } }
        if ((state.candidate && state.candidate !== candidate) || (state.partial && state.partial !== candidate)) fail('ITEM')
        state.candidate = candidate
        await sleep(1400, undefined, { signal })
        const second = await read()
        if (second.pending || recoveredTitle(job, second.items) !== title) fail('ITEM')
        if (second.deferred) return { view: { ...trackingView(job), needsWindow: true } }
        state.gaps = 0
        state.ready = candidate
        return waiting('ready')
      }
      if (state.candidate) fail('ITEM')
      state.gaps = 0
      const old = new Set(job.beforeHashes)
      const extra = snap.items.filter((item) => !old.has(itemHash(item)))
      if (extra.length > 1 || (extra.length && extra[0].mode !== job.mode)) fail('ITEM')
      if (!snap.pending && extra.length) {
        const partial = itemHash(extra[0])
        pin(partial)
        if (state.partial && state.partial !== partial) fail('ITEM')
        state.partial = partial
        if (snap.items.length > job.beforeHashes.length || (state.partialReads = (state.partialReads || 0) + 1) > 3) fail('ITEM')
        return waiting('waiting')
      }
      const baseline = JSON.stringify(hashes(snap.items)) === JSON.stringify(job.beforeHashes)
      if (
        baseline &&
        (snap.queued || !snap.pending) &&
        !job.woke &&
        !job.reopened &&
        now() >= job.expires - 29 * 60_000 &&
        now() >= (state.retryWakeAt || 0)
      ) {
        job.woke = true
        persistJob(job)
        const check = await run({ op: 'wakeQueue', ref: state.ref, before: snap.items, stalled: !snap.pending }, signal)
        if (check.deferred && !check.raised) {
          delete job.woke
          persistJob(job)
          state.retryWakeAt = now() + 20_000
        }
      }
      return { view: trackingView(job, snap.queued ? 'queued' : snap.pending ? 'rendering' : 'waiting', snap.percent) }
    } catch (error) {
      if (importing || signal?.aborted || now() >= job.expires) throw error
      if (error.macCode === 'CLOSED' && !job.reopened && !state.lost) {
        state.lost = true
        state.ref = (await locateResult(job, signal)).ref
        return waiting('waiting')
      }
      if (['PAGE', 'CONTROL'].includes(error.macCode) && (state.gaps = (state.gaps || 0) + 1) <= 3) return waiting('waiting')
      throw error
    }
  }

  async function request(args, { signal, save, progress = () => {} } = {}) {
    if (args.action === 'macStop' && args.taskId) {
      if (verifyingLogin?.id === args.taskId) verifyingLogin.cancelled = true
      if (verifyingLogin?.cancelled || onboarding.pending()?.taskId === args.taskId) switching = undefined
      return onboarding.stop(args.taskId)
    }
    if (args.action === 'status' && loginStep) await loginStep.catch(() => {})
    if (busy && args.action === 'macTrack') trackBusy()
    if (busy) fail('BUSY')
    busy = true
    const { action, mode, projectId } = args
    let temp
    let download
    let release
    let submittedHere = false

    async function importOriginal(ref, title, expectedItems) {
      signal?.throwIfAborted()
      flowDownloadName(title, mode, true)
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-original-'))
      const file = path.join(temp, mode === 'video' ? 'clip.mp4' : 'image')
      progress(72, 100, 'Google Flow · 正在取回原件')
      download = await watch(title, file, { signal, mode, tile: true })
      signal?.throwIfAborted()
      const result = await run({ op: 'download', ref, title, mode, ...(expectedItems ? { expectedItems } : {}) }, signal)
      if (!result.downloaded) fail('ORIGINAL')
      await download.result
      signal?.throwIfAborted()
      progress(94, 100, 'Google Flow · 正在保存到成品库')
      const saved = await save(file, mode, title)
      if (submittedHere || action === 'macCollect') forgetJob()
      return saved
    }

    try {
      signal?.throwIfAborted()
      const changesLink =
        book && ['status', 'macConnect', 'macResume', 'macForget', 'macPoll', 'macSelect', 'disconnect', 'quote'].includes(action)
      if (
        receipt?.lock &&
        (changesLink ||
          accountActions.has(action) ||
          manualActions.has(action) ||
          ['generate', 'macTrack', 'macImport', 'macRecover', 'macEndRecovery', 'latest'].includes(action))
      ) {
        try {
          release = receipt.lock()
        } catch {
          if (action === 'macTrack') trackBusy()
          fail('BUSY')
        }
      }
      syncRecovery()
      if (recovery && now() >= reviewDeadline(recovery)) resetRecovery()
      if (manualActions.has(action)) return await reviewOriginal(args, signal, importOriginal)
      if (action === 'macEndRecovery') {
        if (recovery && recovery.id !== args.linkId) fail('RESUME')
        if (recovery) forgetJob()
        quote = null
        return { ended: true }
      }
      if (recovery && action === 'status') {
        return {
          connected: false,
          mac: 'ready',
          linkId: recovery.id,
          expires: recovery.expires,
          reviewUntil: reviewDeadline(recovery),
          ...(recovery.mediaHash ? { attempted: true } : {}),
          ...(now() < recovery.expires && trackable(recovery) ? { canTrack: true } : {}),
          recovery: {
            mode: recovery.mode,
            uncertain: recovery.uncertain,
            otherProject: projectHash(projectId) !== recovery.projectHash,
          },
        }
      }
      if (recovery && !['macTrack', 'macImport', 'macRecover', 'macPermission', 'macOpen'].includes(action)) fail('REVIEW')
      if (!recovery) syncConnection(action)
      if (!onboarding.pending()) switching = undefined
      if (accountActions.has(action)) {
        loginStep = accountRequest(args, signal)
        return await loginStep
      }
      if (switching && action === 'status') {
        return { connected: false, mac: 'ready', paused: { ...onboarding.pending(), switching: true } }
      }
      if (
        switching &&
        !['macContinue', 'macPoll', 'macCreate', 'macShow', 'macSelect', 'macUseWindow', 'macOpen', 'macPermission'].includes(action)
      ) {
        fail('CHANGED')
      }
      if (action === 'macOpen' || action === 'macPermission') {
        await open(action === 'macPermission')
        return { opened: true }
      }
      if (action === 'macContinue') {
        loginStep = onboarding.resume(args.taskId, signal)
        return await loginStep
      }
      if (action === 'macForget' && !link) {
        forgetCurrent()
        recovery = quote = null
        onboarding.stop()
        return { connected: false, mac: await support(signal) }
      }
      if (action === 'macStart' || action === 'macResume' || (action === 'macUseWindow' && !args.taskId)) {
        if (action === 'macResume' && !previous) fail('CONNECT')
        if (action !== 'macResume' && (previous || link)) fail('CHANGED')
        quote = null
        if (action === 'macResume') {
          const result = await find(previous, signal)
          if (result) return await connect(result, signal, accounts.savedFor(previous)?.key, true)
        }
        loginStep = onboarding.start(action === 'macResume' ? previous : '', signal, action === 'macUseWindow')
        return await loginStep
      }
      if (['macPoll', 'macCreate', 'macShow', 'macSelect', 'macUseWindow'].includes(action)) {
        loginStep = followLogin(args, signal)
        return await loginStep
      }
      if (action === 'macRecover') {
        quote = null
        if (
          !recovery ||
          args.linkId !== recovery.id ||
          projectHash(projectId) !== recovery.projectHash ||
          mode !== recovery.mode ||
          now() >= recovery.expires
        ) {
          fail('RESUME')
        }
        const result = await locateResult(recovery, signal)
        const { items, pending } = result
        if (pending) fail('PENDING')
        if (!recoveredTitle(recovery, items)) fail('PENDING')
        if (now() >= recovery.expires) fail('RESUME')
        const restored = recovery.accountHash ? attach(result, recovery.accountHash) : await connect(result, signal)
        forgetJob()
        return restored
      }
      if (action === 'macConnect') {
        if (onboarding.pending()) throw new Error('请继续当前登录，或在登录卡片中点「连接当前项目」。')
        quote = null
        return await connect(await run({ op: 'connect', frontOnly: true }, signal), signal)
      }
      if (action === 'status') {
        if (link) {
          try {
            if (book) {
              const fresh = await accounts.read(link.ref, signal, link.accountKey)
              if (!link.accountKey) return attach(fresh)
              link.account = fresh.account
              return view(link, fresh.items)
            }
            return view(link, (await run({ op: 'status', ref: link.ref }, signal)).items)
          } catch (error) {
            signal?.throwIfAborted()
            if (book && !['CHANGED', 'CONNECT', 'CLOSED', 'WINDOW'].includes(error.macCode)) {
              quote = null
              link.account = undefined
              return view(link, [])
            }
            link = null
            quote = null
          }
        }
        const mac = await support(signal)
        const paused = onboarding.pending()
        if (previous && !paused && mac === 'ready') {
          try {
            const result = await find(previous, signal)
            if (result) return await connect(result, signal, accounts.savedFor(previous)?.key)
          } catch {
            signal?.throwIfAborted()
          }
        }
        return { connected: false, mac, remembered: !!previous, ...(paused ? { paused } : {}) }
      }
      if (action === 'macTrack' || action === 'macImport') {
        if (
          !trackable(recovery) ||
          args.linkId !== recovery.id ||
          projectHash(projectId) !== recovery.projectHash ||
          mode !== recovery.mode ||
          now() >= recovery.expires
        ) {
          fail('RESUME')
        }
        let observation
        try {
          observation = await observe(recovery, signal, action === 'macImport')
        } catch (error) {
          if (['ITEM', 'CHANGED'].includes(error.macCode) && now() < recovery.expires) {
            tracker = null
            delete recovery.tracking
            persistJob(recovery)
          }
          throw error
        }
        if (action === 'macTrack') return observation.view
        signal?.throwIfAborted()
        if (recovery.accountHash) {
          const fresh = await accounts.read(observation.ref, signal, recovery.accountHash)
          if (fresh.pending || inventoryKey(fresh) !== inventoryKey(observation) || now() >= recovery.expires) fail('RESUME')
        }
        recovery.mediaHash = itemHash({ mode, title: observation.title })
        persistJob(recovery)
        submittedHere = true
        return await importOriginal(observation.ref, observation.title, observation.items)
      }
      if (!link || args.linkId !== link.id) fail('CHANGED')
      const { id } = link
      let ref = link.ref
      const inspect = () => run({ op: 'status', ref }, signal)
      if (action === 'disconnect') {
        forgetCurrent()
        onboarding.stop()
        quote = null
        recovery = null
        link = null
        return { connected: false, mac: await support(signal) }
      }
      if (!['image', 'video'].includes(mode)) fail('CHANGED')
      if (book && !link.account) fail('ACCOUNT')
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (action === 'quote') {
        quote = null
        if (!prompt || prompt.length > 5000) fail('INPUT')
        const { account, ...expected } = await run({ op: 'quote', ref, mode, ...(book ? { expectedEmail: link.account.email } : {}) }, signal)
        if (book) link.account = publicAccount(account, link.accountKey)
        if (!Number.isSafeInteger(expected.credits) || expected.credits < 0 || !expected.details || !expected.settings?.length) fail('COST')
        const baseline = await inspect()
        if (baseline.pending) fail('BUSY')
        const status = view(link, baseline.items)
        quote = {
          id: randomUUID(),
          projectId,
          linkId: id,
          mode,
          hash: digest(prompt),
          expected,
          before: baseline.items,
          expires: now() + 120_000,
          revision: bookmark?.revision?.(),
        }
        return { ...status, credits: expected.credits, details: expected.details, quoteId: quote.id, expiresAt: quote.expires }
      }
      let title
      const prior = quote
      quote = null
      if (action === 'generate') {
        if (
          !prior ||
          prior.id !== args.quoteId ||
          prior.projectId !== projectId ||
          prior.linkId !== id ||
          prior.mode !== mode ||
          prior.hash !== digest(prompt) ||
          prior.expected.credits !== args.credits ||
          prior.expires <= now() ||
          prior.revision !== bookmark?.revision?.()
        ) {
          fail('CHANGED')
        }
        progress(1, 100, 'Google Flow · 正在复核本次积分')
        const job = {
          id,
          projectHash: projectHash(projectId),
          mode,
          url: canonicalProject(ref.url),
          ...(link.accountKey ? { accountHash: link.accountKey } : {}),
          titleHash: titleHash(ref.title),
          beforeHashes: hashes(prior.before),
          uncertain: true,
          expires: now() + trackingLifetime,
        }
        signal?.throwIfAborted()
        try {
          receipt?.save(job, now())
        } catch {
          fail('RECEIPT')
        }
        recovery = job
        let submitted
        try {
          submitted = await run(
            {
              op: 'submit',
              ref,
              mode,
              prompt,
              expected: prior.expected,
              before: prior.before,
              expires: prior.expires,
              ...(book ? { expectedEmail: link.account.email } : {}),
            },
            signal,
          )
          if (!submitted?.submitted || !Array.isArray(submitted.items)) fail('UNCERTAIN')
        } catch (error) {
          if (preSubmitFailures.has(error.macCode)) {
            forgetJob(false)
            throw error
          }
          throw Object.assign(new Error(FLOW_ERRORS.UNCERTAIN), { code: 'FLOW_UNCERTAIN' })
        }
        submittedHere = true
        recovery.uncertain = false
        recovery.beforeHashes = hashes(submitted.items)
        if (args.trackInPanel === true) {
          recovery.tracking = true
          persistJob(recovery)
          tracker = { id, ref }
          return trackingView(recovery)
        }
        rememberJob()
        progress(5, 100, 'Google Flow · 已点击生成，正在等待新作品')
        let queuedReads = 0
        let wakeChecks = 0
        let missingReads = 0
        let partialReads = 0
        let partialTitle = ''
        const track = async () => {
          let snapshot
          try {
            snapshot = await run({ op: 'wait', ref, prompt }, signal)
          } catch (error) {
            if (!signal?.aborted && ['PAGE', 'CONTROL'].includes(error.macCode) && ++missingReads <= 3) {
              queuedReads = 0
              return { unavailable: true }
            }
            if (error.macCode !== 'CLOSED' || recovery.reconnecting || signal?.aborted) throw error
            recovery.reconnecting = true
            progress(5, 100, 'Google Flow · 原窗口已关闭，正在找回项目，不会重复生成')
            const original = await locateResult(recovery, signal)
            ref = link.ref = original.ref
            snapshot = await run({ op: 'wait', ref, prompt }, signal)
          }
          missingReads = 0
          queuedReads = snapshot.queued && snapshot.pending === 1 ? queuedReads + 1 : 0
          if (queuedReads >= 18 && (queuedReads - 18) % 4 === 0 && wakeChecks < 6 && !recovery.reconnecting) {
            const check = await run({ op: 'wakeQueue', ref, before: submitted.items }, signal).catch((error) => {
              if (signal?.aborted || !['PAGE', 'CONTROL', 'CLOSED'].includes(error.macCode)) throw error
              return { raised: false }
            })
            wakeChecks = check.deferred && !check.raised ? wakeChecks + 1 : 6
            if (check.raised) progress(5, 100, 'Google Flow · 正在后台核对排队进度')
          }
          if (!snapshot.pending) {
            const added = newItem(submitted.items, mode, snapshot.items, 0)
            if (partialTitle && added && added !== partialTitle) fail('ITEM')
            if (added && !recoveredTitle(recovery, snapshot.items)) {
              if (snapshot.items.length > submitted.items.length || ++partialReads > 3) fail('ITEM')
              partialTitle = added
              return { unavailable: true }
            }
          }
          return snapshot
        }
        title = await nextItem(submitted.items, mode, track, sleep, signal, progress)
        if (recovery.accountHash) {
          const fresh = await accounts.read(ref, signal, recovery.accountHash)
          if (fresh.pending || recoveredTitle(recovery, fresh.items) !== title) fail('ITEM')
        }
        recovery.mediaHash = itemHash({ mode, title })
        rememberJob()
      } else if (action === 'latest') {
        const index = args.mediaIndex ?? 0
        const matches = (item) => item.index === index && item.title === args.mediaTitle
        if (!link.library?.[mode].some(matches)) fail('ITEM')
        const { items } = link.accountKey ? await accounts.read(ref, signal, link.accountKey) : await inspect()
        title = selectable(items, mode).find(matches)?.title
        if (!title) fail('ITEM')
        return await importOriginal(ref, title, items)
      } else {
        fail('CHANGED')
      }
      return await importOriginal(ref, title)
    } catch (error) {
      if (error.macCode === 'ACCOUNT') {
        quote = null
        error.code = 'FLOW_ACCOUNT'
        if (link && ['quote', 'generate', 'latest'].includes(action)) link.account = undefined
      }
      if (submittedHere) {
        const message = '已点击生成，尚未确认导入。请打开原项目核对结果，不要重复生成。'
        throw Object.assign(new Error(message), { code: 'FLOW_RECOVER' })
      }
      if (action === 'quote' && previous && ['CHANGED', 'CONNECT', 'PAGE'].includes(error.macCode)) {
        link = quote = null
        throw Object.assign(new Error('项目连接已变化，请重新连接并核对项目后查价。'), { code: 'FLOW_RECONNECT' })
      }
      throw error
    } finally {
      release?.()
      download?.cancel()
      if (temp) fs.rmSync(temp, { recursive: true, force: true })
      loginStep = undefined
      busy = false
    }
  }
  return { request, active }
}
