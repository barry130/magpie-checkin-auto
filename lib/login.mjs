import { identity, loginUrl, sitePayload, SiteError } from './sites.mjs'
import { checkProxyError } from './proxy.mjs'

export function browserCredentials({ username, password }) {
  if (username === undefined && password === undefined) return
  if ([username, password].some(value => typeof value !== 'string' || !value.trim()
    || value.length > 512 || /[\x00-\x1f\x7f]/.test(value))) {
    throw new SiteError('请填写有效的用户名或邮箱和密码')
  }
  return { username: username.trim(), password }
}

async function submitLogin(page, site, { credentials, signal, onPrompt, headless }) {
  const target = new URL(loginUrl(site))
  const form = await page.waitForSelector('form:visible:has(input[type="password"]:visible)', {
    strict: true, timeout: 15000,
  })
  // Keep the original document's form handle so redirects cannot retarget the fill.
  const username = await form.$('input:is([type="email"], [name="username"], [autocomplete="username"]):visible')
  const password = await form.$('input[type="password"]:visible')
  const submit = await form.$('button[type="submit"]:visible')
  if (!username || !password || !submit) return false
  const validForm = () => form.evaluate((element, expected) => {
    const button = expected.submit
    const action = button.getAttribute('formaction') || element.action
    return location.origin === expected.origin && location.pathname === expected.pathname
      && button.form === element && expected.username.form === element && expected.password.form === element
      && new URL(element.action).origin === expected.origin && new URL(action, document.baseURI).origin === expected.origin
      && !element.querySelector('[autocomplete="new-password"]')
      && /^(登录|登入|log in|login|sign in)$/i.test(button.innerText.replace(/\s+/g, ' ').trim())
  }, { origin: target.origin, pathname: target.pathname, username, password, submit })
  if (!await validForm()) return false
  if (!headless && (!await username.isEditable() || !await password.isEditable())) onPrompt?.()
  const timeout = headless ? 5000 : 90000
  signal.throwIfAborted()
  await username.fill(credentials.username, { timeout })
  signal.throwIfAborted()
  await password.fill(credentials.password, { timeout })
  signal.throwIfAborted()
  if (await username.inputValue() !== credentials.username || !await validForm()) return false
  if (!headless && !await submit.isEnabled()) return false
  await submit.click({ timeout: headless ? 8000 : 3000 })
  return true
}

export async function watchLoginWindow(context, site, options) {
  const { signal, onManual, credentials, headless, onPrompt } = options
  const origin = `https://${site.host}`
  const dashboard = url => url.origin === origin && url.pathname.replace(/\/$/, '') === (site.profilePath ?? '/dashboard')
  const first = context.pages()[0] ?? await context.newPage()
  signal.throwIfAborted()
  let finish
  const finished = new Promise(resolve => { finish = resolve })
  const stop = () => finish()
  let hintTimer
  let loginTimer

  function onNavigation(frame) {
    if (headless || frame.parentFrame() || !dashboard(new URL(frame.url()))) return
    clearTimeout(hintTimer)
    hintTimer = setTimeout(() => {
      if (!signal.aborted && !frame.isDetached() && dashboard(new URL(frame.url()))) onManual?.()
    }, 12000)
  }

  function onClose() {
    if (!context.pages().length) stop()
  }

  function watch(page) {
    page.on('framenavigated', onNavigation)
    page.on('close', onClose)
  }

  async function onResponse(response) {
    const url = new URL(response.url())
    if (url.origin !== origin || url.pathname !== (site.userPath ?? '/api/v1/auth/me')
      || response.request().method() !== 'GET' || !response.ok()) return
    try {
      const frame = response.frame()
      if (frame.parentFrame() || new URL(frame.url()).origin !== origin) return
      const user = identity(site, sitePayload(response.status(), await response.json()))
      await frame.waitForURL(dashboard, { waitUntil: 'commit', timeout: 8000 })
      if (!frame.isDetached() && dashboard(new URL(frame.url()))) {
        finish(user.subject)
      }
    } catch {
      return
    }
  }

  context.on('response', onResponse)
  context.on('page', watch)
  context.on('close', stop)
  context.pages().forEach(watch)
  signal.addEventListener('abort', stop, { once: true })
  try {
    const opened = first.goto(loginUrl(site), { waitUntil: 'commit' }).catch(error => {
      if (first.isClosed()) return
      checkProxyError(error)
      throw new SiteError('打开官网登录页失败，请检查网络后重试')
    })
    await Promise.race([opened, finished])
    if (credentials && !signal.aborted && !first.isClosed()) {
      if (headless) loginTimer = setTimeout(stop, 45000)
      const attempt = submitLogin(first, site, options).catch(() => false)
      const submitted = await Promise.race([attempt, finished])
      if (headless && submitted === false) throw new SiteError('未能提交登录表单，请在图形桌面打开官网完成登录和验证')
      if (!headless && !signal.aborted && !first.isClosed() && !dashboard(new URL(first.url()))) onPrompt?.()
    }
    const subject = await finished
    if (headless && !subject && !signal.aborted) throw new SiteError('未确认登录，请核对账号密码。官网需要验证时请在图形桌面登录')
    return subject
  } finally {
    clearTimeout(hintTimer)
    clearTimeout(loginTimer)
    signal.removeEventListener('abort', stop)
    context.off('response', onResponse)
    context.off('page', watch)
    context.off('close', stop)
    for (const page of context.pages()) {
      page.off('framenavigated', onNavigation)
      page.off('close', onClose)
    }
  }
}
