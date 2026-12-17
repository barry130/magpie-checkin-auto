import { describeStatus, identity, nextReset, numberOf, SiteError } from './sites.mjs'

function dollars(quota, unit) {
  const value = numberOf(quota)
  return value == null || !unit ? null : value / unit
}

export function beijingDate(now = Date.now()) {
  return new Date(now + 8 * 3600000).toISOString().slice(0, 10)
}

function freeggAllowanceDate(profile) {
  let setting = profile.setting
  if (typeof setting === 'string') {
    try {
      setting = JSON.parse(setting)
    } catch {
      return null
    }
  }
  const date = setting?.allowance_date
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null
}

export function freeggStatus(site, profile, ledger, now = Date.now()) {
  const today = beijingDate(now)
  const allowanceDate = freeggAllowanceDate(profile)
  let confirmed = allowanceDate === today
  let reward = null
  for (const entry of Array.isArray(ledger?.items) ? ledger.items : []) {
    if (entry?.type !== 1 || String(entry.user_id) !== String(profile.id)) continue
    const timestamp = numberOf(entry.created_at) * 1000
    if (timestamp <= 0 || timestamp > now || beijingDate(timestamp) !== today) continue
    let metadata = entry.other
    if (typeof metadata === 'string') {
      try {
        metadata = JSON.parse(metadata)
      } catch {
        metadata = null
      }
    }
    const parts = metadata?.content_parts
    const part = Array.isArray(parts) && parts.find(item => item?.key === 'Daily allowance {{quota}}')
    const content = typeof entry.content === 'string' ? entry.content.trim() : ''
    const raw = part ? part.params?.quota : /^Daily allowance\s+([＄$]\s*\d+(?:\.\d+)?)$/.exec(content)?.[1]
    if (typeof raw !== 'string') continue
    const amount = Number(/^[＄$]\s*(\d+(?:\.\d+)?)$/.exec(raw)?.[1])
    if (!Number.isFinite(amount) || amount <= 0) continue
    reward = amount
    confirmed = true
    break
  }
  return {
    state: confirmed ? 'done' : 'confirming', reward, resetAt: nextReset(site, null, now),
    message: !confirmed ? '已访问官网，等待确认今日额度' : reward == null ? '额度已到账，金额待同步' : '',
  }
}

export function newApiProfile(site, profile, config) {
  if (profile.id == null) throw new SiteError(`${site.name} 未返回用户 ID，请重新登录`, 'login')
  const rate = numberOf(config.quota_per_unit)
  const unit = rate > 0 ? rate : null
  const user = identity(site, { ...profile, username: profile.display_name || profile.username })
  return {
    ...user, balance: dollars(profile.quota, unit), totalCost: dollars(profile.used_quota, unit),
    totalRequests: numberOf(profile.request_count), quotaUnit: unit,
  }
}

export function newApiStatus(site, data, unit, now = Date.now()) {
  const stats = data.stats ?? data
  const today = beijingDate(now)
  const record = Array.isArray(stats.records) ? stats.records.find(item => item?.checkin_date === today) : null
  if (site.id === 'anyrouter' && data.enabled !== false && stats.checked_in_today !== Boolean(record)) {
    return {
      state: 'confirming', message: '官网签到状态与今日明细不一致，请稍后核对',
      reward: null, count: numberOf(stats.total_checkins), streak: null, resetAt: nextReset(site, null, now),
    }
  }
  const checked = record ? true : stats.checked_in_today
  return describeStatus(site, {
    enabled: data.enabled, checked_in_today: checked, total_count: stats.total_checkins,
    reward: checked ? dollars(record?.quota_awarded ?? stats.quota_awarded, unit) : null,
  }, now)
}

export function newApiReward(receipt, unit) {
  return dollars(receipt.quota_awarded ?? receipt.reward_quota, unit)
}
