import { createHash } from 'node:crypto'

const redeem = '/api/v1/redeem/checkin'
const custom = { path: '/checkin/', status: '/api/checkin/status', claim: '/api/checkin' }
const dailyCheckIn = {
  path: '/check-in', status: '/api/v1/check-in/status', claim: '/api/v1/check-in',
  checked: 'checked_in_today', amount: 'today_reward', unit: '$',
}
const newApi = {
  adapter: 'new-api', unit: '$', rangeUsage: false, emailOnly: false,
  path: '/profile', loginPath: '/sign-in', profilePath: '/profile', userPath: '/api/user/self',
  status: '/api/user/checkin', claim: '/api/user/checkin', selector: 'button',
  checked: 'checked_in_today', amount: 'reward',
}

export const sites = [
  {
    id: 'xingchi', name: '星驰', host: 'xingchiapi.com', unit: '额度', manualClose: true,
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
  { id: 'qingxiang', name: '轻享AI', host: 'gogo.aiqingxiang.xyz', ...dailyCheckIn, selector: 'button' },
  { id: 'anyrouter', name: 'AnyRouter', host: 'anyrouter.top', ...newApi },
  { id: 'wududu', name: 'dudu公益站', host: 'wududu.edu.kg', ...newApi },
  {
    id: 'freegg', name: 'FreeGG', host: 'freegg.app', adapter: 'freegg-daily', unit: '$', rangeUsage: false, emailOnly: false,
    path: '/usage-logs/common', profilePath: '/usage-logs/common', loginPath: '/sign-in',
    userPath: '/api/user/self', status: '/api/log/self',
  },
  {
    id: 'jarvisai', name: '贾维斯公益站', host: 'jarvisai.to', unit: '$', manualClose: true,
    path: '/custom/perks', framePath: '/perks/', status: '/perks/api/status', claim: '/perks/api/checkin',
    selector: 'button#cib', checked: 'done', amount: 'amount',
  },
  { id: 'agentrouter', name: 'AgentRouter', host: 'agentrouter.org', unit: '$', rangeUsage: false, emailOnly: false },
  {
    id: 'linxi', name: '林夕公益站', host: 'k40.shengqainbang.cn', ...dailyCheckIn,
    selector: '.card button.btn-primary',
  },
]

export function loginUrl(site) {
  return `https://${site.host}${site.loginPath ?? '/login'}?redirect=${site.profilePath ?? '/dashboard'}`
}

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

export class SiteAccessError extends SiteError {}

export class UnauthorizedError extends SiteAccessError {
  constructor(message = '官网返回 401，请重新登录') {
    super(message, 'login')
  }
}

export function checkAccess(status, challenge, code) {
  if (challenge || status === 403 || code === 403) throw new SiteAccessError('请打开官网完成验证后重试', 'login')
  if (status === 401 || code === 401) throw new UnauthorizedError()
  if (status === 429 || code === 429) throw new SiteAccessError('官网请求过于频繁，请稍后再试')
}

export function sitePayload(status, body, { claim, challenge } = {}) {
  const code = body?.code ?? status
  checkAccess(status, challenge, Number(code))
  if (claim && (status === 409 || code === 409 || body?.reason === 'CHECKIN_ALREADY_CLAIMED'
    || /already (?:checked in|claimed)|已签到|已领取/i.test(body?.message ?? ''))) {
    return { already_checked_in: true }
  }
  if (status < 200 || status >= 300 || !body || ![0, 200].includes(code) || body.success === false) {
    throw new SiteError(claim ? '官网未确认签到，请刷新状态' : '官网返回异常，请稍后刷新')
  }
  const data = body.data ?? body
  if (!data || typeof data !== 'object') throw new SiteError('无法识别官网返回的数据')
  return data
}

export function numberOf(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const amount = Number(value)
  return Number.isFinite(amount) ? amount : null
}

export function siteBalances(site, data) {
  const balance = numberOf(data.balance)
  if (balance == null) return {}
  if (site.id !== 'linxi') return { balance }
  const free = numberOf(data.free_balance)
  if (free == null) return {}
  return { balance: free + balance, pools: { free, paid: balance } }
}

export function identity(site, profile) {
  const email = typeof profile.email === 'string' ? profile.email.trim().toLowerCase() : ''
  const id = profile.id ?? profile.user_id ?? email
  const key = typeof id === 'string' || Number.isFinite(id) ? String(id).trim() : ''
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

export function describeStatus(site, data, now = Date.now()) {
  const reward = numberOf(data[site.amount])
  const resetAt = nextReset(site, data.next_claim_at ?? data.next_reset_at, now)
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
  if (site.id === 'linxi' && data.turnstile_required) {
    return { ...result, state: 'inactive', message: '请在官网签到页完成验证和签到后刷新' }
  }
  return { ...result, state: 'ready', message: '' }
}

export function jarvisStatus(site, data, account) {
  if (!data.user?.id || identity(site, data.user).subject !== account.subject) {
    throw new SiteError('福利页身份与绑定账号不一致，请重新登录', 'login')
  }
  if (data.user.banned) throw new SiteError('官网已停用该账号，请查看福利页', 'inactive')
  const checkin = data.checkin
  if (typeof checkin?.done !== 'boolean') throw new SiteError('福利页未返回可识别的签到状态')
  const status = describeStatus(site, checkin)
  if (checkin.done) status.reward = account.state === 'done' && account.resetAt === status.resetAt ? account.reward ?? null : null
  return status
}
