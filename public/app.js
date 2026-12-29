const $ = (selector) => document.querySelector(selector)
const $$ = (selector) => document.querySelectorAll(selector)
const el = (tag, text, cls) => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}
const icons = {
  messages: 'M21 13a4 4 0 0 1-4 4H9l-6 4V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z M8 10h.1m3.9 0h.1m3.9 0h.1',
  ussd: 'M8 3 6 21M16 3l-2 18M3 9h18M3 15h18',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v6l4 2',
  back: 'm14 6-6 6 6 6',
  edit: 'M13 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-7M10 11l8-8a2.1 2.1 0 0 1 3 3l-8 8-4 1z',
  search: 'M17 10A7 7 0 1 1 3 10a7 7 0 1 1 14 0m-2 5 6 6',
  send: 'm21 3-7 18-4-7-7-4zM10 14 21 3',
  close: 'M6 6l12 12M6 18 18 6',
  refresh: 'M3 10a9 9 0 0 1 16-4l2 3m0-6v6h-6m6 5a9 9 0 0 1-16 4l-2-3m0 6v-6h6',
  lock: 'M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2m2 0V7a4 4 0 1 1 8 0v3',
}
for (const icon of $$('[data-icon]')) {
  icon.innerHTML =
    '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="' +
    icons[icon.dataset.icon] +
    '"/></svg>'
}
const shortcut = new URLSearchParams(location.hash.slice(1)).get('key')
if (shortcut) history.replaceState(null, '', '/')
let key = shortcut || sessionStorage.getItem('key') || ''
let selected = '',
  filter = 'all',
  status = {},
  scheduleDirty = false
let listVersion = 0,
  threadVersion = 0,
  toastTimer,
  lastThread = '',
  lastList = '',
  busy = false,
  saving = false
const drafts = new Map()
const mobile = matchMedia('(max-width:720px)')
const page = () => (['#api', '#restarts', '#ussd'].includes(location.hash) ? location.hash : '#messages')
const date = (time) => new Date(time * 1000)
const clock = (d) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
const today = (d) => d.toDateString() === new Date().toDateString()
const day = (d) =>
  today(d) ? 'Today' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
function toast(message) {
  const node = $('#toast')
  ;($('dialog[open]') || document.body).append(node)
  node.textContent = message
  node.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    node.hidden = true
  }, 5000)
}
function logout() {
  key = ''
  sessionStorage.removeItem('key')
  $('#app').hidden = true
  $('#login').hidden = false
  $('dialog[open]')?.close()
  $('#ussd-form').reset()
  $('#ussd-response').textContent = ''
  $('#ussd-response').hidden = true
  $$('.api-response').forEach((response) => {
    response.textContent = ''
    response.hidden = true
  })
}
function apiRequest(path, method, data, extra) {
  return fetch('/api/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(data),
  })
}
async function api(path, data, method = 'POST', extra = {}) {
  const response = await apiRequest(path, data ? method : 'GET', data, extra)
  if (response.status === 401) logout()
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}
function avatar(phone) {
  const numeric = /^\+?\d+$/.test(phone)
  const letters = numeric ? phone.slice(-2) : Array.from(phone).slice(0, 2).join('').toUpperCase()
  const hue = Array.from(phone).reduce((a, b) => a + b.codePointAt(0), 0) % 6
  return el('span', letters, 'avatar a' + hue)
}
async function loadList() {
  const version = ++listVersion
  const rows = await api('inbox?q=' + encodeURIComponent($('#search').value))
  if (version !== listVersion) return
  const unread = rows.filter((r) => r.unreadCount)
  $('#unread').textContent = unread.length || ''
  const filtered = filter === 'all' ? rows : filter === 'sent' ? rows.filter((r) => r.sent) : unread
  if (!selected && !mobile.matches && filtered.length) selected = filtered[0].phone
  const signature = JSON.stringify([filtered, selected, filtered.length ? false : status.syncing])
  if (signature === lastList) return
  lastList = signature
  const list = $('#list')
  const buttons = filtered.map((row) => {
    const d = date(row.time)
    const button = el('button', undefined, 'contact')
    button.classList.toggle('unread', !!row.unreadCount)
    button.classList.toggle('active', row.phone === selected)
    const info = el('div', undefined, 'info')
    const top = el('div', undefined, 'row')
    top.append(
      el('span', row.phone, 'name'),
      el(
        'time',
        today(d) ? clock(d) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
      ),
    )
    info.append(top, el('span', (row.direction === 'out' ? 'You: ' : '') + row.content, 'preview'))
    button.append(avatar(row.phone), info)
    button.onclick = () => openThread(row.phone)
    return button
  })
  if (!buttons.length) buttons.push(el('div', status.syncing ? 'Syncing…' : 'No conversations', 'empty'))
  list.replaceChildren(...buttons)
}
async function openThread(phone) {
  selected = phone
  $('.workspace').classList.add('open')
  await Promise.all([loadList(), loadThread(true)]).catch((e) => toast(e.message))
}
async function loadThread(mark = false) {
  const phone = selected
  const version = ++threadVersion
  const messages = phone ? await api('thread?phone=' + encodeURIComponent(phone)) : []
  if (version !== threadVersion) return
  const thread = $('#thread')
  const changed = thread.dataset.phone !== phone
  const signature = JSON.stringify(messages)
  if (changed || signature !== lastThread) {
    const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40
    thread.dataset.phone = phone
    lastThread = signature
    if (changed) {
      $('#identity').replaceChildren(...(phone ? [avatar(phone), el('span', phone, 'name')] : []))
      $('#text').value = drafts.get(phone) || ''
    }
    const dateLabels = []
    let previous = ''
    for (const message of messages) {
      const d = date(message.time)
      if (day(d) !== previous) dateLabels.push(el('span', (previous = day(d)), 'day'))
      const bubble = el('div', undefined, 'bubble ' + message.direction)
      const suffix =
        message.direction === 'out'
          ? ' · ' +
            ({ success: 'Sent', failure: 'Failed', sending: 'Sending' }[message.status] ||
              message.status)
          : ''
      bubble.append(el('p', message.content), el('time', clock(d) + suffix))
      dateLabels.push(bubble)
    }
    if (!messages.length)
      dateLabels.push(
        el(
          'div',
          phone ? 'Waiting for the router to report this message…' : 'Select a conversation',
          'empty',
        ),
      )
    thread.replaceChildren(...dateLabels)
    if (atBottom || changed) thread.scrollTop = thread.scrollHeight
  }
  $('#reply').hidden = !/^\d{1,12}$/.test(phone)
  $('#no-reply').hidden = !phone || !$('#reply').hidden
  updateForms()
  if (mark && messages.some((m) => m.unread)) {
    await api('read', { phone, through: Math.max(...messages.map((m) => m.id)) })
    await loadList()
  }
}
$('#back').onclick = () => {
  $('.workspace').classList.remove('open')
  selected = ''
  loadList().catch((e) => toast(e.message))
}
async function filterList() {
  selected = ''
  await loadList()
  await loadThread()
}
$('#search').oninput = () => filterList().catch((e) => toast(e.message))
for (const button of $$('#filters button'))
  button.onclick = () => {
    filter = button.dataset.filter
    for (const b of $$('#filters button')) b.setAttribute('aria-pressed', String(button === b))
    filterList().catch((e) => toast(e.message))
  }

function updateForms() {
  const ready = status.online && status.simReady && !['full', 'sending'].includes(status.sms)
  $('#new').disabled = !ready
  for (const [id, label, submit] of [
    ['#body', '#chars', '#send .primary'],
    ['#text', '#count', '#reply button'],
  ]) {
    const value = $(id).value
    const max = /[^\x00-\x7f]/.test(value) ? 700 : 1600
    $(label).textContent = !value && id === '#text' ? '' : value.length + ' / ' + max
    $(submit).disabled = busy || !ready || !value.trim() || value.length > max
  }
  $('#save').disabled =
    saving ||
    !scheduleDirty ||
    !status.online ||
    ($('#enabled').checked && !status.schedule?.synchronized)
  $('#enabled').disabled = saving || !status.schedule
  $('#fields').disabled = saving || !$('#enabled').checked
  $('#restart').disabled = !status.online || status.sms === 'sending'
}
$('#new').onclick = () => {
  $('#compose').showModal()
  $('#phone').focus()
}
for (const b of $$('[data-close]')) b.onclick = () => b.closest('dialog').close()
$('#text').oninput = () => {
  drafts.set(selected, $('#text').value)
  updateForms()
}
$('#body').oninput = updateForms
async function send(event) {
  event.preventDefault()
  if (busy) return
  const isNew = event.target.id === 'send'
  const phone = isNew ? $('#phone').value : selected
  const input = isNew ? $('#body') : $('#text')
  const content = input.value
  busy = true
  input.readOnly = true
  updateForms()
  try {
    await api('messages', { phone, content }, 'POST', { 'Idempotency-Key': crypto.randomUUID() })
    if (isNew) {
      $('#send').reset()
      $('#compose').close()
    } else {
      drafts.delete(phone)
      if (selected === phone) input.value = ''
    }
    toast('Message accepted by the router.')
    await openThread(phone)
    setTimeout(() => refresh().catch((e) => toast(e.message)), 2300)
  } catch (e) {
    toast(e.message + ' Check the conversation before retrying.')
  } finally {
    input.readOnly = false
    busy = false
    updateForms()
  }
}
$('#send').onsubmit = $('#reply').onsubmit = send

function confirmAction(title, detail, button, action) {
  const dialog = $('#confirm')
  $('#confirm h2').textContent = title
  $('#confirm p').textContent = detail
  $('#proceed').textContent = button
  $('#proceed').onclick = async () => {
    dialog.close()
    try {
      await action()
    } catch (e) {
      toast(e.message)
    }
  }
  dialog.showModal()
}
async function sync(history = false) {
  $('#refresh').disabled = $('#history').disabled = true
  $('#last-sync').textContent = history ? 'Importing history…' : 'Syncing…'
  try {
    await api('sync', { history })
    toast(history ? 'History imported.' : 'Messages synced.')
  } finally {
    $('#refresh').disabled = $('#history').disabled = false
    await refresh()
  }
}
$('#history').onclick = () =>
  confirmAction(
    'Import all SMS history?',
    'This copies older messages to the gateway. The router may mark conversations as read. Your local unread markers will stay in place.',
    'Import history',
    () => sync(true),
  )
$('#refresh').onclick = () => sync().catch((e) => toast(e.message))

function updatePolling(polling = status.polling) {
  const paused = polling?.paused === true
  $('#polling').textContent = paused ? 'Polling paused' : 'Polling'
  $('#polling-status').textContent = !paused
    ? 'Automatic polling is running. Leave the duration blank to pause until you resume.'
    : polling.resumeAt
      ? 'Automatic polling resumes at ' + new Date(polling.resumeAt).toLocaleString() + '.'
      : 'Automatic polling is paused until you resume.'
  $('#polling-duration').hidden = paused
  $('#polling-seconds').disabled = paused
  $('#polling-submit').textContent = paused ? 'Resume polling' : 'Pause polling'
}
$('#polling').onclick = () => {
  updatePolling()
  $('#polling-dialog').showModal()
}
$('#polling-form').onsubmit = async (event) => {
  event.preventDefault()
  const submit = $('#polling-submit')
  if (submit.disabled) return
  const paused = !status.polling?.paused
  const duration = $('#polling-seconds')
  const body = paused && duration.value !== '' ? { paused, seconds: duration.valueAsNumber } : { paused }
  submit.disabled = true
  try {
    status.polling = await api('polling', body, 'PUT')
    updatePolling()
    duration.value = ''
    $('#polling-dialog').close()
    await refresh()
  } catch (error) {
    toast(error.message)
  } finally {
    submit.disabled = false
  }
}

for (let n = 0; n < 60; n++) {
  const number = String(n).padStart(2, '0')
  if (n < 24) $('#hour').add(new Option(number, number))
  if (!(n % 5)) $('#minute').add(new Option(number, number))
}
function settings() {
  const s = status.schedule
  if (!s) return
  if (!scheduleDirty) {
    $('#enabled').checked = s.enabled
    ;[$('#hour').value, $('#minute').value] = s.time.split(':')
    $('#delay').checked = s.delay
  }
  $('#clock-warning').hidden = s.synchronized
  const details = {
    Address: status.host,
    'Router time': status.clock,
    Uptime:
      Math.floor(status.uptime / 86400) +
      'd ' +
      Math.floor((status.uptime / 3600) % 24) +
      'h ' +
      Math.floor((status.uptime / 60) % 60) +
      'm',
    Firmware: status.firmware,
    Schedule: s.enabled ? 'Daily at ' + s.time : 'Off',
  }
  $('#details').replaceChildren(
    ...Object.entries(details).flatMap(([k, v]) => [el('dt', k), el('dd', v)]),
  )
}
$('#schedule').oninput = () => {
  scheduleDirty = true
  updateForms()
}
$('#schedule').onsubmit = async (e) => {
  e.preventDefault()
  if (saving) return
  saving = true
  updateForms()
  try {
    await api(
      'schedule',
      {
        enabled: $('#enabled').checked,
        time: $('#hour').value + ':' + $('#minute').value,
        delay: $('#delay').checked,
      },
      'PUT',
    )
    scheduleDirty = false
    toast('Schedule saved on the router.')
    await refresh()
  } catch (e) {
    toast(e.message)
  }
  saving = false
  updateForms()
}
$('#restart').onclick = () =>
  confirmAction(
    'Restart Tenda 4G06?',
    'Internet and SMS will be unavailable for about 45 seconds.',
    'Restart now',
    async () => {
      $('#restart').disabled = true
      await api('restart', { confirm: true })
      await refresh()
    },
  )

$('#ussd-form').onsubmit = async (event) => {
  event.preventDefault()
  const button = $('#ussd-send')
  if (button.disabled) return
  const input = $('#ussd-code')
  const response = $('#ussd-response')
  const activeKey = key
  button.disabled = true
  input.disabled = true
  response.hidden = false
  response.textContent = 'Waiting for the carrier…'
  try {
    const result = await api('ussd', { code: input.value.trim() })
    if (key === activeKey) response.textContent = result.response || 'The carrier returned an empty response.'
  } catch (error) {
    if (key === activeKey) response.textContent = error.message
  } finally {
    button.disabled = false
    input.disabled = false
  }
}

function docs() {
  const endpoints = [
    [
      'GET',
      'messages?direction=in&after=0',
      'Receive SMS',
      'Use the returned cursor as after on the next poll. Omit direction for both directions. Use limit for 1–500 rows.',
    ],
    [
      'POST',
      'messages',
      'Send SMS',
      'Replace the example number. A 202 response means the router accepted the request. Reuse the same Idempotency-Key when retrying the same SMS.',
      { phone: '0812345678', content: 'Hello' },
    ],
    [
      'GET',
      'status',
      'Router status',
      'Check online, lastSync, SIM readiness, signal, and the current schedule.',
    ],
    [
      'POST',
      'sync',
      'Refresh inbox',
      'Sync now. Set history to true to include older messages, which may mark conversations read on the router.',
      { history: false },
    ],
    ['POST', 'ussd', 'Send USSD', 'Replace the example with a code from your carrier. The request waits for the carrier response.', { code: '*123#' }],
    ['GET', 'polling', 'Read polling state', 'Returns paused and the automatic resume time, if set.'],
    ['PUT', 'polling', 'Set polling state', 'Set paused to true with optional seconds, or false to resume. Manual sync remains available.', { paused: true, seconds: 60 }],
    ['GET', 'inbox?q=', 'List conversations', 'Use q to search archived messages and sender IDs.'],
    ['GET', 'thread?phone=0812345678', 'Read conversation', 'Returns cached messages in time order.'],
    ['POST', 'read', 'Mark messages read', 'Marks local messages through the given gateway ID as read.',
      { phone: '0812345678', through: 42 }],
    ['GET', 'schedule', 'Read schedule', 'Returns the daily restart time in router time.'],
    [
      'PUT',
      'schedule',
      'Set schedule',
      'Use a 24-hour time in five-minute increments. Set enabled to false to disable daily restarts.',
      { enabled: true, time: '03:00', delay: true },
    ],
    [
      'POST',
      'restart',
      'Restart now',
      'Interrupts internet and SMS for about 45 seconds.',
      { confirm: true },
    ],
  ]
  for (const [method, path, label, help, body] of endpoints) {
    const details = el('details')
    const summary = el('summary')
    summary.append(el('code', method + ' /api/' + path.split('?')[0]), label)
    const [endpoint, query] = path.split('?')
    const sending = method === 'POST' && endpoint === 'messages'
    const input = body ? el('textarea') : query !== undefined ? el('input') : null
    if (input) {
      input.value = body ? JSON.stringify(body, null, 2) : query
      input.spellcheck = false
      if (body) input.rows = Object.keys(body).length + 2
    }
    const idempotencyKey = sending ? el('input') : null
    if (idempotencyKey) {
      idempotencyKey.value = Array.from(crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, '0')).join('')
    }
    function field(label, control) {
      const wrapper = el('label', label, 'api-field')
      wrapper.append(control)
      return wrapper
    }
    function requestPath() {
      return query === undefined ? endpoint : endpoint + '?' + new URLSearchParams(input.value)
    }
    const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
    function curlExample() {
      const lines = [
        'curl -X ' + method + ' ' + shellQuote(location.origin + '/api/' + requestPath()),
        '-H "Authorization: Bearer $API_TOKEN"',
      ]
      if (body) lines.push("-H 'Content-Type: application/json'")
      if (idempotencyKey) lines.push('-H ' + shellQuote('Idempotency-Key: ' + idempotencyKey.value))
      if (body) lines.push('-d ' + shellQuote(input.value))
      return lines.join(' \\\n  ')
    }
    const copy = el('button', 'Copy cURL', 'outline')
    const example = el('pre', curlExample())
    for (const control of [input, idempotencyKey]) {
      if (control) control.oninput = () => { example.textContent = curlExample() }
    }
    copy.onclick = () =>
      navigator.clipboard
        .writeText(curlExample())
        .then(() => toast('Copied.'))
        .catch(() => toast('Select the example to copy it.'))

    const run = el('button', 'Send request')
    const response = el('pre', '', 'api-response')
    response.hidden = true
    response.setAttribute('role', 'status')
    run.onclick = () => {
      let data
      try {
        if (body) data = JSON.parse(input.value)
      } catch {
        toast('Enter valid JSON.')
        return
      }
      const extra = idempotencyKey ? { 'Idempotency-Key': idempotencyKey.value } : {}
      const target = requestPath()
      const execute = async () => {
        const activeKey = key
        run.disabled = true
        response.hidden = false
        response.textContent = 'Sending request…'
        try {
          const result = await apiRequest(target, method, data, extra)
          const payload = await result.json()
          if (result.status === 401 && key === activeKey) logout()
          if (key === activeKey) {
            response.textContent = 'HTTP ' + result.status + '\n' + JSON.stringify(payload, null, 2)
          }
        } catch {
          if (key === activeKey) response.textContent = 'Request failed.'
        } finally {
          run.disabled = false
        }
      }
      if (method === 'GET') return execute()
      const detail = sending
        ? 'This sends a real SMS to ' + (data?.phone ?? 'the supplied number') + '.'
        : endpoint === 'restart'
          ? 'Internet and SMS will be unavailable for about 45 seconds.'
          : help
      confirmAction(label + '?', detail, 'Send request', execute)
    }
    details.append(summary, el('p', help))
    if (input) details.append(field(body ? 'JSON body' : 'Query parameters', input))
    if (idempotencyKey) details.append(field('Idempotency-Key', idempotencyKey))
    const actions = el('div', undefined, 'api-actions')
    actions.append(run, copy)
    details.append(actions, response, example)
    $('#endpoints').append(details)
  }
}
docs()

async function refresh() {
  if (!key) return logout()
  const s = await api('status')
  status = s
  $('#login').hidden = true
  $('#app').hidden = false
  const waitingWhilePaused = s.polling?.paused && !s.lastSync && !s.syncing
  $('#online').textContent = s.online
    ? 'Connected'
    : waitingWhilePaused
      ? 'Paused'
      : s.lastSync || !s.syncing ? 'Offline' : 'Connecting'
  updatePolling(s.polling)
  $('#online').classList.toggle('up', s.online)
  $$('.signal b').forEach((b, i) => b.classList.toggle('on', s.online && i < s.signal))
  const warning = !s.online
    ? waitingWhilePaused ? null : s.error
    : !s.simReady
      ? 'SIM unavailable.'
      : s.sms === 'full'
        ? 'Router SMS storage is full.'
        : ''
  $('#warning').hidden = !warning
  $('#warning').textContent = warning
  $('#last-sync').textContent = s.lastSync
    ? 'Last sync ' + clock(new Date(s.lastSync))
    : 'Waiting for sync'
  settings()
  updateForms()
  if (page() === '#messages') {
    await loadList()
    await loadThread()
  }
}
function route() {
  for (const section of $$('section')) section.hidden = '#' + section.id !== page()
  for (const tab of $$('nav a')) tab.classList.toggle('active', tab.hash === page())
  refresh().catch((e) => toast(e.message))
}
$('#login-form').onsubmit = async (e) => {
  e.preventDefault()
  key = $('#token').value.trim()
  $('#token').value = ''
  try {
    await refresh()
    sessionStorage.setItem('key', key)
  } catch (e) {
    toast(e.message)
  }
}
$('#logout').onclick = () => {
  logout()
  location.replace('/')
}
window.onhashchange = route
if (shortcut) sessionStorage.setItem('key', key)
route()
setInterval(() => {
  if (!document.hidden && key)
    refresh().catch((e) => {
      $('#warning').hidden = false
      $('#warning').textContent = 'Gateway unavailable. Check that the app is running.'
      $('#online').textContent = 'Offline'
      $('#online').classList.remove('up')
      status.online = false
      updateForms()
    })
}, 5000)
