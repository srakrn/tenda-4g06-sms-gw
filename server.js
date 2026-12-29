import { createServer } from 'node:http'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Archive } from './archive.js'
import { GatewayError, Router } from './router.js'

const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
])
function check(condition, message = 'Invalid request.') {
  if (!condition) throw new GatewayError(400, message)
}
function digest(value) {
  return createHash('sha256').update(value).digest()
}
async function jsonBody(req) {
  check(req.headers['content-type']?.split(';')[0] === 'application/json', 'Expected application/json.')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    check(size <= 16384, 'Request too large.')
    chunks.push(chunk)
  }
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks))
  } catch {}
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object.')
  return value
}

export function gateway({ router, archive, token, browserKey, pollSeconds = 20, webhookUrl, webhookToken }) {
  let destination
  if (webhookUrl) {
    let url
    try {
      url = new URL(webhookUrl)
    } catch {}
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
      throw new Error('Set SMS_WEBHOOK_URL to an HTTP(S) URL without credentials or a fragment.')
    destination = digest(url.href).toString('hex')
    webhookUrl = url.href
  }
  const webhookAbort = new AbortController()
  let delivering = false
  async function deliverWebhook() {
    if (delivering) return
    delivering = true
    try {
      const event = archive.nextWebhook(destination, Date.now())
      if (!event) return
      const { attempts, ...message } = event
      const eventId = 'sms.received:' + message.id
      let accepted = false
      try {
        const response = await fetch(webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': eventId,
            ...(webhookToken ? { Authorization: 'Bearer ' + webhookToken } : {}),
          },
          body: JSON.stringify({ event: 'sms.received', id: eventId, message }),
          redirect: 'error',
          signal: AbortSignal.any([webhookAbort.signal, AbortSignal.timeout(5000)]),
        })
        accepted = response.ok
        response.body?.cancel().catch(() => {})
      } catch {}
      if (webhookAbort.signal.aborted) return
      if (accepted) archive.completeWebhook(message.id)
      else archive.retryWebhook(message.id, Date.now() + Math.min(3600, 5 * 2 ** attempts) * 1000)
    } catch (error) {
      console.error('Webhook queue failed:', error.code || error.name)
    } finally {
      delivering = false
    }
  }
  let queue = Promise.resolve()
  let syncing = false
  let pollQueued = false
  let status = { online: false, lastSync: null, error: 'Connecting to router…' }
  let pauseUntil = 0
  const maxPauseSeconds = 2_147_483
  let pollingPause = archive.getPollingPause()
  let resumeTimer
  function polling() {
    const paused = pollingPause === 0 || pollingPause > Date.now()
    return { paused, resumeAt: paused && pollingPause ? new Date(pollingPause).toISOString() : null }
  }
  function scheduleResume() {
    clearTimeout(resumeTimer)
    const remaining = pollingPause - Date.now()
    if (remaining > 0) {
      resumeTimer = setTimeout(() => {
        scheduleResume()
        poll()
      }, Math.min(remaining, 2_147_483_647))
    }
  }
  function serial(operation) {
    const result = queue.then(operation)
    queue = result.catch(() => {})
    return result
  }
  async function sync(history = false) {
    if (Date.now() < pauseUntil) throw new GatewayError(409, 'Router is restarting.')
    syncing = true
    try {
      const device = await archive.sync(router, history, destination)
      status = { ...device, online: true, lastSync: new Date().toISOString(), error: null }
      return status
    } catch (error) {
      status = {
        ...status,
        online: false,
        error: error instanceof GatewayError ? error.message : 'Sync failed.',
      }
      throw error
    } finally {
      syncing = false
    }
  }
  function poll() {
    if (!server.listening || pollQueued || syncing || polling().paused || Date.now() < pauseUntil)
      return
    pollQueued = true
    serial(() => {
      if (server.listening && !polling().paused && Date.now() >= pauseUntil) return sync()
    })
      .catch((error) => {
        if (!(error instanceof GatewayError)) console.error('Sync failed:', error.code || error.name)
      })
      .finally(() => {
        pollQueued = false
      })
  }
  function ensureRunning() {
    if (Date.now() < pauseUntil) throw new GatewayError(409, 'Router is restarting.')
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
    )
    function reply(value, code = 200) {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(value))
    }
    try {
      const { pathname, searchParams: query } = new URL(req.url, 'http://localhost')
      if (req.method === 'GET' && files.has(pathname)) {
        const [name, type] = files.get(pathname)
        const file = readFileSync(new URL('./public/' + name, import.meta.url))
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' })
        return res.end(file)
      }
      const auth = digest(req.headers.authorization || '')
      if (
        !timingSafeEqual(auth, digest('Bearer ' + token)) &&
        !(browserKey && timingSafeEqual(auth, digest('Bearer ' + browserKey)))
      ) {
        throw new GatewayError(401, 'Enter a valid gateway token.')
      }
      const route = req.method + ' ' + pathname
      if (route === 'GET /api/status') return reply({ ...status, syncing, pollSeconds, polling: polling() })
      if (route === 'GET /api/polling') return reply(polling())
      if (route === 'GET /api/schedule') {
        if (!status.online) throw new GatewayError(503, status.error)
        return reply(status.schedule)
      }
      if (route === 'GET /api/messages') {
        const after = Number(query.get('after') ?? 0)
        const limit = Number(query.get('limit') ?? 100)
        const direction = query.get('direction') ?? ''
        check(
          Number.isSafeInteger(after) &&
            after >= 0 &&
            Number.isInteger(limit) &&
            limit > 0 &&
            limit <= 500 &&
            ['', 'in', 'out'].includes(direction),
          'Invalid cursor, direction or limit.',
        )
        return reply(archive.messages(after, direction, limit))
      }
      if (route === 'GET /api/inbox') return reply(archive.inbox(query.get('q') || ''))
      if (route === 'GET /api/thread') return reply(archive.thread(query.get('phone') || ''))
      const body = ['POST', 'PUT'].includes(req.method) ? await jsonBody(req) : {}
      if (route === 'PUT /api/polling') {
        const { paused, seconds } = body
        check(typeof paused === 'boolean', 'Supply paused as true or false.')
        check(
          seconds === undefined ||
            (paused && Number.isInteger(seconds) && seconds >= 1 && seconds <= maxPauseSeconds),
          'Supply seconds between 1 and ' + maxPauseSeconds + ' when pausing.',
        )
        const wasPaused = polling().paused
        const until = paused ? (seconds === undefined ? 0 : Date.now() + seconds * 1000) : null
        archive.setPollingPause(until)
        pollingPause = until
        scheduleResume()
        if (!paused && wasPaused) poll()
        return reply(polling())
      }
      if (route === 'POST /api/read') {
        check(typeof body.phone === 'string' && Number.isSafeInteger(body.through))
        archive.markRead(body.phone, body.through)
        return reply({ ok: true })
      }
      if (route === 'POST /api/sync') return reply(await serial(() => sync(body.history === true)))
      if (route === 'POST /api/ussd') {
        const { code } = body
        check(
          typeof code === 'string' &&
            code.length <= 182 &&
            (/^[0-9]+$/.test(code) || /^[*#]{1,2}(?:[0-9A-Za-z]+\*)*[0-9A-Za-z]+#$/.test(code)),
          'Enter a USSD command of up to 182 characters.',
        )
        return reply(await serial(() => {
          ensureRunning()
          return router.ussd(code)
        }))
      }
      if (route === 'POST /api/messages') {
        const { phone, content } = body
        check(
          typeof phone === 'string' && /^\d{1,12}$/.test(phone),
          'Use 1–12 digits, as required by the 4G06.',
        )
        check(typeof content === 'string', 'Expected a message string.')
        const limit = /[^\x00-\x7f]/.test(content) ? 700 : 1600
        check(
          content.trim() && content.length <= limit && !content.includes('\0'),
          'Enter a message of up to ' + limit + ' characters.',
        )
        const key = req.headers['idempotency-key'] ?? randomUUID()
        check(/^[a-zA-Z0-9_.:-]{1,128}$/.test(key), 'Invalid Idempotency-Key.')
        const fingerprint = digest(JSON.stringify([phone, content])).toString('hex')
        const result = await serial(() =>
          archive.submit(key, fingerprint, () => {
            ensureRunning()
            return router.send(phone, content)
          }),
        )
        reply(result, 202)
        if (!result.replay) setTimeout(poll, 1000).unref()
        return
      }
      if (route === 'PUT /api/schedule') {
        check(
          typeof body.enabled === 'boolean' &&
            typeof body.delay === 'boolean' &&
            typeof body.time === 'string' &&
            /^(?:[01]\d|2[0-3]):[0-5][05]$/.test(body.time),
          'Supply enabled, delay and HH:MM in five-minute increments.',
        )
        return reply(
          await serial(async () => {
            ensureRunning()
            const device = await router.schedule(body)
            status = { ...status, ...device }
            return device.schedule
          }),
        )
      }
      if (route === 'POST /api/restart') {
        check(body.confirm === true, 'Explicit confirmation required.')
        return reply(
          await serial(async () => {
            ensureRunning()
            await router.reboot()
            pauseUntil = Date.now() + 45000
            status = { ...status, online: false, error: 'Restarting the router…' }
            return { accepted: true }
          }),
          202,
        )
      }
      throw new GatewayError(404, 'Endpoint not found.')
    } catch (error) {
      if (error instanceof GatewayError) return reply({ error: error.message }, error.status)
      console.error('Request failed:', error.code || error.name)
      reply({ error: 'Gateway error.' }, 500)
    }
  })
  server.once('listening', () => {
    scheduleResume()
    poll()
    const timer = setInterval(poll, pollSeconds * 1000)
    const webhookTimer = destination && setInterval(deliverWebhook, 1000)
    if (destination) void deliverWebhook()
    server.once('close', () => {
      clearTimeout(resumeTimer)
      clearInterval(timer)
      clearInterval(webhookTimer)
      webhookAbort.abort()
    })
  })
  return server
}

if (import.meta.main) {
  process.umask(0o077)
  if (existsSync('.env')) process.loadEnvFile()
  const { TENDA_PASSWORD, API_TOKEN, TENDA_URL = 'http://192.168.0.1' } = process.env
  const port = Number(process.env.PORT ?? 8787)
  const pollSeconds = Number(process.env.POLL_SECONDS ?? 20)
  if (!TENDA_PASSWORD || !API_TOKEN || API_TOKEN.length < 32)
    throw new Error('Set TENDA_PASSWORD and a 32+ character API_TOKEN in the environment.')
  if (!Number.isInteger(pollSeconds) || pollSeconds < 5 || pollSeconds > 3600)
    throw new Error('Set POLL_SECONDS between 5 and 3600.')
  mkdirSync('data', { recursive: true })
  const containerMode = process.argv.includes('--container')
  const browserKey = containerMode ? undefined : randomBytes(32).toString('hex')
  const server = gateway({
    router: new Router(TENDA_URL, TENDA_PASSWORD),
    archive: new Archive('data/messages.sqlite'),
    token: API_TOKEN,
    browserKey,
    pollSeconds,
    webhookUrl: process.env.SMS_WEBHOOK_URL,
    webhookToken: process.env.SMS_WEBHOOK_TOKEN,
  })
  server.listen(port, containerMode ? '0.0.0.0' : '127.0.0.1', () => {
    if (containerMode) {
      console.log('SMS Gateway listening on port ' + server.address().port)
      return
    }
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    writeFileSync(
      'data/Open.html',
      '<!doctype html><meta charset="utf-8"><title>SMS Gateway</title>' +
        '<meta http-equiv="refresh" content="0;url=' +
        url +
        '#key=' +
        browserKey +
        '">',
    )
    console.log('SMS Gateway listening at ' + url + ' — open data/Open.html to sign in locally.')
  })
}
