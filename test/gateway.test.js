import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { Router } from '../router.js'
import { Archive } from '../archive.js'
import { gateway } from '../server.js'

const sms = (id, content = 'Test ' + id) => ({
  id,
  content,
  time: 1798000000 + id,
  isRead: 'false',
  isSend: 'false',
  status: 'success',
})

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return 'http://127.0.0.1:' + server.address().port
}

// Reproduce the device's string flags, per-conversation list, numeric detail
// fields, expired session response and one shared multipart sending state.
async function device(t) {
  const state = {
    logins: 0,
    writes: [],
    expire: true,
    failLogin: false,
    ignoreSchedule: false,
    smsStatus: { status: 'normal' },
    simStatus: { simStatus: '0' },
    systemCfg: { systemTime: '2026-12-29 15:40:04', runTime: 23, softVersion: 'test' },
    simWan: { rssi: '3', internetStatus: 'connected' },
    autoMaintenance: {
      autoMaintenanceEn: 'false',
      delayRebootEn: 'true',
      rebootTime: '02:00',
      timeUp: 'true',
    },
    threads: new Map(Array.from({ length: 11 }, (_, i) => [String(8000 + i), [sms(i + 1)]])),
  }
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const part of req) data += part
    const { pathname, searchParams: params } = new URL(req.url, 'http://localhost')
    const json = (obj) => res.end(JSON.stringify(obj))
    if (pathname === '/login/Auth') {
      state.logins++
      const hash = createHash('md5').update('example').digest('hex')
      assert.deepEqual(JSON.parse(data), { username: 'admin', password: hash })
      if (state.failLogin) return json({ errCode: 4 })
      res.setHeader('Set-Cookie', 'password=session; path=/')
      return json({ errCode: 0 })
    }
    assert.equal(req.headers.cookie, 'password=session')
    if (state.expire) {
      state.expire = false
      return json({ errCode: 1000 })
    }
    if (pathname === '/goform/setModules') {
      const payload = JSON.parse(data)
      state.writes.push(payload)
      if (state.disconnect) return req.socket.destroy()
      if (payload.ussd && !state.missingUssdResult)
        return json({ errCode: '0', ussd: { ussdResult: 'Reply 1 for details\nยอดคงเหลือ' } })
      if (payload.autoMaintenance && !state.ignoreSchedule)
        Object.assign(state.autoMaintenance, payload.autoMaintenance)
      return json({ errCode: payload.reboot ? 100 : 0 })
    }
    assert.equal(pathname, '/goform/getModules')
    const result = {}
    for (const name of params.get('modules').split(',')) {
      if (name === 'smsList') {
        const page = Number(params.get('currentPage'))
        const size = Number(params.get('pageSizes'))
        const phoneList = [...state.threads]
          .slice((page - 1) * size, page * size)
          .map(([phone, items]) => {
            const item = items.at(-1)
            return {
              phone,
              note: [{ ...item, id: String(item.id), time: String(item.time), status: undefined }],
            }
          })
        result.smsList = { phoneList, total: state.threads.size }
      } else if (name === 'smsPhoneList') {
        result.smsPhoneList = state.threads.get(params.get('phone'))
      } else result[name] = state[name]
    }
    json(result)
  })
  const url = await listen(t, server)
  return { state, url, router: new Router(url, 'example') }
}
async function app(t) {
  const { state, router } = await device(t)
  const archive = new Archive(':memory:')
  t.after(() => archive.db.close())
  const base = await listen(t, gateway({ router, archive, token: 'test-token', pollSeconds: 300 }))
  async function request(path, body, method = 'POST', extra = {}) {
    const response = await fetch(base + '/api/' + path, {
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token', ...extra },
      method: body ? method : 'GET',
      body: JSON.stringify(body),
    })
    return { status: response.status, data: await response.json() }
  }
  assert.equal((await request('sync', {})).status, 200)
  return { state, archive, request }
}

test('login lock protection and session renewal', async (t) => {
  const { state, router } = await device(t)
  assert.equal((await router.status()).simReady, true)
  assert.equal(state.logins, 2)
  state.expire = state.failLogin = true
  await assert.rejects(router.status(), /login failed/)
  await assert.rejects(router.status(), /login failed/)
  assert.equal(state.logins, 3)
})

test('authenticated, paginated receive, bursts, history, local read markers and cursors', async (t) => {
  const { state, request } = await app(t)
  assert.equal((await request('messages', undefined, 'GET', { Authorization: '' })).status, 401)
  const first = (await request('messages?direction=in')).data
  assert.equal(first.messages.length, 11)
  assert.equal(first.cursor, 11)
  const thread = state.threads.get('8000')
  thread.unshift(sms(0, 'older'))
  thread.push(sms(12, 'สวัสดี'), sms(13, '<script>'))
  await request('sync', {})
  await request('sync', {})
  const next = (await request('messages?after=11&limit=1')).data
  assert.equal(next.messages[0].content, 'สวัสดี')
  assert.equal(next.cursor, 12)
  assert.deepEqual(
    (await request('messages?after=12')).data.messages.map((m) => m.routerId),
    ['13'],
  )
  await request('read', { phone: '8000', through: 12 })
  assert.equal((await request('inbox?q=8000')).data[0].unreadCount, 1)
  await request('sync', { history: true })
  assert.equal((await request('inbox?q=older')).data[0].unreadCount, 1)
  assert.equal((await request('thread?phone=8000')).data[0].content, 'older')
  assert.equal((await request('messages?after=-1')).status, 400)
  assert.equal((await request('messages?direction=out')).data.messages.length, 0)
  assert.equal(state.writes.length, 0)
})

test('validates SIM, storage and firmware limits before submitting one SMS per key', async (t) => {
  const { state, request } = await app(t)
  const msg = { phone: '0812345678', content: 'สวัสดี' }
  for (const invalid of [
    { phone: '+1234' },
    { phone: '1234567890123' },
    { content: '' },
    { content: 'ก'.repeat(701) },
    { content: 'a'.repeat(1601) },
  ]) {
    assert.equal((await request('messages', { ...msg, ...invalid })).status, 400)
  }
  state.simStatus.simStatus = '1'
  assert.equal((await request('messages', msg)).status, 409)
  state.simStatus.simStatus = '0'
  state.smsStatus.status = 'sending'
  assert.equal((await request('messages', msg)).status, 409)
  state.smsStatus.status = 'normal'
  const send = (body) => request('messages', body, 'POST', { 'Idempotency-Key': 'test-1' })
  const results = await Promise.all([send(msg), send(msg)])
  assert.deepEqual(
    results.map((r) => r.status),
    [202, 202],
  )
  assert.equal(results.filter((r) => r.data.replay).length, 1)
  assert.equal((await send({ ...msg, content: 'Different' })).status, 409)
  assert.equal(state.writes.length, 1)
  const { time, ...payload } = state.writes[0].sendSms
  assert.match(time, /^\d{10}$/)
  assert.deepEqual(payload, msg)
})

test('ambiguous disconnect does not cause a second send', async (t) => {
  const { state, request } = await app(t)
  state.disconnect = true
  const send = () =>
    request('messages', { phone: '0812345678', content: 'test' }, 'POST', { 'Idempotency-Key': 'retry' })
  assert.equal((await send()).status, 503)
  assert.equal((await send()).status, 409)
  assert.equal(state.writes.length, 1)
})

test('daily schedule requires a synced clock, valid time and router readback', async (t) => {
  const { state, request } = await app(t)
  const save = (time, enabled = true) => request('schedule', { enabled, time, delay: false }, 'PUT')
  assert.equal((await save('24:00')).status, 400)
  assert.equal((await save('05:01')).status, 400)
  state.autoMaintenance.timeUp = 'false'
  assert.equal((await save('04:00')).status, 409)
  assert.equal(state.writes.length, 0)
  state.autoMaintenance.timeUp = 'true'
  state.ignoreSchedule = true
  assert.equal((await save('04:00')).status, 502)
  state.ignoreSchedule = false
  assert.equal((await save('04:00')).status, 200)
  assert.deepEqual(state.writes.at(-1), {
    autoMaintenance: { autoMaintenanceEn: 'true', rebootTime: '04:00', delayRebootEn: 'false' },
  })
  assert.equal((await request('schedule')).data.time, '04:00')
  assert.equal((await save('04:00', false)).data.enabled, false)
})

test('restart requires confirmation and prohibits duplicate requests', async (t) => {
  const { state, request } = await app(t)
  assert.equal((await request('restart', {})).status, 400)
  assert.equal((await request('restart', { confirm: true })).status, 202)
  assert.equal((await request('restart', { confirm: true })).status, 409)
  assert.deepEqual(state.writes, [{ reboot: { action: 'reboot' } }])
})

test('outgoing message status updates in place without losing local state', async (t) => {
  const { request, state } = await app(t)
  const item = { ...sms(12), isSend: 'true', status: 'sending' }
  state.threads.get('8000').push(item)
  await request('sync', {})
  item.status = 'failure'
  await request('sync', {})
  const sent = (await request('messages?direction=out')).data.messages
  assert.equal(sent.length, 1)
  assert.equal(sent[0].status, 'failure')
})


test('container entry point serves the UI and requires a bearer token', { timeout: 5000 }, async (t) => {
  const { url } = await device(t)
  const cwd = mkdtempSync(join(tmpdir(), 'tenda-sms-'))
  const token = 'container-test-token'.repeat(2)
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../server.js', import.meta.url)), '--container',
  ], {
    cwd,
    env: { TENDA_URL: url, TENDA_PASSWORD: 'example', API_TOKEN: token, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  t.after(async () => {
    child.kill()
    await exited
    rmSync(cwd, { recursive: true, force: true })
  })

  let port
  for await (const chunk of child.stdout) {
    const match = chunk.toString().match(/listening on port (\d+)/)
    if (match) {
      port = match[1]
      break
    }
  }
  assert.ok(port)
  const base = 'http://127.0.0.1:' + port
  assert.equal((await fetch(base)).status, 200)
  assert.equal((await fetch(base + '/api/status')).status, 401)
  assert.equal((await fetch(base + '/api/status', {
    headers: { Authorization: 'Bearer ' + token },
  })).status, 200)
  assert.ok(existsSync(join(cwd, 'data/messages.sqlite')))
  assert.equal(existsSync(join(cwd, 'data/Open.html')), false)
})

test('incoming webhook retries across gateway restarts and excludes imports and snapshots', async (t) => {
  const { state, router } = await device(t)
  const dir = mkdtempSync(join(tmpdir(), 'tenda-webhook-'))
  const database = join(dir, 'messages.sqlite')
  const requests = []
  const webhookUrl = await listen(t, createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({
      method: req.method,
      token: req.headers.authorization,
      key: req.headers['idempotency-key'],
      body: JSON.parse(body),
    })
    res.writeHead(requests.length === 1 ? 503 : 204).end()
  }))
  let archive
  let server
  t.after(async () => {
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
    archive?.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function start() {
    archive = new Archive(database)
    server = gateway({ router, archive, token: 'test-token', webhookUrl, webhookToken: 'receiver-token' })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
  }
  async function sync(history = false) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/sync', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ history }),
    })
    assert.equal(response.status, 200)
    await response.json()
  }
  const jobs = () => archive.db.prepare('SELECT * FROM webhook_outbox').all()
  async function waitFor(condition) {
    for (let tries = 0; tries < 150; tries++) {
      if (condition()) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail('Timed out waiting for webhook delivery')
  }

  await start()
  await sync()
  assert.deepEqual(jobs(), [])
  const thread = state.threads.get('8000')
  thread.unshift(sms(0))
  await sync(true)
  assert.deepEqual(jobs(), [])

  thread.push(sms(99, 'New inbound'), { ...sms(100), isSend: 'true' })
  await sync()
  await sync()
  assert.equal(jobs().length, 1)
  await waitFor(() => jobs()[0]?.attempts === 1)
  assert.ok(jobs()[0].nextAttempt > Date.now())
  await new Promise((resolve) => server.close(resolve))
  archive.db.close()
  archive = undefined

  await start()
  assert.equal(jobs()[0].attempts, 1)
  archive.db.exec('UPDATE webhook_outbox SET nextAttempt=0')
  await waitFor(() => jobs().length === 0)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], requests[1])
  const [{ method, key, token, body }] = requests
  assert.equal(method, 'POST')
  assert.equal(token, 'Bearer receiver-token')
  assert.equal(key, 'sms.received:' + body.message.id)
  assert.deepEqual(body, {
    event: 'sms.received',
    id: key,
    message: { id: body.message.id, routerId: '99', phone: '8000', time: 1798000099, content: 'New inbound' },
  })
})

test('pauses and resumes automatic polling while allowing manual sync', async (t) => {
  const { state, router } = await device(t)
  const dir = mkdtempSync(join(tmpdir(), 'tenda-polling-'))
  const database = join(dir, 'messages.sqlite')
  let archive
  let server
  let origin
  async function start(pollSeconds = 0.05) {
    archive = new Archive(database)
    server = gateway({ router, archive, token: 'test-token', pollSeconds })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    origin = 'http://127.0.0.1:' + server.address().port
  }
  async function stop() {
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
    archive?.db.close()
    archive = undefined
  }
  t.after(async () => {
    await stop()
    rmSync(dir, { recursive: true, force: true })
  })
  async function request(path, body, method = 'PUT', auth = true) {
    const response = await fetch(origin + '/api/' + path, {
      method: body === undefined ? 'GET' : method,
      headers: {
        'Content-Type': 'application/json',
        ...(auth ? { Authorization: 'Bearer test-token' } : {}),
      },
      body: JSON.stringify(body),
    })
    return { status: response.status, data: await response.json() }
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  async function waitForMessage(id) {
    for (let tries = 0; tries < 150; tries++) {
      if (archive.thread('8000').some((message) => message.routerId === String(id))) return
      await sleep(20)
    }
    assert.fail('Timed out waiting for automatic polling')
  }

  await start()
  await waitForMessage(1)
  assert.equal((await request('polling', { paused: true }, 'PUT', false)).status, 401)
  for (const body of [{}, { paused: true, seconds: 0 }, { paused: true, seconds: 1.5 }, { paused: false, seconds: 1 }])
    assert.equal((await request('polling', body)).status, 400)
  const paused = { paused: true, resumeAt: null }
  const resumed = { paused: false, resumeAt: null }
  assert.deepEqual(await request('polling', { paused: true }), { status: 200, data: paused })
  await stop()
  state.threads.get('8000').push(sms(101))
  await start()
  assert.deepEqual((await request('status')).data.polling, paused)
  await sleep(140)
  assert.equal(archive.thread('8000').length, 1)
  assert.equal((await request('sync', {}, 'POST')).status, 200)
  assert.equal(archive.thread('8000').length, 2)
  assert.deepEqual((await request('polling')).data, paused)

  const timed = (await request('polling', { paused: true, seconds: 1 })).data
  assert.equal(timed.paused, true)
  assert.ok(Date.parse(timed.resumeAt) > Date.now())
  await stop()
  state.threads.get('8000').push(sms(102))
  await start(60)
  assert.deepEqual((await request('polling')).data, timed)
  await waitForMessage(102)
  assert.deepEqual((await request('polling')).data, resumed)

  await request('polling', { paused: true })
  state.threads.get('8000').push(sms(103))
  assert.deepEqual((await request('polling', { paused: false })).data, resumed)
  await waitForMessage(103)
})

test('USSD uses the authenticated router session and returns the carrier response', async (t) => {
  const { state, request } = await app(t)
  assert.equal((await request('ussd', { code: '*123#' }, 'POST', { Authorization: '' })).status, 401)
  for (const code of [null, '', '*123', '*123#\n', '|123#', '1'.repeat(183), 1]) {
    assert.equal((await request('ussd', { code })).status, 400)
  }
  state.simStatus.simStatus = '1'
  assert.equal((await request('ussd', { code: '*123#' })).status, 409)
  state.simStatus.simStatus = '0'
  state.smsStatus.status = 'sending'
  assert.equal((await request('ussd', { code: '*123#' })).status, 409)
  assert.deepEqual(state.writes, [])

  state.smsStatus.status = 'full'
  state.expire = true
  assert.deepEqual(await request('ussd', { code: '*123#' }), {
    status: 200,
    data: { response: 'Reply 1 for details\nยอดคงเหลือ' },
  })
  assert.equal((await request('ussd', { code: '1' })).status, 200)
  assert.deepEqual(state.writes, [
    { ussd: { ussdCmd: '*123#' } },
    { ussd: { ussdCmd: '1' } },
  ])

  state.missingUssdResult = true
  assert.equal((await request('ussd', { code: '*123#' })).status, 502)
  state.disconnect = true
  const unconfirmed = await request('ussd', { code: '*123#' })
  assert.equal(unconfirmed.status, 503)
  assert.match(unconfirmed.data.error, /No confirmed USSD result/)
  assert.equal(state.writes.length, 4)
})
