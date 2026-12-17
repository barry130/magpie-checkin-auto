import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { visit } from './browser.mjs'
import { agentLogin, agentStore, agentVisit } from './agentrouter.mjs'
import { browserCredentials } from './login.mjs'
import { beijingDate } from './new-api.mjs'
import { proxyAddress, proxyArgs, proxyServer, proxySettings } from './proxy.mjs'
import { siteFor, sites, SiteError } from './sites.mjs'
import { plan, roundEnd, settings } from './schedule.mjs'
import { usageDate, usageHistory, usageRange } from './usage.mjs'

const historyLimit = 500
const balanceLimit = 200
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const siteIds = sites.map(site => site.id)

function siteOrder(ids = []) {
  if (!Array.isArray(ids) || ids.some(id => !siteIds.includes(id)) || new Set(ids).size !== ids.length) {
    throw new SiteError('渠道顺序无效，请检查配置')
  }
  return [...ids, ...siteIds.filter(id => !ids.includes(id))]
}

function accountSettings(item) {
  if (!item || typeof item.subject !== 'string' || !/^[a-f0-9]{64}$/.test(item.subject)
    || typeof item.display !== 'string' || !item.display || item.display.length > 96
    || typeof item.auto !== 'boolean' || typeof item.pauseRefresh !== 'boolean') throw new SiteError('账号配置无效')
  const site = siteFor(item.siteId)
  const host = site.id === 'agentrouter' && item.host === 'ps.air-outer.com' ? item.host : site.host
  return { siteId: site.id, host, subject: item.subject, display: item.display, alias: labelOf(item.alias),
    auto: item.auto, pauseRefresh: item.pauseRefresh, ...settings(site, item) }
}

function labelOf(value) {
  if (typeof value !== 'string' || value.trim().length > 36) throw new SiteError('备注最多 36 个字符')
  return value.trim()
}

function messageOf(error) {
  return error instanceof SiteError ? error.message : '操作失败，请检查浏览器及本地数据目录'
}

function expired(account, now = Date.now()) {
  return ['ready', 'done', 'confirming', 'unchanged', 'inactive'].includes(account.state) && account.resetAt <= now
}

function refreshInterval(value) {
  if (!Number.isInteger(value) || value < 0 || value > 1440) throw new SiteError('刷新间隔应为 0 至 1440 分钟的整数')
  return value
}

function balanceMetrics(account, values, source, now) {
  const metrics = {}
  // Ignore floating-point noise when combining pools or converting quota to currency.
  const normalize = value => Number(value.toFixed(8))
  let before = Number.isFinite(account.balance) ? normalize(account.balance) : null
  const changes = []
  function sample(balance, at, trigger) {
    if (!Number.isFinite(balance)) return
    const after = normalize(balance)
    if (before != null && before !== after) changes.unshift({ at, before, after, source: trigger })
    metrics.balance = balance
    before = after
  }
  // A claim can expose both earlier spending and a subsequent credit in one task.
  if (values.beforeClaim) sample(values.beforeClaim.balance, values.beforeClaim.at, 'beforeClaim')
  sample(values.balance, now, source)
  if (changes.length) metrics.balanceChanges = changes.concat(account.balanceChanges ?? []).slice(0, balanceLimit)
  if ('balance' in values && metrics.balance == null) metrics.balance = account.balance
  return metrics
}

function updatedMetrics(account, values, source, now = Date.now()) {
  const metrics = {}
  for (const field of ['pools', 'dedicated', 'totalCost', 'totalRequests']) {
    if (values[field] != null) metrics[field] = values[field]
  }
  const usage = values.usage
  if (usage?.cost != null) {
    const previous = account.usage
    metrics.usage = { ...usage, trend: usage.trend?.length ? usage.trend : previous?.trend ?? [] }
  }
  if (Number.isFinite(values.balance) || metrics.totalCost != null || metrics.usage) metrics.refreshedAt = now
  if (metrics.totalCost != null) metrics.costSampleAt = now
  if (metrics.totalCost != null || usage) metrics.dailyCosts = usageHistory(account, values, now)
  if (metrics.usage && account.weeklyCost?.end === usage.date && metrics.dailyCosts.length === 7) metrics.weeklyCost = null
  return { ...metrics, ...balanceMetrics(account, values, source, now) }
}

export class Accounts {
  constructor(root, run = visit, store = agentStore, agent = agentVisit) {
    this.run = run
    this.store = store
    this.agent = agent
    this.profiles = resolve(root, 'profiles')
    this.file = join(root, 'accounts.json')
    const saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : []
    this.accounts = Array.isArray(saved) ? saved : saved.accounts
    this.siteOrder = siteOrder(saved.siteOrder)
    this.records = saved.records ?? []
    this.recordsVersion = randomUUID()
    this.balanceVersion = randomUUID()
    this.globalProxy = saved.globalProxy ? proxyAddress(saved.globalProxy) : ''
    this.refreshMinutes = refreshInterval(saved.refreshMinutes ?? 0)
    this.refreshFrom = saved.refreshFrom ?? 0
    if (!Array.isArray(this.accounts) || !Array.isArray(this.records)) throw new Error('账号数据格式错误')
    for (const account of this.accounts) {
      Object.assign(account, settings(siteFor(account.siteId), account))
      account.proxy = proxySettings(account.proxy)
      // Older versions could cache an unverified flag as today's completed check-in.
      if (account.siteId === 'anyrouter' && account.state === 'done' && !account.claimed && account.reward == null) {
        account.state = 'pending'
      }
      delete account.nextRun
      this.directory(account.profile)
      if (!idPattern.test(account.id) || !account.subject) throw new Error('账号信息不完整')
    }
    this.tasks = new Map()
    this.refreshQueue = new Set()
    this.usageReports = new Map()
    this.revision = 0
    this.login = null
    this.notice = ''
    this.stopped = false
    this.onScheduleChange = null
    mkdirSync(this.profiles, { recursive: true, mode: 0o700 })
  }

  directory(profile) {
    const folder = resolve(this.profiles, profile)
    if (!idPattern.test(profile) || dirname(folder) !== this.profiles) throw new Error('浏览器目录无效')
    return folder
  }

  async discard(profile) {
    if (!profile || this.accounts.some(account => account.profile === profile)) return
    try {
      await rm(this.directory(profile), { recursive: true, force: true, maxRetries: 3 })
    } catch {
      this.notice = '浏览器目录仍在使用，清理失败，请关闭登录窗口'
    }
  }

  save(accounts, records = this.records, globalProxy = this.globalProxy, refreshMinutes = this.refreshMinutes, order = this.siteOrder) {
    const temp = `${this.file}.tmp`
    const refreshFrom = refreshMinutes === this.refreshMinutes ? this.refreshFrom : Date.now()
    writeFileSync(temp, JSON.stringify({ accounts, records, globalProxy, refreshMinutes, refreshFrom, siteOrder: order }), { mode: 0o600 })
    renameSync(temp, this.file)
    this.refreshMinutes = refreshMinutes
    this.siteOrder = order
    this.refreshFrom = refreshFrom
    this.globalProxy = globalProxy
    if (accounts.length !== this.accounts.length || accounts.some((item, index) => item.balanceChanges !== this.accounts[index].balanceChanges)) {
      this.balanceVersion = randomUUID()
    }
    this.accounts = accounts
    if (this.records !== records) this.recordsVersion = randomUUID()
    this.records = records
    this.revision++
    this.onScheduleChange?.()
  }

  update(id, changes, record) {
    const records = record ? [record, ...this.records].slice(0, historyLimit) : this.records
    this.save(this.accounts.map(account => account.id === id ? { ...account, ...changes } : account), records)
  }

  account(id) {
    const account = this.accounts.find(item => item.id === id)
    if (!account) throw new SiteError('账号不存在，请刷新页面')
    return account
  }

  busy(id) {
    if (this.login?.id === id) return 'login'
    const task = this.tasks.get(id)
    if (!task) return ''
    if (!task.running) return 'queued'
    return task.action === 'metrics' ? 'refresh' : task.action
  }

  version(now) {
    const [running] = this.tasks.keys()
    const expiredCount = this.accounts.reduce((count, item) => count + Number(item.resetAt <= now), 0)
    return JSON.stringify([this.revision, this.tasks.size, running, this.login?.siteId, this.login?.id,
      this.login?.phase, this.notice, usageDate(now), beijingDate(now), beijingDate(now - 12 * 3600000), expiredCount])
  }

  snapshot(previousVersion, knownRecordsVersion, knownBalanceVersion) {
    const now = Date.now()
    const version = this.version(now)
    const loadBalances = knownBalanceVersion !== undefined && knownBalanceVersion !== this.balanceVersion
    if (!loadBalances && previousVersion === version && (knownRecordsVersion === undefined || knownRecordsVersion === this.recordsVersion)) return null
    const accounts = this.accounts.map(({ profile, subject, balanceChanges, ...account }) => ({
      ...account,
      ...plan(account, now),
      nextRefresh: this.refreshAt(account, now),
      usageReport: this.usageReports.get(account.id),
      state: expired(account, now) ? 'pending' : account.state,
      busy: this.busy(account.id),
    }))
    const login = this.login && { siteId: this.login.siteId, phase: this.login.phase, id: this.login.id }
    const channels = this.siteOrder.map(siteFor).map(site => {
      const { id, name, host, unit, profilePath, emailOnly = true, manualClose = false, rangeUsage = true } = site
      return { id, name, host, unit, profilePath, emailOnly, manualClose, rangeUsage, defaults: settings(site) }
    })
    return {
      version, sites: channels, accounts, login, globalProxy: this.globalProxy, notice: this.notice, historyLimit,
      recordsVersion: this.recordsVersion, records: knownRecordsVersion === this.recordsVersion ? undefined : this.records,
      balanceLimit, balanceVersion: this.balanceVersion,
      balanceChanges: loadBalances ? this.accounts.flatMap(item => (item.balanceChanges ?? [])
        .map(change => ({ ...change, accountId: item.id }))).sort((a, b) => b.at - a.at) : undefined,
      refreshMinutes: this.refreshMinutes, usageDate: usageDate(now), usageZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }
  }

  exportConfig() {
    return { format: 'magpie-checkin-config-v1', siteOrder: this.siteOrder, refreshMinutes: this.refreshMinutes,
      accounts: this.accounts.map(item => accountSettings({ ...item, alias: item.alias ?? '', pauseRefresh: !!item.pauseRefresh })) }
  }

  importConfig(config) {
    if (config?.format !== 'magpie-checkin-config-v1' || !Array.isArray(config.accounts) || !Array.isArray(config.siteOrder)) {
      throw new SiteError('请选择本插件导出的配置文件')
    }
    const order = siteOrder(config.siteOrder)
    const minutes = refreshInterval(config.refreshMinutes)
    const known = new Set(this.accounts.map(item => item.subject))
    const additions = []
    for (const entry of config.accounts) {
      const item = accountSettings(entry)
      if (known.has(item.subject)) continue
      known.add(item.subject)
      additions.push({ ...item, id: randomUUID(), profile: randomUUID(), proxy: { mode: 'global' }, browser: 'auto',
        state: 'login', unbound: true, updated: Date.now(), message: '配置已导入，请在此设备登录原账号' })
    }
    const empty = !this.accounts.length
    if (empty || additions.length) {
      this.save([...this.accounts, ...additions], this.records, this.globalProxy, empty ? minutes : this.refreshMinutes, empty ? order : this.siteOrder)
    }
    this.notice = `已导入 ${additions.length} 个账号，跳过 ${config.accounts.length - additions.length} 个重复账号。${additions.length ? '请在「账号与健康」完成登录。' : ''}`
  }

  command(input) {
    if (!input || typeof input !== 'object' || this.stopped) throw new SiteError('请求无效')
    const { action, id, siteId } = input
    if (action === 'dismiss') this.notice = ''
    else if (action === 'import-config') {
      if (this.login) throw new SiteError('请先完成当前登录')
      this.importConfig(input.config)
    } else if (action === 'reorder') {
      const order = siteOrder(input.sites)
      const ids = input.ids
      const accounts = new Map(this.accounts.map(item => [item.id, item]))
      if (!Array.isArray(ids) || ids.length !== accounts.size || new Set(ids).size !== accounts.size || ids.some(key => !accounts.has(key))) {
        throw new SiteError('账号列表已变化，请重新打开排序面板')
      }
      this.save(ids.map(key => accounts.get(key)), this.records, this.globalProxy, this.refreshMinutes, order)
    } else if (action === 'set-refresh') {
      this.save(this.accounts, this.records, this.globalProxy, refreshInterval(input.minutes))
      this.refreshQueue.clear()
      this.onScheduleChange?.()
    } else if (action === 'set-global-proxy') {
      const server = input.server === '' ? '' : proxyAddress(input.server)
      this.save(this.accounts, this.records, server)
    } else if (action === 'cancel') {
      if (this.login) this.login.phase = 'cancelled'
      this.login?.controller.abort()
    } else if (action === 'login') {
      if (this.login) throw new SiteError('请先完成当前登录')
      if (input.manualClose !== undefined && typeof input.manualClose !== 'boolean') throw new SiteError('窗口模式无效')
      const previous = id ? this.account(id) : null
      if (previous && this.busy(id)) throw new SiteError('账号正在执行任务')
      const site = siteFor(previous?.siteId ?? siteId)
      const alias = previous?.alias ?? labelOf(input.alias)
      const browser = input.browser ?? previous?.browser ?? 'auto'
      if (!['auto', 'chrome', 'edge'].includes(browser)) throw new SiteError('浏览器选项无效')
      const schedule = settings(site, input, previous ?? {})
      const proxy = proxySettings(input.proxy ?? previous?.proxy)
      const credentials = site.id === 'agentrouter' ? undefined : browserCredentials(input)
      this.login = { siteId: site.id, alias, id: previous?.id, browser, proxy, phase: 'waiting', controller: new AbortController() }
      this.notice = ''
      if (site.id === 'agentrouter') {
        this.login.phase = 'verifying'
        void this.bindAgent(site, previous, input, schedule)
      } else {
        if (credentials) this.login.phase = 'submitting'
        const manualClose = !credentials && (input.manualClose ?? site.manualClose ?? false)
        void this.bind(site, previous, input.auto === true, schedule, { manualClose, credentials })
      }
    } else if (action === 'claim' || action === 'refresh' || action === 'usage') {
      if (siteId) siteFor(siteId)
      let targets = id ? [this.account(id)] : this.accounts.filter(item => !siteId || item.siteId === siteId)
      if (input.ids !== undefined) {
        if (id || !Array.isArray(input.ids) || !input.ids.length) throw new SiteError('请先选择账号')
        const selected = new Set(input.ids)
        targets = targets.filter(item => selected.has(item.id))
        if (targets.length !== selected.size) throw new SiteError('账号列表已变化，请刷新后重试')
      }
      const range = action === 'usage' ? usageRange(input) : undefined
      if (range) {
        targets = targets.filter(item => siteFor(item.siteId).rangeUsage !== false)
        if (!targets.length) throw new SiteError('此渠道仅提供累计用量，请在看板刷新额度')
      }
      if (range && targets.some(item => this.busy(item.id))) throw new SiteError('请等待所选账号的任务结束后再查询')
      for (const item of targets) this.enqueue(item, action, { range })
    } else {
      const item = this.account(id)
      if (this.busy(id)) throw new SiteError('请等待账号任务结束')
      if (action === 'recheck') {
        if (item.state !== 'login' || item.unbound || siteFor(item.siteId).rangeUsage === false) {
          throw new SiteError('此账号不支持复核登录，请在官网重新登录')
        }
        this.enqueue(item, action)
      } else if (action === 'remove') {
        this.save(this.accounts.filter(account => account.id !== id), this.records.filter(record => record.accountId !== id))
        this.usageReports.delete(id)
        this.refreshQueue.delete(id)
        if (item.siteId === 'agentrouter') void this.removeAgentSecret(item.profile)
        else void this.discard(item.profile)
      } else if (action === 'edit') {
        if (input.auto !== undefined && typeof input.auto !== 'boolean') throw new SiteError('自动签到选项无效')
        if (input.pauseRefresh !== undefined && typeof input.pauseRefresh !== 'boolean') throw new SiteError('刷新选项无效')
        const site = siteFor(item.siteId)
        const proxy = proxySettings(input.proxy ?? item.proxy)
        this.update(id, {
          alias: labelOf(input.alias), ...settings(site, input, item), auto: input.auto ?? item.auto, proxy,
          pauseRefresh: input.pauseRefresh ?? item.pauseRefresh,
        })
        this.tick()
      } else if (action === 'auto' && typeof input.auto === 'boolean') {
        this.update(id, { auto: input.auto })
        if (input.auto) this.tick()
      } else throw new SiteError('操作无效')
    }
    return this.snapshot(undefined, input.recordsVersion, input.balanceVersion)
  }

  async removeAgentSecret(profile) {
    try {
      await this.store.remove(profile)
    } catch {
      this.notice = '未能清理旧的 AgentRouter 凭据，请检查系统凭据库'
    }
  }

  async bindAgent(site, previous, input, schedule) {
    const { controller, proxy, alias } = this.login
    const profile = randomUUID()
    let stored = false
    try {
      const credentials = agentLogin(input, previous)
      const { loginId, ...result } = await this.agent({
        site, action: 'login', credentials, signal: controller.signal, proxy: proxyServer(proxy, this.globalProxy),
        saveState: state => { credentials.storageState = state },
      })
      if (controller.signal.aborted) return
      if (previous && previous.subject !== result.subject) throw new SiteError('登录账号不同，已保留原绑定')
      if (this.accounts.some(item => item.subject === result.subject && item.id !== previous?.id)) {
        throw new SiteError('该账号已添加，请在原账号上重新登录')
      }
      await this.store.save(profile, { ...credentials, id: loginId, subject: result.subject })
      stored = true
      if (controller.signal.aborted) return
      const item = {
        ...previous, ...result, ...updatedMetrics(previous ?? {}, result, 'login'), ...schedule, id: previous?.id ?? randomUUID(), siteId: site.id,
        profile, alias, proxy, unbound: false, auto: previous?.auto ?? input.auto === true,
        updated: Date.now(), failure: null, refreshAttempt: null, refreshFailures: 0, refreshError: result.refreshError ?? '',
      }
      const already = previous?.resetAt === result.resetAt && previous?.state === 'done'
      if (already) Object.assign(item, { state: 'done', claimed: true, message: previous.message })
      const record = { accountId: item.id, at: item.updated, source: 'login', retry: 0,
        status: result.claimed && !already ? 'claimed' : result.state, reward: null, message: result.message }
      if (previous) this.update(item.id, item, record)
      else this.save([...this.accounts, item], [record, ...this.records].slice(0, historyLimit))
      stored = false
      if (previous) await this.removeAgentSecret(previous.profile)
    } catch (error) {
      if (!controller.signal.aborted) this.notice = messageOf(error)
    } finally {
      if (stored) await this.removeAgentSecret(profile)
      if (this.login?.controller === controller) this.login = null
      this.onScheduleChange?.()
    }
  }

  async bind(site, previous, auto, schedule, loginOptions) {
    const profile = randomUUID()
    const { alias, controller, browser, proxy } = this.login
    try {
      const user = await this.run({
        directory: this.directory(profile), site, action: 'login', signal: controller.signal, browser, ...loginOptions,
        networkArgs: proxyArgs(proxy, this.globalProxy),
        onPrompt: () => { if (!controller.signal.aborted) this.login.phase = 'prompt' },
        verifying: () => { if (!controller.signal.aborted) this.login.phase = 'verifying' },
        onManual: () => { if (!controller.signal.aborted) this.login.phase = 'manual' },
      })
      if (controller.signal.aborted) return
      if (previous && user.subject !== previous.subject) throw new SiteError('登录的账号与原账号不同，已保留原绑定')
      if (this.accounts.some(item => item.subject === user.subject && item.id !== previous?.id)) {
        throw new SiteError('该账号已添加，请在原账号上重新登录')
      }
      const item = {
        ...previous, ...user, ...updatedMetrics(previous ?? {}, user, 'login'), profile, siteId: site.id, id: previous?.id ?? randomUUID(),
        ...schedule, browser, proxy, alias, unbound: false, auto: previous?.auto ?? auto,
        state: user.state ?? 'pending', message: user.message ?? '', refreshAttempt: null, refreshFailures: 0, refreshError: '',
        updated: Date.now(),
      }
      const daily = site.adapter === 'freegg-daily'
      if (daily) this.saveAllowance(item, 'login')
      else if (previous) this.update(previous.id, item)
      else this.save([...this.accounts, item])
      this.login = null
      this.tick()
      if (!daily && !this.busy(item.id)) this.enqueue(item, 'refresh')
      void this.discard(previous?.profile)
      return
    } catch (error) {
      if (!controller.signal.aborted) this.notice = messageOf(error)
    } finally {
      if (this.login?.controller === controller) this.login = null
      void this.discard(profile)
      this.onScheduleChange?.()
    }
  }

  enqueue(account, action, { schedule, range } = {}) {
    if (this.stopped || this.busy(account.id) || (account.state === 'login' && action !== 'recheck')) return
    if (['refresh', 'metrics'].includes(action) && account.canRefresh === false) return
    if (action === 'claim' && ['done', 'inactive'].includes(account.state) && !expired(account)) return
    this.refreshQueue.delete(account.id)
    if (range) this.usageReports.delete(account.id)
    this.tasks.set(account.id, { action, schedule, range, running: false, controller: new AbortController() })
    this.revision++
    void this.drain()
  }

  async drain() {
    if (this.running || this.stopped) return
    this.running = true
    try {
      while (!this.stopped && (this.tasks.size || this.refreshQueue.size)) {
        if (!this.tasks.size) {
          const id = this.refreshQueue.values().next().value
          this.refreshQueue.delete(id)
          const target = this.account(id)
          if (!this.refreshDue(target)) continue
          const due = plan(target)
          if (due.nextRun != null && due.nextRun <= Date.now()) {
            this.enqueue(target, due.syncAttempt ? 'refresh' : 'claim', { schedule: due })
          } else this.enqueue(target, 'metrics')
          continue
        }
        const [id, task] = this.tasks.entries().next().value
        task.running = true
        const account = this.account(id)
        if (task.schedule) {
          task.schedule = plan(account)
          if (task.schedule.nextRun == null || task.schedule.nextRun > Date.now()) {
            this.tasks.delete(id)
            continue
          }
        }
        const site = siteFor(account.siteId)
        const amounts = {}
        let result
        try {
          if (site.id === 'agentrouter') {
            const credentials = await this.store.get(account.profile)
            result = await this.agent({ site, account, action: task.action === 'metrics' ? 'refresh' : task.action,
              signal: task.controller.signal, proxy: proxyServer(account.proxy, this.globalProxy),
              credentials, saveState: storageState => this.store.save(account.profile, { ...credentials, storageState }) })
          } else result = await this.run({
            directory: this.directory(account.profile), site, account, action: task.action, range: task.range,
            networkArgs: proxyArgs(account.proxy, this.globalProxy),
            signal: task.controller.signal, report: values => Object.assign(amounts, values),
            beforeClaim: () => { amounts.beforeClaim = { balance: amounts.balance, at: Date.now() } },
          })
        } catch (error) {
          result = { state: error instanceof SiteError ? error.state : 'error', message: messageOf(error) }
        }
        if (this.stopped) break
        try {
          this.finish(account, task, result, amounts)
        } catch {
          this.notice = '保存任务结果失败，请检查本地数据目录'
        }
        this.tasks.delete(id)
      }
    } finally {
      this.running = false
      this.onScheduleChange?.()
    }
  }

  saveAllowance(item, source, schedule) {
    const { id, updated, resetAt } = item
    const today = beijingDate(resetAt - 1)
    const previous = this.records.find(record => record.accountId === id && ['claimed', 'confirming'].includes(record.status)
      && beijingDate(record.at) === today)
    if (previous?.status === 'claimed') {
      item.state = 'done'
      item.reward = previous.reward ?? item.reward
      item.message = item.reward == null ? '额度已到账，金额待同步' : ''
    }
    const count = item.sync?.until === resetAt ? item.sync.count : 0
    item.sync = item.reward == null ? { at: updated, until: resetAt, count: schedule?.syncAttempt ?? count } : null
    item.failure = null
    const record = {
      accountId: id, at: previous?.at ?? Math.min(updated, resetAt - 1), source: previous?.source ?? source,
      retry: previous?.retry ?? schedule?.retry ?? 0, status: item.state === 'done' ? 'claimed' : 'confirming',
      reward: item.reward, message: item.message,
    }
    const records = previous ? this.records.map(entry => entry === previous ? record : entry)
      : [record, ...this.records].slice(0, historyLimit)
    const accounts = this.accounts.some(account => account.id === id)
      ? this.accounts.map(account => account.id === id ? item : account) : [...this.accounts, item]
    this.save(accounts, records)
  }

  saveCheckin(account, changes, record) {
    if (account.siteId !== 'anyrouter' || changes.state !== 'done') return this.update(account.id, changes, record)
    const entries = this.records.filter(entry => entry.accountId === account.id
      && entry.at >= changes.resetAt - 86400000 && entry.at < changes.resetAt)
    if (entries.some(entry => entry.status === 'claimed')) {
      return this.update(account.id, { ...changes, claimed: true })
    }
    // An earlier submission may have returned a reward before the daily ledger was updated.
    const pending = entries.find(entry => entry.pendingReward > 0 && entry.pendingReward === changes.reward)
    if (!pending || record?.status === 'claimed') return this.update(account.id, changes, record)
    const confirmed = { ...pending, status: 'claimed', reward: changes.reward, pendingReward: null,
      message: '', retryAt: null, exhausted: false }
    this.save(this.accounts.map(item => item.id === account.id ? { ...item, ...changes, claimed: true } : item),
      this.records.map(entry => entry === pending ? confirmed : entry))
  }

  finish(account, task, result, amounts) {
    const updated = Date.now()
    if (task.action === 'recheck' && !['done', 'ready', 'inactive'].includes(result.state)) {
      return this.update(account.id, { state: 'login', message: result.message || '未能复核账号，请重新登录' })
    }
    if (task.action === 'metrics' || (account.siteId === 'agentrouter' && task.action === 'refresh')) {
      if (result.state === 'login' && account.siteId !== 'agentrouter') return this.update(account.id, result)
      if (result.state === 'error' || result.state === 'login') {
        if (task.action === 'refresh') this.notice = result.message
        const changes = { refreshAttempt: updated, refreshError: result.message,
          refreshFailures: Math.min(6, (account.refreshFailures ?? 0) + 1) }
        if (result.state === 'login') changes.canRefresh = false
        return this.update(account.id, changes)
      }
      const values = account.siteId === 'agentrouter' ? result : amounts
      const metrics = updatedMetrics(account, values, task.action, updated)
      const lifetime = siteFor(account.siteId).rangeUsage === false
      const missingUsage = lifetime ? metrics.totalCost == null : metrics.usage == null
      const refreshError = !Number.isFinite(values.balance) ? '余额未更新' : missingUsage ? '用量未更新' : ''
      const refreshFailures = refreshError ? Math.min(6, (account.refreshFailures ?? 0) + 1) : 0
      const changes = { ...metrics, updated, refreshAttempt: updated, refreshError, refreshFailures }
      if (account.siteId === 'anyrouter' && result.state) {
        Object.assign(changes, result)
        changes.claimed = result.state === 'done' && account.resetAt === result.resetAt && account.claimed === true
        if (result.state === 'done' || result.state === 'inactive') changes.failure = null
      }
      return this.saveCheckin(account, changes)
    }
    if (task.action === 'usage') {
      this.usageReports.set(account.id, { ...task.range, ...result, updated })
      this.revision++
      if (result.state === 'login') return this.update(account.id, result)
      if (Number.isFinite(result.cost) && task.range.end === usageDate(updated)
        && Date.parse(task.range.end) - Date.parse(task.range.start) === 6 * 86400000) {
        return this.update(account.id, { weeklyCost: { ...task.range, cost: result.cost, updated }, refreshedAt: updated })
      }
      if (result.cost != null && task.range.start === task.range.end) {
        const { cost, requests, tokens, source } = result
        const usage = { date: task.range.start, updated, cost, requests, tokens, source }
        const metrics = updatedMetrics(account, { usage }, 'usage', updated)
        if (usage.date !== usageDate(updated)) {
          delete metrics.usage
          delete metrics.refreshedAt
        }
        this.update(account.id, metrics)
      }
      return
    }
    const values = { ...amounts, ...result }
    const { pendingReward, ...status } = result
    const retry = task.schedule?.retry ?? 0
    const source = retry ? 'retry' : task.schedule ? 'auto' : task.action === 'refresh' ? 'refresh' : 'manual'
    const trigger = task.schedule?.syncAttempt ? 'sync' : task.action === 'recheck' ? 'recheck' : source
    const changes = { claimed: false, ...status, ...updatedMetrics(account, values, trigger, updated), updated, refreshAttempt: updated }
    changes.refreshFailures = 0
    if (amounts.balance != null || result.balance != null) changes.refreshError ??= ''
    if (siteFor(account.siteId).adapter === 'freegg-daily') {
      if (['confirming', 'done'].includes(result.state)) {
        return this.saveAllowance({ ...account, ...changes }, source, task.schedule)
      }
      if (task.schedule?.syncAttempt) {
        changes.sync = { ...account.sync, at: updated, count: task.schedule.syncAttempt }
      }
    }
    const verifying = account.siteId === 'anyrouter' && result.state === 'confirming'
    if (!verifying && ['done', 'inactive', 'unchanged', 'confirming'].includes(result.state)) {
      changes.resetAt ??= roundEnd(account, updated)
      changes.failure = null
    }
    if (task.action !== 'claim') return this.saveCheckin(account, changes)
    if (task.schedule && (result.state === 'error' || verifying)) {
      changes.failure = { at: updated, count: retry + 1, until: roundEnd(account, updated) }
    }
    const next = plan({ ...account, ...changes }, updated)
    const claimed = result.state === 'done' && result.claimed === true
    const record = {
      accountId: account.id, at: updated, source,
      retry, status: claimed ? 'claimed' : result.state, reward: claimed ? result.reward : null,
      message: result.message || '', retryAt: next.retry ? next.nextRun : null, exhausted: !!next.exhausted,
    }
    if (pendingReward > 0) record.pendingReward = pendingReward
    this.saveCheckin(account, changes, record)
  }

  refreshAt(account, now) {
    if (!this.refreshMinutes || account.pauseRefresh || account.state === 'login' || account.canRefresh === false) return null
    if (account.siteId === 'freegg' && (account.state !== 'done' || expired(account, now))) return null
    const last = Math.max(this.refreshFrom, account.refreshAttempt ?? account.updated)
    const delay = Math.min(60, this.refreshMinutes * 2 ** (account.refreshFailures ?? 0))
    return last + Math.max(this.refreshMinutes, delay) * 60000
  }

  refreshDue(account) {
    const now = Date.now()
    const next = this.refreshAt(account, now)
    return next != null && next <= now && !this.busy(account.id)
  }

  nextWake(now = Date.now()) {
    let next = Infinity
    for (const account of this.accounts) {
      if (this.busy(account.id)) continue
      next = Math.min(next, plan(account, now).nextRun ?? Infinity)
      if (!this.refreshQueue.has(account.id)) next = Math.min(next, this.refreshAt(account, now) ?? Infinity)
    }
    return next
  }

  tick() {
    for (const account of this.accounts) {
      const schedule = plan(account)
      if (schedule.nextRun != null && schedule.nextRun <= Date.now()) {
        this.enqueue(account, schedule.syncAttempt ? 'refresh' : 'claim', { schedule })
      }
    }
    if (!this.refreshMinutes) return
    for (const account of this.accounts) {
      if (this.refreshDue(account)) this.refreshQueue.add(account.id)
    }
    void this.drain()
  }

  stop() {
    this.stopped = true
    this.onScheduleChange = null
    this.login?.controller.abort()
    for (const task of this.tasks.values()) task.controller.abort()
  }
}
