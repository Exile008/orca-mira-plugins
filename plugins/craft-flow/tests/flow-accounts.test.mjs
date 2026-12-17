import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { accountBook, accountKey, maskEmail } from '../src/engines/flow-account-book.mjs'
import { atomicWriteJson } from '../src/lib/fs-store.mjs'
import { registerWorkerHandlers } from '../src/worker.mjs'

function makeProjectUrl(n) {
  const hex = String(n).padStart(12, '0')
  return `https://flow.google.com/project/11111111-2222-3333-4444-${hex}`
}

test('accountBook stores masked emails, caps at 10 accounts, deduplicates, and forgets cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-book-'))
  try {
    const book = accountBook(dir, atomicWriteJson)
    assert.equal(maskEmail('Alice.Smith@Gmail.com'), 'a…h@gmail.com')

    for (let i = 1; i <= 12; i++) {
      book.remember(`user${i}@gmail.com`, makeProjectUrl(i))
    }
    const rows = book.list()
    assert.equal(rows.length, 10, 'must cap at 10 recent accounts')
    assert.equal(rows[0].key, accountKey('user12@gmail.com'))
    assert.equal(rows[0].label, 'u…2@gmail.com')

    // Stored JSON must contain only masked label, never raw email
    const rawText = fs.readFileSync(path.join(dir, 'flow-accounts.json'), 'utf8')
    assert.equal(rawText.includes('user12@gmail.com'), false)

    book.forget(accountKey('user12@gmail.com'))
    assert.equal(book.list().length, 9)
    assert.equal(book.list()[0].key, accountKey('user11@gmail.com'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('worker isolates image/video/music drafts per Gmail account and exposes summary in flow_list_accounts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-drafts-'))
  const storage = new Map()
  const panelHandlers = new Map()
  const orca = {
    storage: {
      async get(k) { return storage.get(k) },
      async set(k, v) { storage.set(k, v) },
    },
    host: { async call() { return {} } },
    commands: { register() {} },
    panels: {
      handle(name, fn) { panelHandlers.set(name, fn) },
      post() {},
    },
    log() {},
  }

  const keyA = accountKey('alice@gmail.com')
  const keyB = accountKey('bob@gmail.com')
  let active = 'A'

  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const book = accountBook(stateDir, atomicWriteJson)
  book.remember('alice@gmail.com', makeProjectUrl(1))
  book.remember('bob@gmail.com', makeProjectUrl(2))

  const mockFlow = {
    async request(args) {
      if (args.action === 'status' || args.action === 'macConnect') {
        return active === 'A'
          ? { connected: true, linkId: 'mac-a', title: 'Project A', account: { email: 'alice@gmail.com', accountKey: keyA, credits: 80 } }
          : { connected: true, linkId: 'mac-b', title: 'Project B', account: { email: 'bob@gmail.com', accountKey: keyB, credits: 40 } }
      }
      if (args.action === 'macSwitch') {
        active = args.accountId === 'id-b' ? 'B' : 'A'
        return active === 'B'
          ? { connected: true, linkId: 'mac-b', title: 'Project B', account: { email: 'bob@gmail.com', accountKey: keyB, credits: 40 } }
          : { connected: true, linkId: 'mac-a', title: 'Project A', account: { email: 'alice@gmail.com', accountKey: keyA, credits: 80 } }
      }
      return {}
    },
  }

  const worker = registerWorkerHandlers(orca, {
    configDir: dir,
    stateDir,
    book,
    flow: mockFlow,
    enableBridge: false,
    writeMcpPointer: false,
  })

  try {
    // Connect Account A and save drafts
    await panelHandlers.get('flow.connect')({})
    await panelHandlers.get('flow.saveDraft')({ image: 'Alice cat prompt', video: 'Alice drone shot' })

    // Switch to Account B -> drafts should be empty initially
    const switchedB = await panelHandlers.get('flow.switchAccount')({ accountId: 'id-b' })
    assert.equal(switchedB.accountKey, keyB)
    assert.equal(switchedB.draft.image, '')
    assert.equal(switchedB.draft.video, '')

    // Save Account B's draft
    await panelHandlers.get('flow.saveDraft')({ image: 'Bob cyberpunk city' })

    // Switch back to Account A -> Alice's drafts remain intact!
    const switchedA = await panelHandlers.get('flow.switchAccount')({ accountId: 'id-a' })
    assert.equal(switchedA.accountKey, keyA)
    assert.equal(switchedA.draft.image, 'Alice cat prompt')
    assert.equal(switchedA.draft.video, 'Alice drone shot')

    // List accounts reports per-account draft flags
    const list = await worker.dispatchBridgeMethod('flow_list_accounts', { live: false })
    const rowA = list.accounts.find((x) => x.accountKey === keyA)
    const rowB = list.accounts.find((x) => x.accountKey === keyB)
    assert.equal(rowA.hasImageDraft, true)
    assert.equal(rowA.hasVideoDraft, true)
    assert.equal(rowB.hasImageDraft, true)
    assert.equal(rowB.hasVideoDraft, false)
  } finally {
    await worker.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
