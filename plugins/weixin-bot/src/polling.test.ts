import { setTimeout as delay } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createWeixinClient } from './weixin-client.mjs'
import { deactivate, registerWorkerHandlers } from './worker'

const raw = { message_id: 42, from_user_id: 'peer', item_list: [{ type: 1, text_item: { text: 'test' } }] }

async function mountReceiver(client: any, route = false, history: { id: string }[] = []) {
  const host = mockHost({
    secrets: { weixinCredentials: JSON.stringify({ botToken: 'fixture' }) },
    storage: { wxSyncBuf: 'saved', wxMessages: history, wxNotify: false, wxAutoRoute: { enabled: route, targetBot: 'test' } },
    results: { 'statusBar.update': { ok: true }, 'workspace.list': { workspaces: [] } },
  })
  const sends: string[][] = []
  const worker = await mountWorker({
    deactivate,
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, {
        enableLocalProxy: false,
        writeMcpPointer: false,
        clientFactory: () => client,
        orcaCli: async (args) => {
          if (args[1] === 'list') return { ok: true, data: { bots: [{ name: 'test', server: { on: 'remote' } }] } }
          if (args[1] === 'chats') return { ok: true, data: { chats: [{ id: 'test' }] } }
          if (args[1] === 'send') sends.push(args)
          return { ok: true }
        },
      })
    },
  }, { host })
  return { worker, host, sends }
}

async function waitFor(condition: () => boolean, ms = 500) {
  const until = Date.now() + ms
  while (!condition() && Date.now() < until) await delay(10)
}

test('activation resumes from stored cursor without a sidebar, including remote auto-route', async () => {
  const calls: string[] = []
  const { worker, sends } = await mountReceiver({
    async getUpdates(cursor: string) {
      calls.push(cursor)
      return calls.length === 1 ? { msgs: [raw], get_updates_buf: 'next' } : new Promise(() => {})
    },
    async sendText() {},
  }, true)
  try {
    await waitFor(() => calls.length >= 2 && sends.length > 0)
    assert.deepEqual(calls, ['saved', 'next'])
    assert.equal(sends.length, 1)
    assert.ok(sends[0].includes('remote'))
    await Promise.all([worker.request('wx.bootstrap', {}), worker.request('wx.bootstrap', {})])
    assert.equal(calls.length, 2)
  } finally {
    await worker.deactivate()
  }
})

test('disconnect, timeout and replay keep one dispatch and checkpoint the duplicate-only batch', async () => {
  const calls: string[] = []
  const stalled = createWeixinClient({ botToken: 'fixture' }, {
    fetchImpl: async (_url: string, { signal }: any) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
    }),
  })
  const { worker, host, sends } = await mountReceiver({
    async getUpdates(cursor: string, _timeout: number, signal: AbortSignal) {
      calls.push(cursor)
      if (calls.length === 1) throw new Error('stream closed')
      if (calls.length === 2) return stalled.getUpdates(cursor, 30, signal)
      if (calls.length === 3) return { msgs: [raw], get_updates_buf: 'next' }
      if (calls.length === 4) return { msgs: [raw], get_updates_buf: 'replayed' }
      return new Promise(() => {})
    },
    async sendText() {},
  }, true)
  try {
    await worker.request('wx.bootstrap', {})
    await waitFor(() => calls.length === 5, 3500)
    assert.deepEqual(calls, ['saved', 'saved', 'saved', 'next', 'replayed'])
    assert.equal(sends.length, 1)
    assert.equal(host.data().storage.wxSyncBuf, 'replayed')
  } finally {
    await worker.deactivate()
  }
})

test('expired session stops without checkpointing or restarting on sidebar open', async () => {
  let calls = 0
  const { worker, host } = await mountReceiver({
    async getUpdates() {
      calls++
      return { errcode: -14, get_updates_buf: 'invalid' }
    },
  })
  try {
    await waitFor(() => worker.posts.some((p) => p.event === 'wx.status'))
    const bootstrap: any = await worker.request('wx.bootstrap', {})
    assert.equal(bootstrap.connected, false)
    assert.equal(calls, 1)
    assert.equal(host.data().storage.wxSyncBuf, 'saved')
  } finally {
    await worker.deactivate()
  }
})

test('a replay from before activation does not dispatch again or overwrite history', async () => {
  const history = [{ id: '42' }]
  const { worker, host, sends } = await mountReceiver({
    async getUpdates(cursor: string) {
      if (cursor === 'saved') return { msgs: [raw], get_updates_buf: 'next' }
      return new Promise(() => {})
    },
    async sendText() {},
  }, true, history)
  try {
    await waitFor(() => host.data().storage.wxSyncBuf === 'next')
    assert.equal(host.data().storage.wxSyncBuf, 'next')
    assert.deepEqual(host.data().storage.wxMessages, history)
    assert.equal(sends.length, 0)
  } finally {
    await worker.deactivate()
  }
})

test('a stalled media body is aborted and does not block the next poll', async () => {
  let aborted = false
  const client = createWeixinClient({ botToken: 'fixture' }, {
    mediaTimeoutMs: 30,
    fetchImpl: async (_url: string, init: any) => ({
      ok: true,
      arrayBuffer: () => new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          reject(init.signal.reason)
        })
      }),
    }),
  })
  let calls = 0
  const { worker, host } = await mountReceiver({
    downloadMedia: client.downloadMedia,
    async getUpdates() {
      if (++calls > 1) return new Promise(() => {})
      const file = { type: 4, file_item: { media: { encrypt_query_param: 'stub' } } }
      return { msgs: [{ ...raw, item_list: [file] }], get_updates_buf: 'next' }
    },
  })
  try {
    await worker.request('wx.bootstrap', {})
    await waitFor(() => calls > 1)
    assert.equal(aborted, true)
    assert.equal(calls, 2)
    assert.equal(host.data().storage.wxSyncBuf, 'next')
  } finally {
    await worker.deactivate()
  }
})

test('logout cancels the pending request and discards a late response', async () => {
  let finish: (value: unknown) => void
  let signal: AbortSignal | undefined
  const pending = new Promise((resolve) => { finish = resolve })
  const { worker, host, sends } = await mountReceiver({
    getUpdates(_cursor: string, _timeout: number, s: AbortSignal) {
      signal = s
      return pending
    },
    async sendText() {},
  }, true)
  try {
    await worker.request('wx.bootstrap', {})
    await delay(20)
    await worker.request('wx.logout', {})
    finish!({ msgs: [raw], get_updates_buf: 'late' })
    await delay(20)
    assert.equal(host.data().storage.wxSyncBuf, 'saved')
    assert.equal(sends.length, 0)
    assert.ok(signal?.aborted)
  } finally {
    await worker.deactivate()
  }
})
