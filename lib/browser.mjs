import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { freeggStatus, newApiProfile, newApiReward, newApiStatus } from './new-api.mjs'
import { watchLoginWindow } from './login.mjs'
import { checkProxyError } from './proxy.mjs'
import { checkAccess, describeStatus, identity, jarvisStatus, loginUrl, numberOf, SiteAccessError, siteBalances, SiteError, sitePayload, UnauthorizedError } from './sites.mjs'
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
    ...networkArgs, '--new-window', loginUrl(site),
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
  const headless = !!options.credentials && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
  const context = await launch(directory, browser, headless, options.networkArgs)
  try {
    return await watchLoginWindow(context, site, { ...options, headless })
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
  if (url.origin !== `https://${site.host}` || url.pathname === (site.loginPath ?? '/login')) {
    throw new SiteAccessError('官网离开账号页面或跳转登录页，请重新登录', 'login')
  }
}

function waitForRead(page, site, path) {
  let unauthorized = false
  const read = page.waitForResponse(response => {
    if (!matches(response, site, path)) return false
    unauthorized = response.status() === 401 && !['new-api', 'freegg-daily'].includes(site.adapter)
    return !unauthorized
  }).catch(error => {
    if (unauthorized) throw new UnauthorizedError(`${path === site.status ? '签到' : '身份'}接口返回 401，请重新登录`)
    throw error
  })
  const expired = page.waitForURL(url => url.origin === `https://${site.host}` && url.pathname === (site.loginPath ?? '/login'), {
    waitUntil: 'commit',
  }).then(() => { throw new SiteError('官网已跳转至登录页，请重新登录', 'login') })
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
  const optional = promise => promise.catch(error => {
    if (error instanceof UnauthorizedError) return null
    throw error
  })
  const [stats, daily] = await Promise.all([
    optional(readUsage(page, site, 'dashboard/stats')),
    optional(readUsage(page, site, 'dashboard/trend', params => params.get('granularity') === 'day')),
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
  const selector = 'button[data-testid="announcement-popup-dismiss"]'
  let buttons = page.locator(`${selector}:not([class*="-leave-active"] *):visible`)
  if (site.id === 'linxi') {
    const reminder = page.locator('button:has(+ a[href="/check-in"]):not([class*="-leave-active"] *):visible').filter({ hasText: /^(稍后再说|Later)$/i })
    buttons = buttons.or(reminder)
  }
  const dismiss = buttons.last()
  const leaving = page.locator(`[class*="-leave-active"] ${selector}`).first()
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
        try {
          const index = await buttons.evaluateAll(items => items.findLastIndex(item => {
            const rect = item.getBoundingClientRect()
            return item.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
          }))
          await (index < 0 ? dismiss : buttons.nth(index)).click({ timeout: 2500 })
        } catch (error) {
          if (error.name !== 'TimeoutError' || await dismiss.isVisible()) throw error
          return
        }
        remaining--
        await leaving.waitFor({ state: 'hidden', timeout: 2500 })
      }
    } catch {
      failure = new SiteError('官网公告仍在遮挡页面，请在官网查看公告后重试')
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
  try {
    const direct = await usageApi(page, site, range, includeModels)
    signal.throwIfAborted()
    if (direct) return direct
    const fallbackPage = includeModels ? page : await page.context().newPage()
    try {
      return await usagePage(fallbackPage, site, range, includeModels)
    } finally {
      if (fallbackPage !== page) await fallbackPage.close().catch(() => {})
    }
  } catch (error) {
    if (error instanceof UnauthorizedError) throw new SiteError('官网用量接口返回 401，请稍后刷新用量')
    throw error
  }
}

async function loadNewApi(page, account, site, report, metrics = false) {
  if (site.adapter === 'freegg-daily' && !metrics) return loadFreegg(page, account, site, report)
  const status = report ? waitForRead(page, site, site.status) : null
  const pending = status?.then(response => payload(response)).then(data => ({ data }), error => ({ error }))
  const [profile, config] = await Promise.all([
    waitForRead(page, site, site.userPath).then(response => payload(response)),
    waitForRead(page, site, '/api/status').then(response => payload(response)),
    navigate(page, site, site.path, 30000),
  ])
  const user = newApiProfile(site, profile, config)
  if (account && user.subject !== account.subject) throw new SiteError('当前登录身份与绑定账号不一致', 'login')
  if (!report) return user
  report(user)
  if (config.checkin_enabled === false) return newApiStatus(site, { enabled: false }, user.quotaUnit)
  const { data, error } = await pending
  if (metrics && error && !(error instanceof SiteAccessError)) return {}
  if (error) throw error
  return { ...newApiStatus(site, data, user.quotaUnit), quotaUnit: user.quotaUnit }
}

async function loadFreegg(page, account, site, report) {
  const [profile, config, ledger] = await Promise.all([
    waitForRead(page, site, site.userPath).then(response => payload(response)),
    waitForRead(page, site, '/api/status').then(response => payload(response)),
    page.waitForResponse(response => matches(response, site, site.status), { timeout: 8000 })
      .then(response => payload(response)).catch(optionalUsage),
    navigate(page, site, site.path, 30000),
  ])
  const user = newApiProfile(site, profile, config)
  if (account && user.subject !== account.subject) throw new SiteError('当前登录身份与绑定账号不一致', 'login')
  report?.(user)
  return { ...user, ...freeggStatus(site, profile, ledger) }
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
  const values = { ...user, ...siteBalances(site, profile), dedicated: numberOf(profile.dedicated_balance) }
  if (report) report({ ...values, usage })
  return values
}

async function fillTodayUsage(page, site, usage, signal) {
  const date = usageDate()
  const fallback = await queryUsage(page, site, { start: date, end: date }, signal, false).catch(optionalUsage)
  signal.throwIfAborted()
  return fallback?.cost == null ? usage : {
    date, updated: Date.now(), source: fallback.source, cost: fallback.cost, requests: fallback.requests ?? usage?.requests ?? null,
    tokens: fallback.tokens ?? usage?.tokens ?? null, trend: usage?.trend ?? [],
  }
}

async function observe(page, account, site, report, signal, verifying = false) {
  if (site.adapter === 'new-api') return loadNewApi(page, account, site, report)
  let usage
  const reportDashboard = values => {
    usage = values.usage
    report(values)
  }
  const statusOnDashboard = site.path === '/dashboard'
  async function dashboard() {
    if (verifying) report(await loadDashboard(page, account, site))
    else await loadDashboard(page, account, site, reportDashboard)
  }
  if (!statusOnDashboard) await dashboard()
  const [response] = await Promise.all([
    waitForRead(page, site, site.status),
    statusOnDashboard
      ? dashboard()
      : navigate(page, site, site.path),
  ])
  if (response.status() === 404) throw new SiteError('官网暂未提供签到', 'inactive')
  const data = await payload(response)
  report(siteBalances(site, data))
  if (!verifying && usage?.cost == null) report({ usage: await fillTodayUsage(page, site, usage, signal) })
  return site.id === 'jarvisai' ? jarvisStatus(site, data, account) : describeStatus(site, data)
}

async function clickClaim(page, site) {
  const url = new URL(page.url())
  if (url.origin !== `https://${site.host}` || url.pathname.replace(/\/$/, '') !== site.path.replace(/\/$/, '')) {
    throw new SiteError('官网尚未进入签到页面，请重新登录', 'login')
  }
  const label = site.adapter === 'new-api' ? /^\s*(?:立即(?:签到|簽到)|check[ -]?in now)\s*$/i
    : /^\s*(?:立即(?:签到|簽到)|(?:签到|簽到)(?:[领領]|\s*$)|(?:daily\s+)?check[ -]?in\b|claim\b)/i
  const target = site.framePath ? page.frame({ url: frameUrl => frameUrl.origin === url.origin && frameUrl.pathname === site.framePath }) : page
  if (!target) throw new SiteError('未找到官网签到面板，请刷新状态')
  const button = target.locator(site.selector).filter({ hasText: label, visible: true })
  const [response] = await withAnnouncements(page, site, () => Promise.all([
    page.waitForResponse(item => matches(item, site, site.claim, 'POST') && (!site.framePath || item.frame() === target)),
    button.click({ timeout: 9000 }),
  ]))
  return payload(response, true)
}

export async function visit({
  directory, account, site, action, range, report, signal, browser = account?.browser, verifying, manualClose, onManual,
  networkArgs = [], credentials, onPrompt, beforeClaim,
}, launch = openBrowser, login = loginWindow) {
  const interactive = action === 'login'
  const isNewApi = site.adapter === 'new-api' || site.adapter === 'freegg-daily'
  if (action === 'usage' && site.rangeUsage === false) throw new SiteError('此渠道仅提供累计用量，请在看板刷新额度')
  signal.throwIfAborted()
  let loginEvidence
  if (interactive) {
    loginEvidence = await login(directory, site, browser, { signal, manualClose, onManual, networkArgs, credentials, onPrompt }, launch)
    signal.throwIfAborted()
    verifying?.()
  }
  // Automatic refresh only needs account data. Keep images available for interactive pages.
  const args = action === 'metrics' ? [...networkArgs, '--blink-settings=imagesEnabled=false'] : networkArgs
  const context = await launch(directory, browser, true, args)
  const close = () => context.close().catch(() => {})
  signal.addEventListener('abort', close, { once: true })
  let page
  try {
    signal.throwIfAborted()
    page = context.pages()[0] ?? await context.newPage()
    const timeout = isNewApi ? 30000 : 18000
    page.setDefaultTimeout(timeout)
    if (action === 'metrics') {
      if (site.id === 'anyrouter') return await loadNewApi(page, account, site, report, true)
      if (isNewApi) report(await loadNewApi(page, account, site, undefined, true))
      else {
        let usage
        await loadDashboard(page, account, site, values => {
          usage = values.usage
          report(values)
        })
        if (usage?.cost == null) report({ usage: await fillTodayUsage(page, site, usage, signal) })
      }
      return {}
    }
    if (interactive || site.adapter === 'freegg-daily') {
      const expected = loginEvidence ? { ...account, subject: loginEvidence } : account
      return isNewApi
        ? await loadNewApi(page, expected, site)
        : await loadDashboard(page, expected, site)
    }
    if (action === 'usage') {
      await loadDashboard(page, account, site)
      return await queryUsage(page, site, range, signal)
    }
    const before = await observe(page, account, site, report, signal, action === 'recheck')
    if (action !== 'claim' || before.state !== 'ready') return before
    beforeClaim?.()
    const receipt = await clickClaim(page, site)
    const verification = await context.newPage()
    verification.setDefaultTimeout(timeout)
    const result = await observe(verification, account, site, report, signal, true)
    const amount = isNewApi ? newApiReward(receipt, result.quotaUnit ?? before.quotaUnit)
      : numberOf(receipt.reward_amount ?? receipt.reward ?? receipt.amount)
    if (site.id === 'anyrouter' && ['ready', 'confirming'].includes(result.state)) {
      const pendingReward = amount > 0 && before.resetAt === result.resetAt && !receipt.already_checked_in ? amount : null
      return { ...result, state: 'confirming', pendingReward, message: '已提交签到，等待官网确认今日明细' }
    }
    if (result.state !== 'done') throw new SiteError('签到结果待确认，请刷新状态')
    if (site.id === 'jarvisai' && receipt.capped && !amount) {
      return { ...result, reward: 0, claimed: true, message: '签到额度已达上限，今日连签已记录' }
    }
    const reward = site.id === 'anyrouter' ? result.reward ?? amount : amount ?? result.reward
    return { ...result, reward, claimed: receipt.already_checked_in !== true }
  } catch (error) {
    if (signal.aborted) throw new SiteError('操作已取消', interactive ? 'login' : 'error')
    if (error instanceof SiteError) throw error
    checkProxyError(error)
    if (page && new URL(page.url()).pathname === (site.loginPath ?? '/login')) throw new SiteError('请重新登录官网', 'login')
    if (site.adapter === 'freegg-daily') throw new SiteError('FreeGG 使用日志页加载失败，请检查网络并刷新状态')
    if (isNewApi) throw new SiteError(`${site.name} 个人资料页加载或签到确认失败，请检查网络并刷新状态`)
    if (interactive) throw new SiteError('未能确认登录，请在官网完成验证后重试，也可在登录时选择手动关闭窗口模式', 'login')
    if (action === 'usage') throw new SiteError('官网用量页未能完成查询，请稍后重试')
    throw new SiteError('官网加载失败或签到入口已变化，请稍后刷新')
  } finally {
    signal.removeEventListener('abort', close)
    await close()
  }
}
