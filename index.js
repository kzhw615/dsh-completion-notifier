/**
 * Completion notifier — Host half.
 *
 * The notification itself is raised by the browser half. This half supplies the
 * one piece of content the page cannot know on its own: the assistant text of
 * the turn that just finished. A background conversation is not open in the
 * page, so the client has no message history for it; here the Host watches
 * every committed `assistant/message` and keeps the latest non-empty text per
 * Session, then answers the page's private query route.
 *
 * The reply is served on one exact route of Connection's shared `/api` channel.
 * Connection authenticates that channel and admits only the owner Peer, so the
 * plugin handles no credentials itself and the route exposes nothing beyond
 * the text the user is already allowed to read in that Session.
 */

/** Cordis plugin name. */
export const name = 'completion-notifier'

/** The package's browser route: one exact POST route on the shared `/api` channel. */
const API_ROUTE = '/api/completion-notifier'

/** Longest reply text cached and returned; the banner only shows a line or two. */
const MAX_TEXT_CHARS = 4000

/**
 * Extract the visible text of one committed assistant message.
 * @param message - the `assistant/message` payload's message.
 * @returns joined text blocks, or an empty string when the step was tool-only.
 */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n')
}

/** Whether a decoded value is a non-array object. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One JSON response that no cache may reuse. */
function jsonResponse(value, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

/** One malformed browser request, in the shared envelope shape. */
function badRequest(message) {
  return jsonResponse({ ok: false, error: { code: 'bad-request', message } }, 400)
}

/**
 * Cache the assistant's latest reply and serve it to the page.
 * @param ctx - registrant context.
 */
export function apply(ctx) {
  /** Latest non-empty assistant text per Session id. */
  const replies = new Map()

  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (event?.type !== 'assistant/message') return
    // Committed events carry their payload under `data`.
    const text = textOf(event.data?.message)
    if (text === '') return
    replies.set(session.id, text.slice(0, MAX_TEXT_CHARS))
  }), 'completion-notifier: assistant reply cache')

  ctx.effect(() => ctx.on('session/disposed', (session) => {
    replies.delete(session.id)
  }), 'completion-notifier: reply cache cleanup')

  ctx.inject(['connection'], (connCtx) => {
    const connection = connCtx.get('connection')
    if (connection === undefined) {
      ctx.logger?.warn?.('completion-notifier: the web transport is unavailable, so notifications cannot read the reply text')
      return
    }

    /**
     * Answer one already-admitted browser request whose JSON body names the Session.
     * @param request - Fetch request admitted by Connection as the owner Peer.
     * @returns the reply envelope, a 400 envelope for malformed input, or empty text.
     */
    async function respond(request) {
      let payload
      try {
        payload = await request.json()
      } catch {
        return badRequest('body must be JSON')
      }
      const sessionId = isRecord(payload) ? payload.sessionId : undefined
      if (typeof sessionId !== 'string' || sessionId === '') {
        return badRequest('sessionId is required')
      }
      return jsonResponse({ ok: true, value: { text: replies.get(sessionId) ?? '' } })
    }

    try {
      connCtx.effect(
        () => connection.fetch.register({
          path: API_ROUTE,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: respond,
        }),
        `completion-notifier: ${API_ROUTE} route`,
      )
    } catch (error) {
      ctx.logger?.error?.('completion-notifier: could not register the reply route', error)
    }
  })
}
