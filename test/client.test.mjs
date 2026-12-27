/**
 * Completion notifier — browser-half behavior test.
 *
 * Runs the real client module against a fake page: a fake `Notification`
 * class, a fake `document`, a fake reply route, and the Client services it
 * reads. Covers the service injection, the exact running → stopped edge, the
 * focused-conversation skip, child-agent filtering, the confirmation wording,
 * the reply request and body, non-JSON/error fallback, the per-conversation
 * cooldown, and the click action.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const SOURCE = new URL('../client.js', import.meta.url)
const MANIFEST = new URL('../package.json', import.meta.url)

/** Let the async reply lookup settle before asserting. */
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

/**
 * Load a fresh instance of the client module with fake browser globals.
 * @param options - permission, focus, clock, and the reply route behavior.
 * @returns the module inject list, status controls, requests, and notifications.
 */
async function load(options = {}) {
  const {
    permission = 'granted',
    focused = false,
    now = 1_000,
    reply = '已经改好了，测试全部通过。',
    replyFails = false,
    replyNonJson = false,
  } = options
  /** Notifications the page was asked to show. */
  const shown = []
  /** Reply lookups the page performed. */
  const requests = []
  /** Conversations opened from a notification. */
  const opened = []
  /** Number of window.focus calls. */
  let focusedCalls = 0
  /** Module definition and instance registered by the loader. */
  let definition
  let module

  class FakeNotification {
    static permission = permission
    static requestPermission = async () => permission

    constructor(title, settings) {
      this.title = title
      this.settings = settings
      this.closed = false
      shown.push(this)
    }

    close() {
      this.closed = true
    }
  }

  const statuses = new Map()
  const subscribers = new Set()
  const rows = {}

  const ctx = {
    effect(factory) {
      return factory()
    },
    locale: {
      register() {},
      bind: () => key => key,
    },
    sessions: {
      list: { getSnapshot: () => ({ byId: rows }) },
    },
    uiSession: {
      sessionStatus: {
        getSnapshot: () => statuses,
        subscribe: (listener) => {
          subscribers.add(listener)
          return () => subscribers.delete(listener)
        },
      },
    },
    uiWorkspace: {
      openSession: (id) => {
        opened.push(id)
      },
    },
  }

  const setStatus = (id, running, pendingInteraction) => {
    statuses.set(id, {
      running,
      pendingInteraction,
      completionUnread: false,
      completionFailed: false,
    })
    for (const listener of [...subscribers]) listener()
  }

  globalThis.window = {
    __ModuleLoader__: {
      load: (registered) => {
        definition = registered
        module = registered.factory()
      },
    },
    addEventListener() {},
    removeEventListener() {},
    focus: () => {
      focusedCalls += 1
    },
  }
  globalThis.document = { hasFocus: () => focused }
  globalThis.Notification = FakeNotification
  globalThis.fetch = async (url, init = {}) => {
    requests.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body,
      cache: init.cache,
    })
    if (replyFails) return { ok: false, status: 503, json: async () => ({}) }
    if (replyNonJson) {
      return {
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('not JSON')
        },
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { text: reply } }) }
  }
  const realNow = Date.now
  Date.now = () => now

  await import(`${SOURCE.href}?case=${Math.random()}`)
  module.apply(ctx)
  Date.now = realNow

  return {
    definition,
    inject: module.inject,
    shown,
    requests,
    rows,
    setStatus,
    opened,
    focused: () => focusedCalls,
  }
}

test('declares the associated session-status service alongside its parent', async () => {
  const { inject } = await load()

  assert.deepEqual(inject, ['sessions', 'uiSession', 'uiSession:sessionStatus', 'uiWorkspace', 'locale'])
})

test('requires DSH 0.4 and lists the Client UI session-status package', async () => {
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'))

  assert.equal(manifest.engines.dsh, '^0.4.0-rc.1')
  assert.deepEqual(manifest.dsh.client.inject, [
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-session',
    '@deepseek-ai/dsh-client-ui-session-status',
    '@deepseek-ai/dsh-client-ui-workspace',
  ])
})

test('notifies once with the app title and the reply body, and opens on click', async () => {
  const { definition, shown, setStatus, rows, opened, focused, requests } = await load()
  assert.equal(definition.id, 'dsh-completion-notifier')
  rows.a = { displayTitle: '重构持久化层', retainedBy: { mainView: 1 } }

  setStatus('a', true)
  setStatus('a', false)
  await flush()

  assert.equal(shown.length, 1)
  assert.equal(shown[0].title, 'DeepSeek Harness')
  assert.equal(shown[0].settings.body, '已经改好了，测试全部通过。')
  assert.equal(shown[0].settings.tag, 'dsh-completion-a')

  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'api/completion-notifier')
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].headers['content-type'], 'application/json')
  assert.equal(requests[0].headers.accept, 'application/json')
  assert.deepEqual(JSON.parse(requests[0].body), { sessionId: 'a' })

  shown[0].onclick()
  assert.equal(focused(), 1)
  assert.deepEqual(opened, ['a'])
  assert.equal(shown[0].closed, true)
})

test('stays quiet while the conversation is the focused main view', async () => {
  const { shown, setStatus, rows, requests } = await load({ focused: true })
  rows.a = { displayTitle: 'A', retainedBy: { mainView: 1 } }

  setStatus('a', true)
  setStatus('a', false)
  await flush()

  assert.equal(shown.length, 0)
  assert.equal(requests.length, 0)
})

test('notifies for a background conversation even with the window focused', async () => {
  const { shown, setStatus, rows } = await load({ focused: true })
  rows.b = { displayTitle: 'B', retainedBy: { mainView: 0 } }

  setStatus('b', true)
  setStatus('b', false)
  await flush()

  assert.equal(shown.length, 1)
})

test('skips child agent sessions and rows the page does not know', async () => {
  const { shown, setStatus, rows, requests } = await load()
  rows.child = { displayTitle: 'child', origin: 'subagent', retainedBy: {} }

  setStatus('child', true)
  setStatus('child', false)
  setStatus('missing', true)
  setStatus('missing', false)
  await flush()

  assert.equal(shown.length, 0)
  assert.equal(requests.length, 0)
})

test('reports a pending confirmation without reading the reply', async () => {
  const { shown, setStatus, rows, requests } = await load()
  rows.a = { displayTitle: 'A', retainedBy: {} }

  setStatus('a', true)
  setStatus('a', false, { key: 'approval-1', kind: 'approval' })
  await flush()

  assert.equal(shown.length, 1)
  assert.equal(shown[0].settings.body, 'body.attention')
  assert.equal(requests.length, 0)
})

test('falls back to the completion text when the reply route fails', async () => {
  const { shown, setStatus, rows, requests } = await load({ replyFails: true })
  rows.a = { displayTitle: 'A', retainedBy: {} }

  setStatus('a', true)
  setStatus('a', false)
  await flush()

  assert.equal(shown.length, 1)
  assert.equal(shown[0].settings.body, 'body.completed')
  assert.equal(requests.length, 1)
})

test('falls back to the completion text when the reply is not JSON', async () => {
  const { shown, setStatus, rows, requests } = await load({ replyNonJson: true })
  rows.a = { displayTitle: 'A', retainedBy: {} }

  setStatus('a', true)
  setStatus('a', false)
  await flush()

  assert.equal(shown.length, 1)
  assert.equal(shown[0].settings.body, 'body.completed')
  assert.equal(requests.length, 1)
})

test('folds a long reply into one bounded banner line', async () => {
  const long = `第一行内容\n\n${'很长的回复'.repeat(60)}`
  const { shown, setStatus, rows } = await load({ reply: long })
  rows.a = { displayTitle: 'A', retainedBy: {} }

  setStatus('a', true)
  setStatus('a', false)
  await flush()

  assert.equal(shown.length, 1)
  const body = shown[0].settings.body
  assert.equal(body.length, 160)
  assert.ok(body.endsWith('…'))
  assert.ok(!body.includes('\n'))
})

test('shows plain text without Markdown markers', async () => {
  const reply = '**完成**：`npm test` 通过，详见 [PR](https://example.com/pr)。\n\n```js\nconst a = 1\n```'
  const { shown, setStatus, rows } = await load({ reply })
  rows.a = { displayTitle: 'A', retainedBy: {} }

  setStatus('a', true)
  setStatus('a', false)
  await flush()

  assert.equal(shown.length, 1)
  assert.equal(shown[0].settings.body, '完成：npm test 通过，详见 PR。 const a = 1')
  assert.ok(!shown[0].settings.body.includes('`'))
  assert.ok(!shown[0].settings.body.includes('http'))
})

test('does not notify twice inside the cooldown window', async () => {
  const { shown, setStatus, rows, requests } = await load({ now: 5_000 })
  rows.a = { displayTitle: 'A', retainedBy: {} }

  setStatus('a', true)
  setStatus('a', false)
  setStatus('a', true)
  setStatus('a', false)
  await flush()

  assert.equal(shown.length, 1)
  assert.equal(requests.length, 1)
})

test('never asks the page to notify without permission', async () => {
  const { shown, setStatus, rows } = await load({ permission: 'denied' })
  rows.a = { displayTitle: 'A', retainedBy: {} }

  setStatus('a', true)
  setStatus('a', false)
  await flush()

  assert.equal(shown.length, 0)
})
