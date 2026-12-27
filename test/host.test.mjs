/**
 * Completion notifier — Host-half test.
 *
 * Loads the real Host module with a fake Cordis context and a fake Connection
 * service: it asserts the exact POST route registered on Connection's shared
 * `/api` channel, dispatches committed `assistant/message` events (the same
 * `{ type, seq, time, data }` envelope the Session log uses) into the reply
 * cache, and calls the route's Fetch handler with standard Request/Response
 * objects.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const SESSION = 'session-1'

/**
 * Build a fake Host context and the captured Connection route.
 * @param options - simulate a missing Connection or a failed registration.
 * @returns the captured handlers, route state, logs, and effect disposers.
 */
function mount(options = {}) {
  const { connectionMissing = false, registerError = undefined } = options

  const handlers = {}
  const disposers = []
  const logs = { warn: [], error: [] }
  const state = {
    injectDependencies: undefined,
    route: undefined,
    registerCalls: 0,
    routeDisposed: 0,
  }

  const connection = {
    fetch: {
      register(route) {
        state.registerCalls += 1
        if (registerError !== undefined) throw registerError
        state.route = route
        return async () => {
          state.routeDisposed += 1
        }
      },
    },
  }

  const ctx = {
    effect(factory) {
      const dispose = factory()
      disposers.push(dispose)
      return dispose
    },
    on(name, handler) {
      handlers[name] = handler
      return () => {
        if (handlers[name] === handler) delete handlers[name]
      }
    },
    inject(dependencies, callback) {
      state.injectDependencies = dependencies
      callback({
        get: name => (name === 'connection' && !connectionMissing ? connection : undefined),
        effect(factory) {
          const dispose = factory()
          disposers.push(dispose)
          return dispose
        },
      })
    },
    logger: {
      warn(...args) {
        logs.warn.push(args)
      },
      error(...args) {
        logs.error.push(args)
      },
    },
  }

  apply(ctx)
  return {
    handlers,
    state,
    logs,
    async dispose() {
      for (const dispose of disposers) {
        if (typeof dispose === 'function') await dispose()
      }
    },
  }
}

/** One committed assistant event, in the envelope the Session log emits. */
function assistantEvent(blocks, seq) {
  return {
    type: 'assistant/message',
    seq,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: blocks },
      stream: [],
    },
  }
}

/** Drive the registered exact route the way Connection's shared handler does. */
async function callRoute(state, body = JSON.stringify({ sessionId: SESSION })) {
  assert.ok(state.route, 'the reply route is registered')
  const request = new Request(`http://127.0.0.1${state.route.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })
  const response = await state.route.fetch(request)
  return { response, payload: await response.json() }
}

/** Read the cached reply text for a Session. */
async function readReply(state, sessionId = SESSION) {
  const { response, payload } = await callRoute(state, JSON.stringify({ sessionId }))
  assert.equal(response.status, 200)
  return payload.value.text
}

test('registers one exact buffered POST route on Connection and disposes it', async () => {
  const { state, dispose } = mount()

  assert.deepEqual(state.injectDependencies, ['connection'])
  assert.equal(state.registerCalls, 1)
  assert.ok(state.route)
  assert.equal(state.route.path, '/api/completion-notifier')
  assert.deepEqual(state.route.methods, ['POST'])
  assert.equal(state.route.requestBody, 'buffered')
  assert.equal(typeof state.route.fetch, 'function')
  assert.deepEqual(Object.keys(state.route).sort(), ['fetch', 'methods', 'path', 'requestBody'])

  assert.equal(state.routeDisposed, 0)
  await dispose()
  assert.equal(state.routeDisposed, 1)
  assert.equal(state.registerCalls, 1)
})

test('caches the latest assistant text and returns it without caching the response', async () => {
  const { handlers, state } = mount()

  handlers['session/event']({ id: SESSION }, assistantEvent([
    { type: 'text', text: '重构完成。' },
    { type: 'tool-call', name: 'bash' },
    { type: 'text', text: '测试全绿。' },
  ], 1))

  const { response, payload } = await callRoute(state)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(payload, { ok: true, value: { text: '重构完成。\n测试全绿。' } })
})

test('keeps the previous text when a step carries only tool calls or reasoning', async () => {
  const { handlers, state } = mount()

  handlers['session/event']({ id: SESSION }, assistantEvent([{ type: 'text', text: '先回答你。' }], 1))
  handlers['session/event']({ id: SESSION }, assistantEvent([{ type: 'tool-call', name: 'bash' }], 2))
  handlers['session/event']({ id: SESSION }, assistantEvent([{ type: 'reasoning', text: '内部思考。' }], 3))

  assert.equal(await readReply(state), '先回答你。')
})

test('returns an empty string when the Session has no cached reply', async () => {
  const { state } = mount()

  const { response, payload } = await callRoute(state, JSON.stringify({ sessionId: 'missing-session' }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(payload, { ok: true, value: { text: '' } })
})

test('rejects invalid JSON with a 400 JSON envelope', async () => {
  const { state } = mount()

  for (const body of ['', '{', '{bad}', 'undefined']) {
    const { response, payload } = await callRoute(state, body)
    assert.equal(response.status, 400)
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(payload.ok, false)
    assert.equal(payload.error?.code, 'bad-request')
    assert.equal(typeof payload.error?.message, 'string')
    assert.notEqual(payload.error?.message, '')
    assert.equal('value' in payload, false)
  }
})

test('rejects a missing or non-string sessionId with a 400 JSON envelope', async () => {
  const { state } = mount()

  for (const body of ['{}', 'null', '[]', '42', '{"sessionId":""}', '{"sessionId":42}', '{"sessionId":null}']) {
    const { response, payload } = await callRoute(state, body)
    assert.equal(response.status, 400)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(payload.ok, false)
    assert.equal(payload.error?.code, 'bad-request')
    assert.equal(typeof payload.error?.message, 'string')
    assert.equal('value' in payload, false)
  }
})

test('forgets one Session when it is disposed and keeps the others', async () => {
  const { handlers, state } = mount()

  handlers['session/event']({ id: SESSION }, assistantEvent([{ type: 'text', text: '临时内容。' }], 1))
  handlers['session/event']({ id: 'session-2' }, assistantEvent([{ type: 'text', text: '保留内容。' }], 1))
  handlers['session/disposed']({ id: SESSION })

  assert.equal(await readReply(state), '')
  assert.equal(await readReply(state, 'session-2'), '保留内容。')
})

test('warns without registering when Connection is unavailable', () => {
  const { state, logs } = mount({ connectionMissing: true })

  assert.equal(state.registerCalls, 0)
  assert.equal(state.route, undefined)
  assert.equal(logs.error.length, 0)
  assert.equal(logs.warn.length, 1)
  assert.match(String(logs.warn[0][0]), /web transport is unavailable/)
})

test('logs a registration failure without throwing', () => {
  const { state, logs } = mount({ registerError: new Error('route already registered') })

  assert.equal(state.registerCalls, 1)
  assert.equal(state.route, undefined)
  assert.equal(logs.error.length, 1)
  assert.match(String(logs.error[0][0]), /could not register the reply route/)
})
