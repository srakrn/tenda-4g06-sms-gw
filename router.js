import http from 'node:http'
import https from 'node:https'
import { createHash } from 'node:crypto'

export class GatewayError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const protocolError = () => new GatewayError(502, 'Unexpected response from the Tenda router.')
const authError = () =>
  new GatewayError(503, 'Router login failed. Check TENDA_PASSWORD and restart the gateway.')

export class Router {
  #cookie = ''
  #authBlocked = false
  #password
  constructor(base, password) {
    this.base = new URL(base).origin
    this.#password = password
  }

  async #request(path, data, timeout = data ? 30000 : 10000) {
    const headers = {
      'User-Agent': 'TendaGateway/1.0',
      Accept: '*/*',
      Connection: 'keep-alive',
      Referer: this.base + '/index.html',
      Origin: this.base,
    }
    if (this.#cookie) headers.Cookie = this.#cookie
    if (data) headers['Content-Type'] = 'application/json; charset=UTF-8'
    let response, text
    const body = JSON.stringify(data)
    if (body) headers['Content-Length'] = Buffer.byteLength(body)
    try {
      const client = this.base.startsWith('https:') ? https : http
      // This firmware returns LF-only HTTP status lines. Keep this parser confined to
      // a fresh outbound socket to the configured device. Never follow redirects.
      response = await new Promise((resolve, reject) => {
        const request = client.request(
          this.base + path,
          {
            headers,
            agent: false,
            insecureHTTPParser: true,
            method: data ? 'POST' : 'GET',
            signal: AbortSignal.timeout(timeout),
          },
          resolve,
        )
        request.on('error', reject)
        request.end(body)
      })
      response.setEncoding('utf8')
      text = ''
      for await (const chunk of response) text += chunk
    } catch {
      throw new GatewayError(503, 'Router unreachable. Check the connection to the Tenda.')
    }
    if (response.statusCode === 302 && response.headers.location?.endsWith('/login.html')) {
      return { errCode: 1000 }
    }
    if (response.statusCode !== 200) throw protocolError()
    const cookies = response.headers['set-cookie'] || []
    if (cookies.length) this.#cookie = cookies.map((c) => c.split(';')[0]).join('; ')
    try {
      const result = JSON.parse(text)
      if (result && typeof result === 'object') return result
    } catch {}
    throw protocolError()
  }

  async #login() {
    if (this.#authBlocked) throw authError()
    this.#cookie = ''
    // The 4G06 login form requires this exact password representation.
    const credentials = {
      username: 'admin',
      password: createHash('md5').update(this.#password).digest('hex'),
    }
    let result = await this.#request('/login/Auth', credentials)
    if (String(result.errCode) === '1000') result = await this.#request('/login/Auth', credentials)
    if (String(result.errCode) !== '0' || !this.#cookie) {
      this.#authBlocked = String(result.errCode) === '4'
      throw authError()
    }
  }

  async get(modules, params = {}) {
    if (!this.#cookie) await this.#login()
    const path =
      '/goform/getModules?' +
      new URLSearchParams({ modules, ...params }).toString().replaceAll('%2C', ',')
    let result = await this.#request(path)
    if (String(result.errCode) === '1000') {
      await this.#login()
      result = await this.#request(path)
    }
    if (modules.split(',').some((key) => result[key] == null)) throw protocolError()
    return result
  }

  async #set(data, accepted = [0], timeout) {
    // Every write has a read preflight. Never replay a write after a transport error.
    const result = await this.#request('/goform/setModules', data, timeout)
    if (String(result.errCode) === '1000') {
      this.#cookie = ''
      throw new GatewayError(502, 'Router session expired. Request rejected.')
    }
    if (!accepted.map(String).includes(String(result.errCode))) {
      throw new GatewayError(502, 'The router did not confirm the request.')
    }
    return result
  }

  async status() {
    const {
      smsStatus,
      simStatus,
      systemCfg,
      simWan,
      autoMaintenance: a,
    } = await this.get('smsStatus,simStatus,systemCfg,simWan,autoMaintenance')
    return {
      model: 'Tenda 4G06',
      host: new URL(this.base).host,
      firmware: systemCfg.softVersion,
      clock: systemCfg.systemTime,
      uptime: Number(systemCfg.runTime),
      signal: Number(simWan.rssi),
      network: simWan.internetStatus,
      simReady: ['0', '5'].includes(String(simStatus.simStatus)),
      sms: smsStatus.status,
      schedule: {
        enabled: a.autoMaintenanceEn === 'true',
        time: a.rebootTime,
        delay: a.delayRebootEn === 'true',
        synchronized: a.timeUp === 'true',
      },
    }
  }

  async summaries() {
    const rows = []
    for (let page = 1; page <= 100; page++) {
      const { smsList } = await this.get('smsList', { currentPage: page, pageSizes: 10 })
      if (!Array.isArray(smsList.phoneList) || !Number.isInteger(Number(smsList.total)))
        throw protocolError()
      rows.push(...smsList.phoneList)
      if (rows.length >= Number(smsList.total)) return rows
      if (!smsList.phoneList.length) throw protocolError()
    }
    throw protocolError()
  }

  async thread(phone) {
    const { smsPhoneList } = await this.get('smsPhoneList', { phone })
    if (!Array.isArray(smsPhoneList)) throw protocolError()
    return smsPhoneList
  }

  async send(phone, content) {
    const { smsStatus, simStatus } = await this.get('smsStatus,simStatus')
    if (!['0', '5'].includes(String(simStatus.simStatus)))
      throw new GatewayError(409, 'SIM is not ready.')
    if (['sending', 'full'].includes(smsStatus.status))
      throw new GatewayError(409, 'Router is busy or SMS storage is full.')
    await this.#set({ sendSms: { phone, content, time: String(Math.floor(Date.now() / 1000)) } })
  }

  async ussd(code) {
    const { simStatus, smsStatus } = await this.get('simStatus,smsStatus')
    if (!['0', '5'].includes(String(simStatus.simStatus)))
      throw new GatewayError(409, 'SIM is not ready.')
    if (smsStatus.status === 'sending')
      throw new GatewayError(409, 'Wait for the current SMS to finish.')
    try {
      const { ussd } = await this.#set({ ussd: { ussdCmd: code } }, [0], 60000)
      if (typeof ussd?.ussdResult !== 'string') throw protocolError()
      return { response: ussd.ussdResult }
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error
      throw new GatewayError(error.status, 'No confirmed USSD result. Check with your carrier before sending again.')
    }
  }

  async schedule({ enabled, time, delay }) {
    const current = await this.status()
    if (enabled && !current.schedule.synchronized)
      throw new GatewayError(409, 'Synchronize the router clock before scheduling a restart.')
    await this.#set({
      autoMaintenance: {
        autoMaintenanceEn: String(enabled),
        rebootTime: time,
        delayRebootEn: String(delay),
      },
    })
    const updated = await this.status()
    const s = updated.schedule
    if (s.enabled !== enabled || (enabled && (s.time !== time || s.delay !== delay))) {
      throw new GatewayError(502, 'The router did not retain the requested schedule.')
    }
    return updated
  }

  async reboot() {
    const { smsStatus } = await this.get('smsStatus')
    if (smsStatus.status === 'sending')
      throw new GatewayError(409, 'Wait for the current SMS to finish.')
    await this.#set({ reboot: { action: 'reboot' } }, [0, 100])
    this.#cookie = ''
  }
}
