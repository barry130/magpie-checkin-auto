import { identity, nextReset, numberOf, SiteError } from './sites.mjs'
import { newApiProfile } from './new-api.mjs'

const hosts = ['agentrouter.org', 'ps.air-outer.com']

export function agentLogin(input, previous) {
  const host = previous?.host ?? input.host
  const username = typeof input.username === 'string' ? input.username.trim() : ''
  const password = input.password
  const token = typeof input.accessToken === 'string' ? input.accessToken.trim() : ''
  if (!hosts.includes(host)) throw new SiteError('请选择 AgentRouter 站点')
  if (!username || typeof password !== 'string' || !password.trim() || [username, password, token].some(value =>
    value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) || /\s/.test(token)) {
    throw new SiteError('请检查 AgentRouter 账号、密码和可选的系统访问令牌')
  }
  return { host, username, password, token }
}

async function vault(profile, operation) {
  try {
    const { Entry } = await import('@napi-rs/keyring')
    const entry = new Entry('magpie-checkin-auto.agentrouter', profile, { linux: { store: 'secret-service' } })
    return operation(entry)
  } catch {
    throw new SiteError('无法使用系统凭据库，请检查凭据库是否可用并重新登录', 'login')
  }
}

export const agentStore = {
  save: (profile, credentials) => vault(profile, entry => entry.setPassword(JSON.stringify(credentials))),
  remove: profile => vault(profile, entry => entry.deletePassword()),
  get: profile => vault(profile, entry => JSON.parse(entry.getPassword())),
}

function userId(data) {
  if (data?.require_2fa) throw new SiteError('AgentRouter 要求二次验证，请在官网确认', 'login')
  const id = String(data?.id ?? '')
  if (!/^[1-9]\d*$/.test(id)) throw new SiteError('AgentRouter 未返回有效账号身份', 'login')
  return id
}

async function readAccount(response) {
  const status = response.status()
  if (status === 429) throw new SiteError('AgentRouter 请求过于频繁，请稍后再试')
  if ([401, 403].includes(status) || response.headers()['content-type']?.includes('text/html')) {
    throw new SiteError('AgentRouter 拒绝登录或要求验证，请在官网确认后重新登录', 'login')
  }
  if (!response.ok()) throw new SiteError('AgentRouter 服务暂时不可用，请稍后再试')
  const body = await response.json().catch(() => null)
  if (body?.success === false) throw new SiteError('AgentRouter 拒绝请求，请核对登录信息', 'login')
  if (body?.success !== true || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
    throw new SiteError('AgentRouter 返回异常，未能确认结果')
  }
  return body.data
}

async function balance(client, site, id, token) {
  const headers = { 'New-Api-User': id }
  if (token) headers.Authorization = token
  const profile = await readAccount(await client.get('/api/user/self', { headers, maxRedirects: 0, timeout: 8000 }))
  if (userId(profile) !== id) throw new SiteError('AgentRouter 余额账号与登录账号不一致')
  if (numberOf(profile.quota) == null || Number(profile.quota) < 0) throw new SiteError('AgentRouter 未返回有效余额')
  const { balance, totalCost, totalRequests } = newApiProfile(site, profile, { quota_per_unit: 500000 })
  return { balance, totalCost, totalRequests }
}

async function openClient(options) {
  const { request } = await import('playwright-core')
  return request.newContext(options)
}

export async function agentVisit({ site, account, action, credentials, proxy, signal, saveState }, create = openClient) {
  signal.throwIfAborted()
  if (!credentials || !hosts.includes(credentials.host) || (account && (credentials.host !== account.host
    || credentials.subject !== account.subject || identity(site, { id: credentials.id }).subject !== account.subject))) {
    throw new SiteError('AgentRouter 绑定信息不可用，请重新登录', 'login')
  }
  const { host, username, password, token } = credentials
  const storageState = action === 'refresh' && !token ? credentials.storageState : undefined
  if (action === 'refresh' && !token && !storageState?.cookies?.length) {
    throw new SiteError('请先登录签到，再刷新余额和用量', 'login')
  }
  let client
  try {
    client = await create({ baseURL: `https://${host}`, proxy: proxy ? { server: proxy } : undefined, timeout: 30000, storageState })
    const stop = () => { void client.dispose().catch(() => {}) }
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      if (action === 'refresh') {
        const metrics = await balance(client, site, credentials.id, token)
        if (storageState && saveState) {
          const current = await client.storageState()
          if (JSON.stringify(current) !== JSON.stringify(storageState)) await saveState(current)
        }
        return metrics
      }
      if (action !== 'login' && action !== 'claim') throw new SiteError('AgentRouter 不支持此操作')
      const data = await readAccount(await client.post('/api/user/login', {
        data: { username, password }, maxRedirects: 0,
      }))
      const id = userId(data)
      const user = identity(site, { id, username })
      if (account && account.subject !== user.subject) throw new SiteError('AgentRouter 登录账号与绑定不一致', 'login')
      const claimed = data.checked_in === true
      const state = claimed ? 'done' : data.checked_in === false ? 'unchanged' : 'confirming'
      const result = {
        ...user, host, state, claimed, reward: null, resetAt: nextReset(site),
        message: claimed ? '官网已确认签到，金额以账单为准' : state === 'unchanged'
          ? '登录成功，本次未新增签到额度' : '登录成功，官网未返回有效签到标记',
      }
      if (action === 'login') result.loginId = id
      try {
        Object.assign(result, await balance(client, site, id, token))
      } catch {
        result.message += '，余额未更新'
      }
      signal.throwIfAborted()
      result.canRefresh = !!token
      if (!token && saveState) {
        try {
          const current = await client.storageState()
          if (current.cookies.length) {
            await saveState(current)
            result.canRefresh = true
          } else result.refreshError = '官网未提供可用的登录状态，请重新登录后刷新余额和用量'
        } catch {
          result.canRefresh = false
          result.refreshError = '登录状态保存失败，请重新登录后刷新余额和用量'
        }
      }
      return result
    } finally {
      signal.removeEventListener('abort', stop)
    }
  } catch (error) {
    if (signal.aborted) throw new SiteError('操作已取消')
    if (error instanceof SiteError) throw error
    throw new SiteError('AgentRouter 请求失败，请检查网络和代理设置')
  } finally {
    await client?.dispose().catch(() => {})
  }
}
