import { identity, loginUrl, sitePayload, SiteError } from './sites.mjs'
import { checkProxyError } from './proxy.mjs'

export async function watchLoginWindow(context, site, { signal, onManual }) {
  const origin = `https://${site.host}`
  const dashboard = url => url.origin === origin && url.pathname.replace(/\/$/, '') === (site.profilePath ?? '/dashboard')
  const first = context.pages()[0] ?? await context.newPage()
  signal.throwIfAborted()
  let finish
  const finished = new Promise(resolve => { finish = resolve })
  const stop = () => finish()
  let hintTimer

  function onNavigation(frame) {
    if (frame.parentFrame() || !dashboard(new URL(frame.url()))) return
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
    return await finished
  } finally {
    clearTimeout(hintTimer)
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
