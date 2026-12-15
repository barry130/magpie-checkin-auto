import { numberOf } from './sites.mjs'

export function usageDate(now = Date.now()) {
  const date = new Date(now)
  return new Date(now - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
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

export function usageSummary(stats, daily, date, today) {
  const trend = dailyRows(daily)
  const current = trend.find(row => row.date === date)
  const cost = numberOf(stats?.today_actual_cost) ?? numberOf(today?.total_actual_cost) ?? current?.cost ?? null
  const requests = numberOf(stats?.today_requests) ?? numberOf(today?.total_requests) ?? current?.requests ?? null
  const tokens = numberOf(stats?.today_tokens) ?? numberOf(today?.total_tokens) ?? current?.tokens ?? null
  if (cost == null && requests == null && tokens == null && !trend.length) return null
  return { date, cost, requests, tokens, trend, updated: Date.now() }
}
