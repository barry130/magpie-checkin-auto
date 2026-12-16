import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { watchLoginWindow } from './login.mjs'
import { checkProxyError } from './proxy.mjs'
import { checkAccess, describeStatus, identity, numberOf, SiteAccessError, SiteError, sitePayload } from './sites.mjs'
import { usageDate, usageReport, usageSummary } from './usage.mjs'

async function resolveBrowser(browser = 'auto') {
  const { chromium } = await import('playwright-core').catch(() => {
    throw new SiteError('缺少 playwright-core，请重新安装插件或在插件目录执行 npm ci')
  })
  const chrome = []
  const edge = []
  if (process.platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (!root) continue
      chrome.push(join(root, 'Google/Chrome/Application/chrome.exe'))
      edge.push(join(root, 'Microsoft/Edge/Application/msedge.exe'))
    }
  } else if (process.platform === 'darwin') {
    for (const root of ['/Applications', join(homedir(), 'Applications')]) {
      chrome.push(join(root, 'Google Chrome.app/Contents/MacOS/Google Chrome'))
      edge.push(join(root, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'))
    }
  } else {
    chrome.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser')
    edge.push('/usr/bin/microsoft-edge')
  }
  const candidates = browser === 'edge' ? edge : browser === 'chrome' ? chrome
    : [process.env.CHECKIN_BROWSER, ...chrome, ...edge, chromium.executablePath()]
  const executablePath = candidates.find(file => file && existsSync(file))
  if (!executablePath) {
    if (process.platform === 'darwin') {
      throw new SiteError('请安装 Chrome、Edge 或插件对应的 Chromium 并选择「自动选择」。无需更改默认浏览器 Safari')
    }
    throw new SiteError('未找到浏览器，请安装 Chrome、Edge 或插件对应的 Chromium，或设置 CHECKIN_BROWSER')
  }
  return { chromium, executablePath }
}

async function manualLogin(directory, site, browser, { signal, onManual, networkArgs }) {
  const { executablePath } = await resolveBrowser(browser)
  signal.throwIfAborted()
  const args = [
    `--user-data-dir=${directory}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode',
    ...networkArgs, '--new-window', `https://${site.host}/login?redirect=/dashboard`,
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, args, { stdio: 'ignore' })
    const terminate = () => child.kill()
    signal.addEventListener('abort', terminate, { once: true })
    onManual?.()
    child.once('error', () => {
      signal.removeEventListener('abort', terminate)
      reject(new SiteError('浏览器启动失败，请换用其他浏览器'))
    })
    child.once('exit', code => {
      signal.removeEventListener('abort', terminate)
      if (signal.aborted) reject(new SiteError('操作已取消', 'login'))
      else if (code === 0) resolve()
      else reject(new SiteError('登录窗口异常退出，请重试'))
    })
  })
}

async function openBrowser(directory, browser, headless, networkArgs) {
  const { chromium, executablePath } = await resolveBrowser(browser)
  try {
    return await chromium.launchPersistentContext(directory, {
      executablePath,
      chromiumSandbox: true,
      args: networkArgs,
      headless,
      locale: 'zh-CN',
      viewport: headless ? { width: 1280, height: 850 } : null,
      timeout: 20000,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    })
  } catch {
    throw new SiteError('浏览器启动失败，请关闭该账号的登录窗口后重试')
  }
}

async function loginWindow(directory, site, browser, options, launch) {
  if (options.manualClose) return manualLogin(directory, site, browser, options)
  const context = await launch(directory, browser, false, options.networkArgs)
  try {
    return await watchLoginWindow(context, site, options)
  } finally {
    await context.close().catch(() => {})
  }
}

function matches(response, site, path, method = 'GET') {
  const url = new URL(response.url())
  return url.origin === `https://${site.host}` && url.pathname === path && response.request().method() === method
}

async function payload(response, claim = false) {
  const body = await response.json().catch(() => null)
  return sitePayload(response.status(), body, { claim, challenge: response.headers()['cf-mitigated'] === 'challenge' })
}

async function navigate(page, site, path, timeout = 18000) {
  const response = await page.goto(`https://${site.host}${path}`, { waitUntil: 'domcontentloaded', timeout })
  if (response) checkAccess(response.status(), response.headers()['cf-mitigated'] === 'challenge')
  const url = new URL(page.url())
  if (url.origin !== `https://${site.host}` || url.pathname === '/login') {
    throw new SiteAccessError('请重新登录官网', 'login')
  }
}

function waitForRead(page, site, path) {
  let unauthorized = false
  const read = page.waitForResponse(response => {
    if (!matches(response, site, path)) return false
    unauthorized = response.status() === 401
    return !unauthorized
  }).catch(error => {
    if (unauthorized) throw new SiteError('登录已过期，请重新登录', 'login')
    throw error
  })
  const expired = page.waitForURL(url => url.origin === `https://${site.host}` && url.pathname === '/login', {
    waitUntil: 'commit',
  }).then(() => { throw new SiteError('登录已过期，请重新登录', 'login') })
  return Promise.race([read, expired])
}

function optionalUsage(error) {
  if (error instanceof SiteAccessError) throw error
  return null
}

function readUsage(page, site, path, check = () => true, timeout = 6000) {
  return page.waitForResponse(response => matches(response, site, `/api/v1/usage/${path}`)
    && check(new URL(response.url()).searchParams), { timeout })
    .then(response => payload(response)).catch(optionalUsage)
}

async function dashboardUsage(page, site, date) {
  const [stats, daily] = await Promise.all([
    readUsage(page, site, 'dashboard/stats'),
    readUsage(page, site, 'dashboard/trend', params => params.get('granularity') === 'day'),
  ])
  return usageSummary(stats, daily, date)
}

async function requestUsage({ origin, start, end, includeModels }) {
  if (location.origin !== origin) return []
  const token = localStorage.getItem('auth_token')
  const headers = { Accept: 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const signal = AbortSignal.timeout(5000)
  const params = new URLSearchParams({ start_date: start, end_date: end, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })
  const modelParams = new URLSearchParams(params)
  modelParams.set('model_source', 'requested')
  async function read(path, query) {
    try {
      const response = await fetch(`${origin}/api/v1/usage/${path}?${query}`, {
        headers, mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      })
      return {
        status: response.status,
        challenge: response.headers.get('cf-mitigated') === 'challenge',
        body: await response.json().catch(() => null),
      }
    } catch {
      return null
    }
  }
  return Promise.all([read('stats', params), includeModels ? read('dashboard/models', modelParams) : null])
}

function usagePayload(response) {
  if (!response) return null
  try {
    return sitePayload(response.status, response.body, { challenge: response.challenge })
  } catch (error) {
    return optionalUsage(error)
  }
}

async function usageApi(page, site, range, includeModels) {
  const [totals, models] = await page.evaluate(requestUsage, { origin: `https://${site.host}`, ...range, includeModels }).catch(() => [])
  const stats = usagePayload(totals)
  const breakdown = usagePayload(models)
  if (numberOf(stats?.total_actual_cost) == null) return null
  return { ...usageReport(stats, breakdown), source: 'api' }
}

async function withAnnouncements(page, site, action) {
  const dismiss = page.locator('button[data-testid="announcement-popup-dismiss"]:visible').last()
  let remaining = 40
  let failure
  async function closeVisible() {
    try {
      while (!failure && await dismiss.isVisible()) {
        if (new URL(page.url()).origin !== `https://${site.host}`) return
        if (!remaining) {
          failure = new SiteError('官网连续弹出超过 40 条公告，请查看公告后重试')
          return
        }
        await dismiss.click({ timeout: 2500 })
        remaining--
      }
    } catch {
      failure = new SiteError('官网公告未能关闭，请查看公告后重试')
    }
  }

  await closeVisible()
  if (failure) throw failure
  await page.addLocatorHandler(dismiss, closeVisible, { noWaitAfter: true })
  try {
    return await action()
  } catch (error) {
    throw failure ?? error
  } finally {
    await page.removeLocatorHandler(dismiss).catch(() => {})
  }
}

async function usagePage(page, site, range, includeModels) {
  await navigate(page, site, '/usage', 12000)
  return withAnnouncements(page, site, () => selectUsageRange(page, site, range, includeModels))
}

async function selectUsageRange(page, site, { start, end }, includeModels) {
  await page.locator('button.date-picker-trigger:visible').click({ timeout: 8000 })
  const dates = page.locator('input.date-picker-input[type="date"]:visible')
  await dates.nth(0).fill(start)
  await dates.nth(1).fill(end)
  const inRange = params => params.get('start_date') === start && params.get('end_date') === end
    && !params.get('api_key_id') && !params.get('model')
  const [stats, breakdown] = await Promise.all([
    readUsage(page, site, 'stats', inRange, 12000),
    includeModels ? readUsage(page, site, 'dashboard/models', inRange) : null,
    page.locator('button.date-picker-apply:visible').click(),
  ])
  return { ...usageReport(stats, breakdown), source: 'page' }
}

async function queryUsage(page, site, range, signal, includeModels = true) {
  const direct = await usageApi(page, site, range, includeModels)
  signal.throwIfAborted()
  if (direct) return direct
  const fallbackPage = includeModels ? page : await page.context().newPage()
  try {
    return await usagePage(fallbackPage, site, range, includeModels)
  } finally {
    if (fallbackPage !== page) await fallbackPage.close().catch(() => {})
  }
}

async function loadDashboard(page, account, site, report) {
  const date = usageDate()
  const [response, usage] = await Promise.all([
    waitForRead(page, site, '/api/v1/auth/me'),
    report && dashboardUsage(page, site, date),
    navigate(page, site, '/dashboard'),
  ])
  const profile = await payload(response)
  const user = identity(site, profile)
  if (account && user.subject !== account.subject) throw new SiteError('当前登录身份与绑定账号不一致', 'login')
  const values = { ...user, balance: numberOf(profile.balance), dedicated: numberOf(profile.dedicated_balance) }
  if (report) report({ ...values, usage })
  return values
}

async function observe(page, account, site, report, signal) {
  let usage
  const reportDashboard = values => {
    usage = values.usage
    report(values)
  }
  const statusOnDashboard = site.path === '/dashboard'
  if (!statusOnDashboard) await loadDashboard(page, account, site, reportDashboard)
  const [response] = await Promise.all([
    waitForRead(page, site, site.status),
    statusOnDashboard
      ? loadDashboard(page, account, site, reportDashboard)
      : navigate(page, site, site.path),
  ])
  if (response.status() === 404) throw new SiteError('官网暂未提供签到', 'inactive')
  const data = await payload(response)
  if (numberOf(data.balance) != null) report({ balance: numberOf(data.balance) })
  if (usage?.cost == null) {
    const date = usageDate()
    const fallback = await queryUsage(page, site, { start: date, end: date }, signal, false).catch(optionalUsage)
    signal.throwIfAborted()
    if (fallback?.cost != null) report({ usage: {
      date, updated: Date.now(), source: fallback.source, cost: fallback.cost, requests: fallback.requests ?? usage?.requests ?? null,
      tokens: fallback.tokens ?? usage?.tokens ?? null, trend: usage?.trend ?? [],
    } })
  }
  return describeStatus(site, data)
}

async function clickClaim(page, site) {
  const url = new URL(page.url())
  if (url.origin !== `https://${site.host}` || url.pathname.replace(/\/$/, '') !== site.path.replace(/\/$/, '')) {
    throw new SiteError('官网尚未进入签到页面，请重新登录', 'login')
  }
  const label = /^\s*(?:立即(?:签到|簽到)|(?:签到|簽到)(?:[领領]|\s*$)|(?:daily\s+)?check[ -]?in\b|claim\b)/i
  const button = page.locator(site.selector).filter({ hasText: label, visible: true })
  const [response] = await withAnnouncements(page, site, () => Promise.all([
    page.waitForResponse(item => matches(item, site, site.claim, 'POST')),
    button.click({ timeout: 9000 }),
  ]))
  return payload(response, true)
}

export async function visit({
  directory, account, site, action, range, report, signal, browser = account?.browser, verifying, manualClose, onManual,
  networkArgs = [],
}, launch = openBrowser, login = loginWindow) {
  const interactive = action === 'login'
  signal.throwIfAborted()
  let loginSubject
  if (interactive) {
    loginSubject = await login(directory, site, browser, { signal, manualClose, onManual, networkArgs }, launch)
    signal.throwIfAborted()
    verifying?.()
  }
  const context = await launch(directory, browser, true, networkArgs)
  const close = () => context.close().catch(() => {})
  signal.addEventListener('abort', close, { once: true })
  let page
  try {
    signal.throwIfAborted()
    page = context.pages()[0] ?? await context.newPage()
    page.setDefaultTimeout(18000)
    if (interactive) return await loadDashboard(page, loginSubject ? { subject: loginSubject } : null, site)
    if (action === 'usage') {
      await loadDashboard(page, account, site)
      return await queryUsage(page, site, range, signal)
    }
    const before = await observe(page, account, site, report, signal)
    if (action !== 'claim' || before.state !== 'ready') return before
    const receipt = await clickClaim(page, site)
    const verification = await context.newPage()
    verification.setDefaultTimeout(18000)
    const result = await observe(verification, account, site, report, signal)
    if (result.state !== 'done') throw new SiteError('签到结果待确认，请刷新状态')
    const amount = numberOf(receipt.reward_amount ?? receipt.reward ?? receipt.amount)
    return { ...result, reward: amount ?? result.reward, claimed: receipt.already_checked_in !== true }
  } catch (error) {
    if (signal.aborted) throw new SiteError('操作已取消', interactive ? 'login' : 'error')
    if (error instanceof SiteError) throw error
    checkProxyError(error)
    if (interactive) throw new SiteError('未能确认登录，请在官网完成验证后重试，也可在登录时选择手动关闭窗口模式', 'login')
    if (page && new URL(page.url()).pathname === '/login') throw new SiteError('请重新登录官网', 'login')
    if (action === 'usage') throw new SiteError('官网用量页未能完成查询，请稍后重试')
    throw new SiteError('官网加载失败或签到入口已变化，请稍后刷新')
  } finally {
    signal.removeEventListener('abort', close)
    await close()
  }
}
