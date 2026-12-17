import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Accounts } from './accounts.mjs'
import { SiteError } from './sites.mjs'

const read = file => readFileSync(new URL(`../ui/${file}`, import.meta.url), 'utf8')
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

async function command(request) {
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    if (length > 1024 * 1024) throw new SiteError('请求内容过长')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new SiteError('请求内容无效')
  }
}

export async function startService(root, port, run) {
  const key = randomUUID()
  const assets = new Map([
    ['/', ['text/html', read('index.html').replace('CHECKIN_PAGE_KEY', key).replace('CHECKIN_VERSION', version)]],
    ['/app.js', ['text/javascript', read('app.js')]],
    ['/style.css', ['text/css', read('style.css')]],
  ])
  let accounts
  let timer
  function schedule() {
    clearTimeout(timer)
    if (accounts.stopped) return
    const now = Date.now()
    const next = accounts.nextWake(now)
    if (!Number.isFinite(next)) return
    const delay = next <= now ? 60000 : Math.min(next - now, 300000)
    timer = setTimeout(checkDue, delay)
    timer.unref()
  }
  function checkDue() {
    accounts.tick()
    schedule()
  }
  function activate() {
    if (!accounts) {
      accounts = new Accounts(root, run)
      accounts.onScheduleChange = schedule
      checkDue()
    }
    return accounts
  }

  const server = createServer(async (request, response) => {
    const { method, headers } = request
    const host = `127.0.0.1:${server.address().port}`
    const path = request.url.split('?')[0]
    const send = (status, body = '', type = 'application/json') => {
      response.writeHead(status, { 'Content-Type': `${type}; charset=utf-8` })
      response.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    if (headers.host !== host) return send(403)
    if (method === 'GET' && assets.has(path)) {
      const [type, content] = assets.get(path)
      const source = `'self' http://${host}`
      response.setHeader('Content-Security-Policy', [
        "default-src 'none'", `style-src ${source}`, `script-src ${source}`, `connect-src ${source}`,
        "base-uri 'none'", "form-action 'none'",
        "frame-ancestors 'self' wails://localhost wails://wails.localhost http://wails.localhost https://wails.localhost http://127.0.0.1:* http://localhost:*",
      ].join('; '))
      return send(200, content, type)
    }
    if (path !== '/api') return send(404)
    if (headers.origin === 'null') {
      response.setHeader('Access-Control-Allow-Origin', 'null')
      response.setHeader('Access-Control-Allow-Methods', 'POST')
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Checkin-Page')
    } else if (headers.origin && headers.origin !== `http://${host}`) return send(403)
    if (method === 'OPTIONS') return send(204)
    if (method !== 'POST' || headers['x-checkin-page'] !== key) return send(403)
    try {
      const input = await command(request)
      const manager = activate()
      if (input?.action === 'export-config') return send(200, manager.exportConfig())
      const snapshot = input?.action === 'list' ? manager.snapshot(input.version, input.recordsVersion, input.balanceVersion) : manager.command(input)
      if (snapshot === null) return send(204)
      send(200, snapshot)
    } catch (error) {
      if (error instanceof SiteError) return send(400, { error: error.message })
      send(500, { error: '操作失败，请检查插件的数据目录' })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  server.on('close', () => {
    clearTimeout(timer)
    accounts?.stop()
  })
  server.unref()
  try {
    activate()
  } catch (error) {
    server.close()
    throw error
  }
  return server
}
