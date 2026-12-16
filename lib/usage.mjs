import { numberOf, SiteError } from './sites.mjs'

export function usageDate(now = Date.now()) {
  const date = new Date(now)
  return new Date(now - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

export function usageHistory(account, values, now) {
  const today = usageDate(now)
  const first = new Date(Date.parse(today) - 6 * 86400000).toISOString().slice(0, 10)
  const history = new Map()
  function remember(row) {
    if (row?.date >= first && row.date <= today && Number.isFinite(row.cost)) {
      const { date, cost, requests, tokens, estimated } = row
      history.set(date, { date, cost, requests, tokens, estimated })
    }
  }
  for (const row of account.dailyCosts ?? account.usage?.trend ?? []) remember(row)
  remember(account.usage)
  for (const row of values.usage?.trend ?? []) remember(row)
  remember(values.usage)
  if (Number.isFinite(values.totalCost) && Number.isFinite(account.totalCost) && account.costSampleAt) {
    const previous = usageDate(account.costSampleAt)
    const delta = values.totalCost - account.totalCost
    if (previous >= first && previous <= today && delta >= 0) {
      remember({ date: today, cost: (history.get(today)?.cost ?? 0) + delta, estimated: true })
    }
  }
  return [...history.values()].sort((left, right) => left.date.localeCompare(right.date))
}

export function usageRange({ start, end }) {
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
  if (!valid(start) || !valid(end) || start > end || end > usageDate()) {
    throw new SiteError('请检查起止日期，结束日期不能晚于今天')
  }
  return { start, end }
}

export function usageReport(stats, breakdown) {
  const cost = numberOf(stats?.total_actual_cost)
  if (cost == null) throw new SiteError('官网未返回该时间段的实际费用，请稍后再查')
  const models = Array.isArray(breakdown?.models) ? breakdown.models.flatMap(row => {
    if (typeof row?.model !== 'string' || !row.model.trim()) return []
    return [{
      name: row.model.slice(0, 128), cost: numberOf(row.actual_cost),
      requests: numberOf(row.requests), tokens: numberOf(row.total_tokens),
    }]
  }).sort((first, second) => (second.cost ?? -1) - (first.cost ?? -1)) : []
  return { cost, requests: numberOf(stats.total_requests), tokens: numberOf(stats.total_tokens), models }
}

function dailyRows(data) {
  if (!Array.isArray(data?.trend)) return []
  return data.trend.flatMap(row => {
    const date = String(row?.date ?? '').slice(0, 10)
    const cost = numberOf(row?.actual_cost)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || cost == null) return []
    return [{ date, cost, requests: numberOf(row.requests), tokens: numberOf(row.total_tokens) }]
  }).sort((first, second) => first.date.localeCompare(second.date)).slice(-7)
}

export function usageSummary(stats, daily, date) {
  const trend = dailyRows(daily)
  const current = trend.find(row => row.date === date)
  const cost = numberOf(stats?.today_actual_cost) ?? current?.cost ?? null
  const requests = numberOf(stats?.today_requests) ?? current?.requests ?? null
  const tokens = numberOf(stats?.today_tokens) ?? current?.tokens ?? null
  if (cost == null && requests == null && tokens == null && !trend.length) return null
  return { date, cost, requests, tokens, trend, source: 'dashboard', updated: Date.now() }
}
