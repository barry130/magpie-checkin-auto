import { nextReset, siteFor, SiteError } from './sites.mjs'

const day = 86400000
const beijing = 8 * 3600000

export function settings(site, input = {}, previous = {}) {
  const time = input.time ?? previous.time ?? (site.resetHour === 12 ? '12:05' : '00:05')
  const retryMinutes = input.retryMinutes ?? previous.retryMinutes ?? 30
  const maxRetries = input.maxRetries ?? previous.maxRetries ?? 3
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new SiteError('请填写有效的签到时间')
  if (!Number.isInteger(retryMinutes) || retryMinutes < 1 || retryMinutes > 1440) throw new SiteError('重试间隔应为 1 至 1440 分钟的整数')
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) throw new SiteError('最多重试次数应为 0 至 10 的整数')
  return { time, retryMinutes, maxRetries }
}

function slot(start, time) {
  const [hour, minute] = time.split(':').map(Number)
  const target = Math.floor((start + beijing) / day) * day - beijing + (hour * 60 + minute) * 60000
  return target < start ? target + day : target
}

export function roundEnd(account, now) {
  if (account.resetAt > now) return account.resetAt
  return nextReset(siteFor(account.siteId), null, now)
}

export function plan(account, now = Date.now()) {
  if (!account.auto || account.state === 'login') return { nextRun: null }
  const end = roundEnd(account, now)
  const next = slot(end, account.time)
  const scheduled = slot(end - day, account.time)
  if (account.sync?.until > now) {
    const syncAt = Math.max(scheduled, account.sync.at + account.retryMinutes * 60000)
    if (account.sync.count >= account.maxRetries || syncAt >= end) return { nextRun: next, exhausted: true }
    return { nextRun: syncAt, syncAttempt: account.sync.count + 1 }
  }
  const verifying = account.siteId === 'anyrouter' && account.state === 'confirming'
  if (!verifying && ['done', 'confirming', 'unchanged', 'inactive'].includes(account.state) && account.resetAt > now) return { nextRun: next }
  const failure = account.failure
  if (failure?.until > now && failure.at >= end - day) {
    // Reserve the last attempt for a later check if the date and flag still disagree overnight.
    const lastCheck = verifying && failure.count === account.maxRetries ? slot(end - day, '08:05') : 0
    const retryAt = Math.max(scheduled, failure.at + account.retryMinutes * 60000, lastCheck)
    if (failure.count > account.maxRetries || retryAt >= end) return { nextRun: next, exhausted: true }
    return { nextRun: retryAt, retry: failure.count }
  }
  return { nextRun: scheduled }
}
