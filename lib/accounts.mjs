import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { visit } from './browser.mjs'
import { proxyAddress, proxyArgs, proxySettings } from './proxy.mjs'
import { siteFor, sites, SiteError } from './sites.mjs'
import { plan, roundEnd, settings } from './schedule.mjs'
import { usageDate, usageRange } from './usage.mjs'

const historyLimit = 500
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function labelOf(value) {
  if (typeof value !== 'string' || value.trim().length > 36) throw new SiteError('备注最多 36 个字符')
  return value.trim()
}

function messageOf(error) {
  return error instanceof SiteError ? error.message : '操作失败，请检查浏览器及本地数据目录'
}

function expired(account) {
  return ['ready', 'done', 'inactive'].includes(account.state) && account.resetAt <= Date.now()
}

export class Accounts {
  constructor(root, run = visit) {
    this.run = run
    this.profiles = resolve(root, 'profiles')
    this.file = join(root, 'accounts.json')
    const saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : []
    this.accounts = Array.isArray(saved) ? saved : saved.accounts
    this.records = saved.records ?? []
    this.globalProxy = saved.globalProxy ? proxyAddress(saved.globalProxy) : ''
    if (!Array.isArray(this.accounts) || !Array.isArray(this.records)) throw new Error('账号数据格式错误')
    for (const account of this.accounts) {
      Object.assign(account, settings(siteFor(account.siteId), account))
      account.proxy = proxySettings(account.proxy)
      delete account.nextRun
      this.directory(account.profile)
      if (!idPattern.test(account.id) || !account.subject) throw new Error('账号信息不完整')
    }
    this.tasks = new Map()
    this.usageReports = new Map()
    this.login = null
    this.notice = ''
    this.stopped = false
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

  save(accounts, records = this.records, globalProxy = this.globalProxy) {
    const temp = `${this.file}.tmp`
    writeFileSync(temp, JSON.stringify({ accounts, records, globalProxy }), { mode: 0o600 })
    renameSync(temp, this.file)
    this.globalProxy = globalProxy
    this.accounts = accounts
    this.records = records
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
    return task ? task.running ? task.action : 'queued' : ''
  }

  snapshot() {
    const accounts = this.accounts.map(({ profile, subject, ...account }) => ({
      ...account,
      ...plan(account),
      usageReport: this.usageReports.get(account.id),
      state: expired(account) ? 'pending' : account.state,
      busy: this.busy(account.id),
    }))
    const login = this.login && { siteId: this.login.siteId, phase: this.login.phase, id: this.login.id }
    const channels = sites.map(({ id, name, host, unit }) => ({ id, name, host, unit, defaults: settings(siteFor(id)) }))
    return {
      sites: channels, accounts, login, globalProxy: this.globalProxy, notice: this.notice, records: this.records, historyLimit,
      usageDate: usageDate(), usageZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }
  }

  command(input) {
    if (!input || typeof input !== 'object' || this.stopped) throw new SiteError('请求无效')
    const { action, id, siteId } = input
    if (action === 'dismiss') this.notice = ''
    else if (action === 'set-global-proxy') {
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
      this.login = { siteId: site.id, alias, id: previous?.id, browser, proxy, phase: 'waiting', controller: new AbortController() }
      this.notice = ''
      void this.bind(site, previous, input.auto === true, schedule, input.manualClose === true)
    } else if (action === 'claim' || action === 'refresh' || action === 'usage') {
      if (siteId) siteFor(siteId)
      const targets = id ? [this.account(id)] : this.accounts.filter(item => !siteId || item.siteId === siteId)
      const range = action === 'usage' ? usageRange(input) : undefined
      if (range && targets.some(item => this.busy(item.id))) throw new SiteError('请等待所选账号的任务结束后再查询')
      for (const item of targets) this.enqueue(item, action, { range })
    } else {
      const item = this.account(id)
      if (this.busy(id)) throw new SiteError('请等待账号任务结束')
      if (action === 'remove') {
        this.save(this.accounts.filter(account => account.id !== id), this.records.filter(record => record.accountId !== id))
        this.usageReports.delete(id)
        void this.discard(item.profile)
      } else if (action === 'edit') {
        if (input.auto !== undefined && typeof input.auto !== 'boolean') throw new SiteError('自动签到选项无效')
        this.update(id, {
          alias: labelOf(input.alias), ...settings(siteFor(item.siteId), input, item), auto: input.auto ?? item.auto,
          proxy: proxySettings(input.proxy ?? item.proxy),
        })
        this.tick()
      } else if (action === 'auto' && typeof input.auto === 'boolean') {
        this.update(id, { auto: input.auto })
        if (input.auto) this.tick()
      } else throw new SiteError('操作无效')
    }
    return this.snapshot()
  }

  async bind(site, previous, auto, schedule, manualClose) {
    const profile = randomUUID()
    const { alias, controller, browser, proxy } = this.login
    try {
      const user = await this.run({
        directory: this.directory(profile), site, action: 'login', signal: controller.signal, browser, manualClose,
        networkArgs: proxyArgs(proxy, this.globalProxy),
        verifying: () => { if (!controller.signal.aborted) this.login.phase = 'verifying' },
        onManual: () => { if (!controller.signal.aborted) this.login.phase = 'manual' },
      })
      if (controller.signal.aborted) return
      if (previous && user.subject !== previous.subject) throw new SiteError('登录的账号与原账号不同，已保留原绑定')
      if (this.accounts.some(item => item.subject === user.subject && item.id !== previous?.id)) {
        throw new SiteError('该账号已添加，请在原账号上重新登录')
      }
      const item = {
        ...previous, ...user, profile, siteId: site.id, id: previous?.id ?? randomUUID(),
        ...schedule, browser, proxy, alias, auto: previous?.auto ?? auto, state: 'pending', message: '', updated: Date.now(),
      }
      if (previous) this.update(previous.id, item)
      else this.save([...this.accounts, item])
      this.login = null
      this.tick()
      if (!this.busy(item.id)) this.enqueue(item, 'refresh')
      void this.discard(previous?.profile)
      return
    } catch (error) {
      if (!controller.signal.aborted) this.notice = messageOf(error)
    } finally {
      if (this.login?.controller === controller) this.login = null
      void this.discard(profile)
    }
  }

  enqueue(account, action, { schedule, range } = {}) {
    if (this.stopped || this.busy(account.id) || account.state === 'login') return
    if (action === 'claim' && account.state === 'done' && !expired(account)) return
    if (range) this.usageReports.delete(account.id)
    this.tasks.set(account.id, { action, schedule, range, running: false, controller: new AbortController() })
    void this.drain()
  }

  async drain() {
    if (this.running || this.stopped) return
    this.running = true
    try {
      for (const [id, task] of this.tasks) {
        if (this.stopped) break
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
          result = await this.run({
            directory: this.directory(account.profile), site, account, action: task.action, range: task.range,
            networkArgs: proxyArgs(account.proxy, this.globalProxy),
            signal: task.controller.signal, report: values => Object.assign(amounts, values),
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
    }
  }

  finish(account, task, result, amounts) {
    const updated = Date.now()
    if (task.action === 'usage') {
      this.usageReports.set(account.id, { ...task.range, ...result, updated })
      if (result.state === 'login') return this.update(account.id, result)
      if (result.cost != null && task.range.start === usageDate(updated) && task.range.start === task.range.end) {
        const { cost, requests, tokens, source } = result
        this.update(account.id, { usage: { date: task.range.start, updated, cost, requests, tokens, source, trend: account.usage?.trend ?? [] } })
      }
      return
    }
    const changes = { ...amounts, claimed: false, ...result, updated }
    if (result.state === 'done' || result.state === 'inactive') {
      changes.resetAt ??= roundEnd(account, updated)
      changes.failure = null
    }
    if (task.action !== 'claim') return this.update(account.id, changes)
    const retry = task.schedule?.retry ?? 0
    if (task.schedule && result.state === 'error') {
      changes.failure = { at: updated, count: retry + 1, until: roundEnd(account, updated) }
    }
    const next = plan({ ...account, ...changes }, updated)
    const claimed = result.state === 'done' && result.claimed === true
    const record = {
      accountId: account.id, at: updated, source: retry ? 'retry' : task.schedule ? 'auto' : 'manual',
      retry, status: claimed ? 'claimed' : result.state, reward: claimed ? result.reward : null,
      message: result.message || '', retryAt: next.retry ? next.nextRun : null, exhausted: !!next.exhausted,
    }
    this.update(account.id, changes, record)
  }

  tick() {
    for (const account of this.accounts) {
      const schedule = plan(account)
      if (schedule.nextRun != null && schedule.nextRun <= Date.now()) this.enqueue(account, 'claim', { schedule })
    }
  }

  stop() {
    this.stopped = true
    this.login?.controller.abort()
    for (const task of this.tasks.values()) task.controller.abort()
  }
}
