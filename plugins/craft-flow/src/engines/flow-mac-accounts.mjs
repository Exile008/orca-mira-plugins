// Adapted from ZSeven-W/craft-flow (MIT License, Copyright (c) 2026 Fini Yang)
import { randomUUID } from 'node:crypto'
import { accountKey } from './flow-account-book.mjs'
import { canonicalProject } from './flow-mac-start.mjs'

export const accountActions = new Set(['macAccounts', 'macSwitch', 'macForgetAccount', 'macAddAccount'])
const samePage = (a, b) =>
  a &&
  b &&
  a.pid === b.pid &&
  a.window === b.window &&
  a.doc === b.doc &&
  canonicalProject(a.url) &&
  canonicalProject(a.url) === canonicalProject(b.url) &&
  (a.title === undefined || a.title === b.title)

const stale = () => Object.assign(new Error('账号列表已变化，请刷新列表后重新选择。'), { macCode: 'CHANGED' })
const mismatch = () => Object.assign(new Error('无法核实原账号。请在 Chrome 核对 Flow 账号和项目，再刷新列表。'), { macCode: 'ACCOUNT' })

export function publicAccount(raw, expected) {
  const key = accountKey(raw?.email)
  if (!key || (expected && expected !== key)) throw mismatch()
  const result = { email: raw.email.trim().toLowerCase(), accountKey: key }
  if (Number.isSafeInteger(raw.credits) && raw.credits >= 0) result.credits = raw.credits
  return result
}

export function flowAccounts({ book, now, run }) {
  let menu
  const clear = () => {
    menu = undefined
  }
  const savedFor = (url) => book?.list().find((entry) => entry.url === canonicalProject(url))
  async function read(ref, signal, expected) {
    signal?.throwIfAborted()
    const result = await run({ op: 'account', ref }, signal)
    signal?.throwIfAborted()
    if (
      !samePage(ref, result?.ref) ||
      !Array.isArray(result.items) ||
      typeof result.ref.title !== 'string' ||
      !result.ref.title.trim() ||
      result.ref.title.length > 160
    ) {
      throw mismatch()
    }
    const account = publicAccount(result.account, expected)
    return { ...result, account }
  }
  async function list(link, projectId, signal) {
    clear()
    const saved = book.list()
    const rows = new Map()
    for (const row of saved) rows.set(row.key, { ...row, remembered: true })
    const open = await run({ op: 'accounts' }, signal)
    if (!Array.isArray(open?.refs)) throw mismatch()
    let incomplete = !!open.incomplete || open.refs.length > 10
    for (const candidate of open.refs.slice(0, 10)) {
      signal?.throwIfAborted()
      if (!canonicalProject(candidate?.url)) {
        incomplete = true
        continue
      }
      try {
        const { ref, account } = await read(candidate, signal)
        const key = accountKey(account.email)
        const url = canonicalProject(ref.url)
        const entry = rows.get(key)
        const current = !!(link && link.accountKey === key && samePage(link.ref, ref))
        if (entry?.current || (entry?.ref && !current && url !== entry.savedUrl)) continue
        const savedUrl = saved.find((r) => r.key === key)?.url
        rows.set(key, { key, url, savedUrl, ref: { ...ref }, account, current, remembered: !!savedUrl })
      } catch {
        signal?.throwIfAborted()
        incomplete = true
      }
    }
    const choices = new Map()
    const accounts = Array.from(rows.values())
      .sort((a, b) => Number(!!b.current) - Number(!!a.current))
      .map((item) => {
        const accountId = randomUUID()
        choices.set(accountId, item)
        return {
          accountId,
          accountKey: item.key,
          current: !!item.current,
          available: !!item.ref,
          remembered: item.remembered,
          url: item.url,
          ...(item.ref ? { ...item.account, title: item.ref.title } : { email: item.label }),
        }
      })
    menu = { choices, projectId, linkId: link?.id, until: now() + 5 * 60_000 }
    return { accounts, ...(incomplete ? { incomplete: true } : {}) }
  }
  function take(args, link) {
    const current = menu
    clear()
    const item = current?.choices.get(args.accountId)
    if (
      !item ||
      current.linkId !== link?.id ||
      current.projectId !== args.projectId ||
      current.until <= now() ||
      item.current ||
      !item.key
    ) {
      throw stale()
    }
    const saved = book.list().find((entry) => entry.key === item.key)
    if ((item.savedUrl || (item.remembered ? item.url : undefined)) !== saved?.url) throw stale()
    return { ...item, until: current.until }
  }
  return { read, list, clear, take, savedFor }
}
