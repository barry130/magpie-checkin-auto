import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describeStatus, identity, numberOf, SiteError } from './sites.mjs'
import { usageDate, usageReport, usageSummary } from './usage.mjs'

function browserPath(browser = 'auto') {
  const chrome = []
  const edge = []
  if (process.platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (!root) continue
      chrome.push(join(root, 'Google/Chrome/Application/chrome.exe'))
      edge.push(join(root, 'Microsoft/Edge/Application/msedge.exe'))
    }
  } else if (process.platform === 'darwin') {
    chrome.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    edge.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  } else {
    chrome.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser')
    edge.push('/usr/bin/microsoft-edge')
  }
  const candidates = browser === 'edge' ? edge : browser === 'chrome' ? chrome : [process.env.CHECKIN_BROWSER, ...chrome, ...edge]
  const executable = candidates.find(file => file && existsSync(file))
  if (!executable) throw new SiteError('未找到浏览器，请选择已安装的 Chrome 或 Edge，或设置 CHECKIN_BROWSER')
  return executable
}

async function manualLogin(directory, site, browser) {
  const executable = browserPath(browser)
  await new Promise((resolve, reject) => {
    const child = spawn(executable, [
      `--user-data-dir=${directory}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode',
      '--new-window', `https://${site.host}/login?redirect=/dashboard`,
    ], { stdio: 'ignore' })
    child.once('error', () => reject(new SiteError('浏览器启动失败，请换用其他浏览器')))
    child.once('exit', code => code === 0 ? resolve() : reject(new SiteError('登录窗口异常退出，请重试')))
  })
}

async function openBrowser(directory, browser) {
  const executablePath = browserPath(browser)
  try {
    const { chromium } = await import('playwright-core')
    return await chromium.launchPersistentContext(directory, {
      executablePath,
      headless: true,
      locale: 'zh-CN',
      viewport: { width: 1280, height: 850 },
      timeout: 20000,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    })
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND') {
      throw new SiteError('缺少 playwright-core，请在插件目录执行 npm ci')
    }
    throw new SiteError('浏览器启动失败，请关闭该账号的登录窗口后重试')
  }
}

function matches(response, site, path, method = 'GET') {
  const url = new URL(response.url())
  return url.origin === `https://${site.host}` && url.pathname === path && response.request().method() === method
}

async function payload(response, claim = false) {
  const body = await response.json().catch(() => null)
  const code = body?.code ?? response.status()
  if (response.status() === 401 || code === 401) throw new SiteError('登录已过期，请重新登录', 'login')
  if (response.status() === 403 || code === 403) throw new SiteError('请打开官网完成验证后重试', 'login')
  if (claim && (response.status() === 409 || code === 409 || body?.reason === 'CHECKIN_ALREADY_CLAIMED'
    || /already (?:checked in|claimed)|已签到|已领取/i.test(body?.message ?? ''))) {
    return { already_checked_in: true }
  }
  if (!response.ok() || !body || ![0, 200].includes(code) || body.success === false) {
    throw new SiteError(claim ? '官网未确认签到，请刷新状态' : '官网返回异常，请稍后刷新')
  }
  const data = body.data ?? body
  if (!data || typeof data !== 'object') throw new SiteError('无法识别官网返回的数据')
  return data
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

function readUsage(page, site, path, check = () => true, timeout = 6000) {
  return page.waitForResponse(response => matches(response, site, `/api/v1/usage/${path}`)
    && check(new URL(response.url()).searchParams), { timeout })
    .then(response => payload(response)).catch(() => null)
}

async function dashboardUsage(page, site, date) {
  const [stats, daily] = await Promise.all([
    readUsage(page, site, 'dashboard/stats'),
    readUsage(page, site, 'dashboard/trend', params => params.get('granularity') === 'day'),
  ])
  return usageSummary(stats, daily, date)
}

async function usagePage(page, site, { start, end }, includeModels = true) {
  await page.goto(`https://${site.host}/usage`, { waitUntil: 'domcontentloaded', timeout: 12000 })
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
  return usageReport(stats, breakdown)
}

async function loadDashboard(page, account, site, report) {
  const date = usageDate()
  const usage = report && dashboardUsage(page, site, date)
  const [response] = await Promise.all([
    waitForRead(page, site, '/api/v1/auth/me'),
    page.goto(`https://${site.host}/dashboard`, { waitUntil: 'domcontentloaded' }),
  ])
  const profile = await payload(response)
  const user = identity(site, profile)
  if (account && user.subject !== account.subject) throw new SiteError('当前登录身份与绑定账号不一致', 'login')
  const values = { ...user, balance: numberOf(profile.balance), dedicated: numberOf(profile.dedicated_balance) }
  if (report) report({ ...values, usage: await usage })
  return values
}

async function observe(page, account, site, report) {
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
      : page.goto(`https://${site.host}${site.path}`, { waitUntil: 'domcontentloaded' }),
  ])
  if (response.status() === 404) throw new SiteError('官网暂未提供签到', 'inactive')
  const data = await payload(response)
  if (numberOf(data.balance) != null) report({ balance: numberOf(data.balance) })
  if (usage?.cost == null) {
    const extra = await page.context().newPage().catch(() => null)
    if (extra) {
      try {
        const date = usageDate()
        const fallback = await usagePage(extra, site, { start: date, end: date }, false).catch(() => null)
        if (fallback?.cost != null) report({ usage: {
          date, updated: Date.now(), cost: fallback.cost, requests: fallback.requests ?? usage?.requests ?? null,
          tokens: fallback.tokens ?? usage?.tokens ?? null, trend: usage?.trend ?? [],
        } })
      } finally {
        await extra.close().catch(() => {})
      }
    }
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
  const [response] = await Promise.all([
    page.waitForResponse(item => matches(item, site, site.claim, 'POST')),
    button.click({ timeout: 9000 }),
  ])
  return payload(response, true)
}

export async function visit({ directory, account, site, action, range, report, signal, browser = account?.browser, verifying }, launch = openBrowser, login = manualLogin) {
  const interactive = action === 'login'
  signal.throwIfAborted()
  if (interactive) {
    await login(directory, site, browser)
    signal.throwIfAborted()
    verifying?.()
  }
  const context = await launch(directory, browser)
  const close = () => context.close().catch(() => {})
  signal.addEventListener('abort', close, { once: true })
  let page
  try {
    signal.throwIfAborted()
    page = context.pages()[0] ?? await context.newPage()
    page.setDefaultTimeout(18000)
    if (interactive) return await loadDashboard(page, null, site)
    if (action === 'usage') {
      await loadDashboard(page, account, site)
      return await usagePage(page, site, range)
    }
    const before = await observe(page, account, site, report)
    if (action !== 'claim' || before.state !== 'ready') return before
    const receipt = await clickClaim(page, site)
    const verification = await context.newPage()
    verification.setDefaultTimeout(18000)
    const result = await observe(verification, account, site, report)
    if (result.state !== 'done') throw new SiteError('签到结果待确认，请刷新状态')
    const amount = numberOf(receipt.reward_amount ?? receipt.reward ?? receipt.amount)
    return { ...result, reward: amount ?? result.reward, claimed: receipt.already_checked_in !== true }
  } catch (error) {
    if (signal.aborted) throw new SiteError('操作已取消', interactive ? 'login' : 'error')
    if (error instanceof SiteError) throw error
    if (interactive) throw new SiteError('未能确认登录。请确认已进入官网首页，再关闭专用窗口。若官网仍要求验证，请在官网处理', 'login')
    if (page && new URL(page.url()).pathname === '/login') throw new SiteError('请重新登录官网', 'login')
    if (action === 'usage') throw new SiteError('官网用量页未能完成查询，请稍后重试')
    throw new SiteError('官网加载失败或签到入口已变化，请稍后刷新')
  } finally {
    signal.removeEventListener('abort', close)
    await close()
  }
}
