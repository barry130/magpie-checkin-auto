import { createHash } from 'node:crypto'

const redeem = '/api/v1/redeem/checkin'
const custom = { path: '/checkin/', status: '/api/checkin/status', claim: '/api/checkin' }

export const sites = [
  {
    id: 'xingchi', name: '星驰', host: 'xingchiapi.com', unit: '额度',
    path: '/dashboard', status: '/api/v1/user/checkin', claim: '/api/v1/user/checkin',
    selector: 'button.btn.btn-primary.w-full.shrink-0',
    checked: 'claimed_today', amount: 'amount',
  },
  {
    id: 'chatflowsai', name: 'ChatflowsAI', host: 'ai.chatflowsai.com', unit: '额度',
    ...custom, selector: 'button#btn', checked: 'checked_in', amount: 'amount', resetHour: 12,
  },
  {
    id: 'omniai', name: 'OmniAI', host: 'sub.omniai.cc', unit: '$',
    ...custom, selector: 'button#claim', checked: 'checked_in', amount: 'amount',
  },
  {
    id: 'apifuli', name: 'Apifuli', host: 'apifuli.com', unit: '¥',
    path: '/checkin', status: redeem, claim: redeem,
    selector: 'section button', checked: 'checked_in', amount: 'reward',
  },
  {
    id: 'apikey-casa', name: 'Apikey Casa', host: 'apikey.casa', unit: '$',
    path: '/redeem', status: redeem, claim: redeem,
    selector: 'button.btn-primary', checked: 'checked_in', amount: 'reward',
  },
  {
    id: 'qingxiang', name: '轻享AI', host: 'gogo.aiqingxiang.xyz', unit: '$',
    path: '/check-in', status: '/api/v1/check-in/status', claim: '/api/v1/check-in',
    selector: 'button', checked: 'checked_in_today', amount: 'today_reward',
  },
]

export function siteFor(id) {
  const site = sites.find(item => item.id === id)
  if (!site) throw new SiteError('渠道不存在')
  return site
}

export class SiteError extends Error {
  constructor(message, state = 'error') {
    super(message)
    this.state = state
  }
}

export function numberOf(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const amount = Number(value)
  return Number.isFinite(amount) ? amount : null
}

export function identity(site, profile) {
  const email = String(profile.email || '').trim().toLowerCase()
  const key = String(profile.id ?? profile.user_id ?? email).trim()
  if (!key) throw new SiteError('官网未返回账号身份，请重新登录', 'login')
  const subject = createHash('sha256').update(`${site.id}:${key}`).digest('hex')
  const display = email || profile.username || `用户 ${key}`
  return { subject, display: String(display).slice(0, 96) }
}

export function nextReset(site, value, now = Date.now()) {
  const timestamp = numberOf(value)
  const remote = timestamp == null ? Date.parse(value) : timestamp < 1e12 ? timestamp * 1000 : timestamp
  if (remote > now && remote < now + 36 * 3600000) return remote
  const offset = (8 - (site.resetHour ?? 0)) * 3600000
  return (Math.floor((now + offset) / 86400000) + 1) * 86400000 - offset
}

export function describeStatus(site, data) {
  const reward = numberOf(data[site.amount])
  const resetAt = nextReset(site, data.next_claim_at ?? data.next_reset_at)
  const streak = numberOf(data.streak ?? data.consecutive_days ?? data.current_streak)
  const count = numberOf(data.total_count ?? data.total_check_in_days)
  const result = { reward, resetAt, streak, count }
  if (data.enabled === false || (site.id === 'apikey-casa' && reward === 0)) {
    return { ...result, state: 'inactive', message: '站点暂未开启签到' }
  }
  if (data[site.checked] === true || (data.can_checkin === false && data.checked_in_at)) {
    return { ...result, state: 'done', message: '' }
  }
  if (site.status === custom.status && data.can_checkin === false) {
    return { ...result, state: 'inactive', message: '当前时段暂不可签' }
  }
  const eligible = site.status === custom.status ? data.can_checkin === true : data[site.checked] === false
  if (!eligible) throw new SiteError('官网未返回可识别的签到状态')
  return { ...result, state: 'ready', message: '' }
}
