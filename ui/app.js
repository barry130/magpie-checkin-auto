const byId = id => document.getElementById(id)
const dialog = document.querySelector('dialog')
const pageKey = document.querySelector('meta[name="page-key"]').content
const theme = new URLSearchParams(location.search).get('theme')
if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme

const statusLabels = {
  unchanged: '未新增',
  done: '已签到', ready: '可签到', pending: '待查询', confirming: '待确认', inactive: '暂不可签', login: '需登录', error: '需重试',
}
const activeLabels = { claim: '签到中', login: '登录中', refresh: '刷新中', queued: '排队中', usage: '查询中', recheck: '复核中' }
const usageSources = { api: '官网接口', page: '官网用量页', dashboard: '官网首页' }
const proxyLabels = { global: '全局代理', direct: '直连', custom: '自定义' }
const marks = { xingchi: '星', chatflowsai: 'Cf', omniai: 'O', apifuli: '福', 'apikey-casa': 'Ac', qingxiang: '轻', anyrouter: 'Ar', wududu: 'Du', freegg: 'FG', jarvisai: '贾', agentrouter: 'Ag', linxi: '林' }
const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
const reward = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 })
const costFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 6 })
const balanceFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8 })
const balanceSources = {
  login: '登录核对', recheck: '复核登录', metrics: '自动刷新', refresh: '刷新额度', sync: '到账核对',
  beforeClaim: '签到前核对', manual: '手动签到', auto: '定时签到', retry: '签到重试',
}
const integer = new Intl.NumberFormat('zh-CN')
const recordLabels = { claimed: '签到成功', confirming: '待确认', unchanged: '未新增', done: '已签到', login: '需登录', error: '签到失败', inactive: '暂不可签' }
const day = 86400000
const pageSize = 15
let data
let selected = ''
let view = 'board'
let filterAccount = ''
let filterResult = ''
let usageAccount = ''
let period = 'today'
let customRange
let page = 0
let displayDay
let commandPending = false
let lastRequest = 0
let timer
let connectionFailures = 0
let busyDelay = 1500
let scope = 'all'
let visibleAccounts = []
let previousSections = []
let channelMarkup = ''
let compact = false
let privacy = false
try {
  compact = localStorage.getItem('compact') === 'true'
  privacy = localStorage.getItem('privacy') === 'true'
} catch {}

function accountName(account) {
  if (privacy) return `账号 ${data.accounts.indexOf(account) + 1}`
  return escapeText(account.alias || account.display)
}

function escapeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

function icon(name) {
  return `<svg aria-hidden="true"><use href="#${name}"/></svg>`
}

function mark(site) {
  return `<span aria-hidden="true" class="mark ${site.id}">${marks[site.id]}</span>`
}

function amount(value, site, format = money) {
  if (privacy) return '••••'
  if (value == null) return '—'
  return site.unit === '额度' ? format.format(value) : site.unit + format.format(value)
}

function beijing(timestamp) {
  return new Date(timestamp + 8 * 3600000).toISOString()
}

function stamp(timestamp, seconds = false) {
  const value = beijing(timestamp)
  return `${value.slice(5, 10).replace('-', '/')} ${value.slice(11, seconds ? 19 : 16)}`
}

function nextText(account) {
  if (!account.auto) return '未开启'
  if (!account.nextRun) return '等待重新登录'
  if (account.syncAttempt) return `核对 ${account.syncAttempt}/${account.maxRetries} ${stamp(account.nextRun)}`
  const prefix = account.retry ? `重试 ${account.retry}/${account.maxRetries}` : account.exhausted ? '下轮' : '下次'
  return `${prefix} ${stamp(account.nextRun)}`
}

function refreshText(account) {
  if (account.pauseRefresh) return '自动刷新已暂停'
  if (!data.refreshMinutes) return '自动刷新未开启'
  if (account.state === 'login' || account.canRefresh === false) return '登录后恢复刷新'
  if (!account.nextRefresh) return '到账后恢复刷新'
  if (account.nextRefresh <= Date.now()) return '等待刷新'
  return `${account.refreshFailures ? '延后刷新' : '下次刷新'} ${stamp(account.nextRefresh)}`
}

function dollars(value) {
  if (privacy) return '••••'
  if (value == null) return '—'
  if (value > 0 && value < 0.000001) return '&lt;$0.000001'
  return `$${costFormat.format(value)}`
}

function usageOn(account, date = data.usageDate) {
  const usage = account.usage
  if (date === usage?.date && usage.cost != null) return usage
  return (account.dailyCosts ?? usage?.trend)?.find(row => row.date === date)
}

function lastRefresh(account) {
  return account.refreshedAt ?? account.usage?.updated ?? 0
}

function refreshStamp(timestamp) {
  return timestamp ? stamp(timestamp, true) : '暂无记录'
}

function totalUsage(accounts, date = data.usageDate) {
  const values = accounts.map(item => usageOn(item, date)).filter(item => item?.cost != null)
  return {
    count: values.length,
    cost: values.length ? values.reduce((sum, row) => sum + row.cost, 0) : null,
    requests: values.length && values.every(row => row.requests != null) ? values.reduce((sum, row) => sum + row.requests, 0) : null,
  }
}

function weeklyCosts(accounts) {
  const days = Array.from({ length: 7 }, (_, index) => new Date(Date.parse(data.usageDate) - (6 - index) * day).toISOString().slice(0, 10))
  const totals = days.map(date => totalUsage(accounts, date))
  const values = accounts.map(account => {
    const report = account.weeklyCost
    if (report?.start === days[0] && report.end === days[6]) return { cost: report.cost, partial: false }
    const entries = days.map(date => usageOn(account, date)).filter(row => row?.cost != null)
    if (!entries.length) return null
    return { cost: entries.reduce((sum, row) => sum + row.cost, 0), partial: entries.length < 7 }
  }).filter(Boolean)
  const estimated = accounts.some(item => item.dailyCosts?.some(row => row.estimated && days.includes(row.date)))
  const partial = values.length < accounts.length || values.some(row => row.partial)
  const cost = values.length ? values.reduce((sum, row) => sum + row.cost, 0) : null
  return { days, totals, cost, partial, estimated, count: values.length, size: accounts.length }
}

function weeklyAmount(week) {
  return `${week.estimated ? '≈ ' : ''}${dollars(week.cost)}${week.partial && week.count ? ' · 部分' : ''}`
}

function trend(week, mini = false) {
  const { days, totals, size } = week
  const max = Math.max(Number.EPSILON, ...totals.map(item => item.cost ?? 0))
  return `<div class="trend${mini ? ' mini' : ''}" role="img" aria-label="近七天消耗 ${totals.map(item => dollars(item.cost)).join('、')}">${days.map((date, index) => {
    const { cost, count } = totals[index]
    const height = cost > 0 ? Math.max(3, Math.round(cost / max * 36)) : 2
    const hint = count ? `${dollars(cost)} · ${count}/${size} 个账号` : '暂无数据'
    return `<div title="${date} · ${hint}"><svg viewBox="0 0 20 40"><rect x="4" y="${40 - height}" width="12" height="${height}" rx="3" class="${cost != null ? 'filled' : ''}"/></svg>${mini ? '' : `<span>${index === 6 ? '今' : index === 5 ? '昨' : Number(date.slice(-2))}</span>`}</div>`
  }).join('')}</div>`
}

function weeklyOverview(items, filtered) {
  const week = weeklyCosts(items)
  const title = filtered ? '当前范围' : '全部渠道'
  return `<section class="weekly" aria-label="${title}近七天消耗">
    <div><span>${title} · 近 7 天消耗</span><strong>${weeklyAmount(week)}</strong>
      <small>${week.days[0].slice(5)} 至 ${week.days[6].slice(5)} · ${week.count}/${items.length} 个账号有数据</small></div>
    ${compact ? '' : trend(week)}
    <small>${week.estimated ? '≈ 含累计消费增量，按刷新日归入。' : ''}${week.partial ? '缺失数据未计入。' : week.totals.some(row => row.count < week.size) ? '趋势图仅展示已知明细。' : ''}统计时区 ${escapeText(data.usageZone)}</small>
  </section>`
}

function summary(site, accounts) {
  const done = accounts.filter(item => item.state === 'done').length
  const ids = new Set(accounts.map(item => item.id))
  const claims = data.records.filter(item => ids.has(item.accountId) && item.status === 'claimed')
  const today = claims.filter(item => beijing(item.at).startsWith(displayDay))
  const confirming = accounts.filter(item => item.state === 'confirming').length
  const earned = confirming || today.some(item => item.reward == null) ? '—' : `+${amount(today.reduce((sum, item) => sum + item.reward, 0), site, reward)}`
  const usage = totalUsage(accounts)
  const requests = usage.requests == null ? '' : ` · ${integer.format(usage.requests)} 次请求`
  const lifetime = site.rangeUsage === false
  const week = weeklyCosts(accounts)
  const total = key => accounts.every(account => account[key] != null)
    ? accounts.reduce((sum, account) => sum + account[key], 0) : null
  return `<section class="summary" aria-label="${site.name} 概况">
    <div><span title="按北京时间统计插件确认领取的奖励">今日签到获得</span><strong>${earned}${site.unit === '额度' && earned !== '—' ? '<em> 额度</em>' : ''}</strong>
      <small>本轮已签 ${done}/${accounts.length} · ${confirming ? `待确认 ${confirming} 个` : `今日领取 ${today.length} 次`}</small>
      <progress aria-label="签到进度" value="${done}" max="${accounts.length}"></progress></div>
    ${lifetime ? `<div><span>累计消费</span><strong>${dollars(total('totalCost'))}</strong><small>累计请求 ${units(total('totalRequests'))} 次</small></div>` : `
    <div><span title="官网用量 · ${escapeText(data.usageZone)}">今日消耗</span><strong>${dollars(usage.cost)}</strong>
      <small>${usage.count ? `${usage.count}/${accounts.length} 个账号${requests}` : '暂无数据，请刷新额度'}</small></div>`}
    <div><span>近 7 天消耗 · ${weeklyAmount(week)}</span>${trend(week)}</div>
  </section>`
}

function queryRange() {
  const end = data.usageDate
  const ago = days => new Date(Date.parse(end) - days * day).toISOString().slice(0, 10)
  if (period === 'custom') return customRange
  if (period === 'yesterday') return { start: ago(1), end: ago(1) }
  if (period === 'month') return { start: `${end.slice(0, 7)}-01`, end }
  return { start: ago(period === 'week' ? 6 : period === '30days' ? 29 : 0), end }
}

function queryResult(account, range) {
  const report = account.usageReport
  const current = range.start === data.usageDate && range.end === data.usageDate ? usageOn(account) : null
  if (report?.start === range.start && report.end === range.end && !(current?.updated > report.updated)) return report
  return current
}

function usageControls(items) {
  const range = queryRange()
  const options = { today: '今天', yesterday: '昨天', week: '近 7 天', '30days': '近 30 天', month: '本月', custom: '自定义' }
  const targets = items.filter(item => !usageAccount || item.id === usageAccount)
  const busy = targets.some(item => item.busy)
  const disabled = busy || targets.every(item => item.state === 'login')
  return `<div><div class="usage-controls">
    <select id="usage-account" aria-label="查询账号"><option value="">全部账号</option>
      ${items.map(item => `<option value="${item.id}" ${usageAccount === item.id ? 'selected' : ''}>${accountName(item)} · ${data.sites.find(site => site.id === item.siteId).name}</option>`).join('')}</select>
    <select id="period" aria-label="查询时段">${Object.entries(options).map(([key, label]) => `<option value="${key}" ${period === key ? 'selected' : ''}>${label}</option>`).join('')}</select>
    <div class="range"><input type="date" id="start" aria-label="开始日期" required max="${data.usageDate}" value="${range.start}">至<input type="date" id="end" aria-label="结束日期" required min="${range.start}" max="${data.usageDate}" value="${range.end}"></div>
    <button class="primary" data-action="query" ${disabled ? 'disabled' : ''}>${busy ? '任务进行中' : '查询实际消费'}</button>
  </div><p class="muted usage-note">统计时区 ${escapeText(data.usageZone)} · 含首尾两天，优先查询官网接口。缺失项显示为 —</p></div>`
}

function units(value) {
  return value == null ? '—' : integer.format(value)
}

function usageRow(account, usage) {
  const locked = account.state === 'login'
  const status = locked ? account.message || '需重新登录' : account.busy ? activeLabels[account.busy] : usage?.message
    || (usage ? `${usageSources[usage.source] ?? '查询于'} ${stamp(usage.updated)}` : '待查询')
  const models = usage?.models ?? []
  return `<article data-id="${account.id}"><div class="usage-row">
    <div class="identity"><strong>${accountName(account)}</strong>${account.alias && !privacy ? `<small>${escapeText(account.display)}</small>` : ''}</div>
    <div><small>实际消费</small><strong>${dollars(usage?.cost)}</strong></div>
    <div><small>请求次数</small>${units(usage?.requests)}</div>
    <div><small>Token 用量</small>${units(usage?.tokens)}</div>
    <small class="${usage?.message || locked ? 'login' : ''}">${escapeText(status)}</small>
    <button class="text" data-action="${locked ? 'relogin' : 'query'}" ${account.busy || (locked && data.login) ? 'disabled' : ''}>${locked ? '重新登录' : '查询'}</button>
  </div>${models.length ? `<details class="models"><summary>按模型查看 · ${models.length} 个</summary>
    <div class="model-line muted"><span>模型</span><span>实际消费</span><span>请求次数</span><span>Token</span></div>
    ${models.map(model => `<div class="model-line"><span>${escapeText(model.name)}</span><span>${dollars(model.cost)}</span><span>${units(model.requests)}</span><span>${units(model.tokens)}</span></div>`).join('')}
  </details>` : ''}</article>`
}

function cumulativeUsageRow(account) {
  const needsLogin = account.state === 'login' || account.canRefresh === false
  const label = account.busy ? activeLabels[account.busy] : needsLogin ? '重新登录' : '刷新'
  const hint = account.refreshError || (account.canRefresh === false ? '下次登录签到后可刷新用量' : '')
  return `<div class="usage-row" data-id="${account.id}">
    <div class="identity"><strong>${accountName(account)}</strong>${hint ? `<small>${escapeText(hint)}</small>` : ''}</div>
    <div><small>累计消费</small>${dollars(account.totalCost)}</div>
    <div><small>累计请求</small>${units(account.totalRequests)}</div>
    <div><small>上次刷新</small>${refreshStamp(lastRefresh(account))}</div>
    <button class="text" data-action="${needsLogin ? 'relogin' : 'refresh'}" ${account.busy || (needsLogin && data.login) ? 'disabled' : ''}>${label}</button>
  </div>`
}

function usageGroup(site, accounts) {
  const all = data.accounts.filter(item => item.siteId === site.id)
  const busy = all.some(item => item.busy)
  const lifetime = site.rangeUsage === false
  const disabled = busy || all.every(item => item.state === 'login' || (lifetime && item.canRefresh === false))
  const action = `<button class="text channel-refresh" data-action="refresh-channel" data-site="${site.id}" ${disabled ? 'disabled' : ''}
    title="${lifetime ? '刷新余额和累计用量' : '按所选日期查询用量'}，包含本渠道未显示的账号">${icon('refresh')}${busy ? '任务进行中' : `刷新本渠道 (${all.length})`}</button>`
  if (site.rangeUsage === false) {
    return `<section class="group"><div class="group-header">${mark(site)}<h2>${site.name}</h2>${action}</div>
      <div class="channel cumulative">${accounts.map(cumulativeUsageRow).join('')}</div></section>`
  }
  const range = queryRange()
  const rows = accounts.map(account => ({ account, usage: queryResult(account, range) }))
  const ready = rows.filter(row => row.usage?.cost != null)
  const cost = ready.length ? ready.reduce((total, row) => total + row.usage.cost, 0) : null
  return `<section class="group" aria-label="${site.name}">
    <div class="group-header">${mark(site)}<h2>${site.name}</h2>${action}<span class="count">已统计 ${ready.length}/${rows.length} 个账号 · 实际消费 <strong>${dollars(cost)}</strong></span></div>
    <div class="channel">${rows.map(({ account, usage }) => usageRow(account, usage)).join('')}</div>
  </section>`
}

function emptyPanel() {
  return `<section class="intro">
    <div><h2>添加第一个账号</h2><p>选择渠道，输入账号和密码登录。每个渠道都可以添加多个账号。</p></div>
    <div class="paper" aria-hidden="true"><i></i><div class="sheet"><b></b><b></b><b></b><span>${icon('check')}</span></div></div>
  </section>
  <section class="directory" aria-label="可添加的渠道">
    ${data.sites.map(site => `<button data-action="add" data-site="${site.id}" ${data.login ? 'disabled' : ''}>
      ${mark(site)}<span class="identity">${site.name}<small>${site.host}</small></span>
      <span class="add-label">${icon('plus')}添加</span></button>`).join('')}
  </section>`
}

function row(account, site) {
  const { id, alias, display, busy, state, message, auto, balance, dedicated } = account
  const label = accountName(account)
  const disabled = busy ? 'disabled' : ''
  const status = busy ? activeLabels[busy] : site.id === 'freegg' && state === 'done' ? '已到账' : statusLabels[state]
  const agent = site.id === 'agentrouter'
  const action = state === 'login' ? 'relogin' : state === 'inactive' || (!agent && state === 'confirming') ? 'refresh' : 'claim'
  const actionLabel = state === 'login' ? '重新登录' : agent ? '登录签到' : state === 'confirming' ? '核对' : state === 'inactive' ? '刷新' : state === 'error' ? '重试' : '签到'
  const detail = account.streak != null ? `连续 ${account.streak} 天` : account.count != null ? `累计 ${account.count} 次` : ''
  const bonus = ['done', 'ready'].includes(state) && account.reward != null ? `+${amount(account.reward, site, reward)}` : ''
  const info = busy ? '' : message || [bonus, detail].filter(Boolean).join(' · ')
  const stale = ['error', 'login', 'pending'].includes(state)
  const balanceHint = stale && balance != null ? '上次额度'
    : account.pools ? `免费 ${amount(account.pools.free, site)} · 付费 ${amount(account.pools.paid, site)}`
    : dedicated != null ? `专属 ${amount(dedicated, site)}` : ''
  const health = view === 'accounts'
  const usage = usageOn(account)
  const week = health ? null : weeklyCosts([account])
  const browser = agent ? (account.host === 'agentrouter.org' ? '国际站' : '国内站') : { auto: '自动选择', chrome: 'Chrome', edge: 'Edge' }[account.browser ?? 'auto']
  return `<article class="account" data-id="${id}">
    <div class="identity"><strong>${label}</strong>${alias && !privacy ? `<small>${escapeText(display)}</small>` : ''}<small>上次刷新 ${refreshStamp(lastRefresh(account))}</small>${account.refreshError ? `<small class="error">${escapeText(account.refreshError)}</small>` : ''}</div>
    ${health ? `<div class="balance">${browser} · ${proxyLabels[account.proxy?.mode ?? 'global']}<small>${refreshText(account)}</small></div>`
      : `<div class="balance"><button class="balance-link" data-action="balances" title="查看余额明细" aria-label="${label} 余额明细 ${amount(balance, site)}">${amount(balance, site)}${icon('chevron')}</button>
        ${balanceHint ? `<small>${balanceHint}</small>` : ''}<small>${site.rangeUsage === false ? `累计消费 ${dollars(account.totalCost)}` : `今日消耗 ${dollars(usage?.cost)}`}</small></div>`}
    ${health ? '' : `<div class="week-row"><span>近 7 天</span>${weeklyAmount(week)}${compact ? '' : trend(week, true)}</div>`}
    <div class="result"><span class="status ${busy ? 'active' : state}">${busy === 'queued' ? '' : busy ? icon('refresh') : state === 'done' ? icon('check') : ''}${status}</span>
      ${info ? `<small title="${escapeText(info)}">${escapeText(info)}</small>` : ''}</div>
    <div class="auto"><button role="switch" aria-label="${label} 自动签到" title="${auto ? '关闭自动签到' : '按设置的时间自动签到'}" aria-checked="${auto}" data-action="auto" ${busy || (state === 'login' && !auto) ? 'disabled' : ''}></button>
      <button class="subtle time" data-action="manage" ${disabled} aria-label="${label} 签到计划">${account.time}</button>
      <small>${nextText(account)}</small></div>
    <div class="actions">
      ${state === 'done' && !busy
        ? account.canRefresh === false ? `<button class="subtle" data-action="manage">设置</button>` : `<button class="subtle" data-action="refresh">刷新</button>`
        : `<button class="text" data-action="${action}" ${busy || (action === 'relogin' && data.login) ? 'disabled' : ''}>${actionLabel}</button>`}
      <button class="icon" aria-label="管理 ${label}" data-action="manage" ${disabled}>${icon('more')}</button>
    </div>
  </article>`
}

function group(site, accounts) {
  const ready = accounts.some(account => !account.busy && !['done', 'login', 'inactive'].includes(account.state))
  const balances = accounts.filter(item => item.balance != null)
  const total = balances.reduce((sum, item) => sum + item.balance, 0)
  const issues = accounts.filter(needsAttention).length
  const health = view === 'accounts'
  return `<section class="group ${health ? 'health' : ''}" aria-label="${site.name}">
    <div class="group-header">${mark(site)}<h2>${site.name}</h2>
      <button class="icon" aria-label="添加 ${site.name} 账号" data-action="add" data-site="${site.id}" ${data.login ? 'disabled' : ''}>${icon('plus')}</button>
      <span class="count">${health ? `${issues} 个需处理` : `${amount(balances.length ? total : null, site)} ${balances.length === accounts.length ? '已知额度' : '部分额度'}`} · ${accounts.length} 个账号</span>
    </div>
    <div class="group-info"><span>${health ? site.id === 'agentrouter' ? '按账号选择登录站点' : site.host : `自动签到 ${accounts.filter(item => item.auto).length}/${accounts.length}`}</span>
      <button class="text" data-action="${view === 'board' ? 'usage' : 'records'}" data-site="${site.id}">${view === 'board' ? '查看用量统计' : '查看记录'}</button>
      ${accounts.length > 1 && !selected ? `<button class="text batch" data-action="claim" data-site="${site.id}" ${ready ? '' : 'disabled'}>本渠道签到</button>` : ''}
    </div>
    ${health || compact ? '' : summary(site, accounts)}
    <div class="channel"><div class="columns"><span>账号</span><span>${health ? '连接 / 自动刷新' : '可用额度'}</span>${health ? '' : '<span class="week-column">近 7 天消耗</span>'}<span>签到状态</span><span>自动签到 · 北京时间</span><span>操作</span></div>
    ${accounts.map(account => row(account, site)).join('')}
    </div></section>`
}

function accountSelect(options) {
  return `<select id="filter-account" aria-label="按账号筛选"><option value="">全部账号</option>
    ${options.map(item => `<option value="${item.id}" ${filterAccount === item.id ? 'selected' : ''}>${accountName(item)} · ${data.sites.find(site => site.id === item.siteId).name}</option>`).join('')}</select>`
}

function pagination(pages) {
  if (pages <= 1) return ''
  return `<div class="pagination"><button data-action="prev" ${!page ? 'disabled' : ''}>上一页</button>${page + 1} / ${pages}<button data-action="next" ${page + 1 === pages ? 'disabled' : ''}>下一页</button></div>`
}

function balanceRow(change, account) {
  const site = data.sites.find(item => item.id === account.siteId)
  const { at, before, after, source } = change
  const delta = after - before
  const sign = delta > 0 ? '+' : '−'
  const tone = privacy ? '' : delta > 0 ? 'gain' : 'danger'
  const format = value => amount(value, site, balanceFormat)
  return `<article>
    <div class="ledger-time">${beijing(at).slice(0, 10)}<small>${beijing(at).slice(11, 19)}</small></div>
    <div class="ledger-account">${mark(site)}<div class="identity"><strong>${accountName(account)}</strong><small>${site.name}</small></div></div>
    <span class="ledger-source">${balanceSources[source] ?? '刷新核对'}</span>
    <strong class="ledger-delta ${tone}">${privacy ? '' : sign}${format(Math.abs(delta))}</strong>
    <div class="ledger-amounts"><span>${format(before)}</span> → <b>${format(after)}</b></div>
  </article>`
}

function balancePanel(items, options) {
  if (!data.balanceChanges) return '<p class="muted" role="status">正在读取余额明细…</p>'
  const accounts = new Map(items.map(item => [item.id, item]))
  const changes = data.balanceChanges.filter(change => accounts.has(change.accountId)
    && (!filterResult || (change.after > change.before ? 'up' : 'down') === filterResult))
  const pages = Math.ceil(changes.length / pageSize) || 1
  page = Math.min(page, pages - 1)
  const rows = changes.slice(page * pageSize, (page + 1) * pageSize).map(change => balanceRow(change, accounts.get(change.accountId)))
  const empty = filterResult ? '暂无符合条件的余额变化' : '暂无余额变化。首次读取会保存余额，之后刷新或签到时有变化就会显示在这里。'
  return [
    `<div class="filters ledger-filters">${accountSelect(options)}
      <select id="filter-result" aria-label="按增减方向筛选"><option value="">全部变动</option>
        <option value="up" ${filterResult === 'up' ? 'selected' : ''}>余额增加</option>
        <option value="down" ${filterResult === 'down' ? 'selected' : ''}>余额减少</option>
      </select><span class="count">共 ${changes.length} 条 · 每个账号保留最近 ${data.balanceLimit} 条</span></div>`,
    `<small class="ledger-note">按北京时间记录两次读取之间的净变化，期间多笔收支会合并显示。</small>`,
    `<div class="channel ledger">${rows.length ? `<div class="ledger-head"><span>检测时间</span><span>账号 / 渠道</span><span>检测方式</span><span>变动金额</span><span>变动前 → 变动后</span></div>${rows.join('')}` : `<p class="blank">${empty}</p>`}</div>`,
    pagination(pages),
  ].filter(Boolean)
}

function historyPanel(items, options) {
  const accounts = new Map(items.map(item => [item.id, item]))
  const records = data.records.filter(record => accounts.has(record.accountId)
    && (!filterResult || filterResult === record.status))
  const pages = Math.ceil(records.length / pageSize) || 1
  page = Math.min(page, pages - 1)
  const plans = [...items].sort((first, second) => (first.nextRun ?? Infinity) - (second.nextRun ?? Infinity))
  return `<div class="group-header"><h2>签到计划</h2><span class="count">北京时间 · ${items.filter(item => item.auto).length} 个已开启</span></div>
    <div class="channel plans">${plans.map(item => {
      const site = data.sites.find(channel => channel.id === item.siteId)
      return `<article data-id="${item.id}">${mark(site)}<div class="identity"><strong>${accountName(item)}</strong><small>${site.name}</small></div>
        <div>${item.auto ? `每天 ${item.time}` : '手动签到'}<small>${item.maxRetries ? `间隔 ${item.retryMinutes} 分钟，最多重试 ${item.maxRetries} 次` : '不重试'}</small></div>
        <div class="next">${item.busy ? activeLabels[item.busy] : nextText(item)}</div>
        <button class="subtle" data-action="manage" ${item.busy ? 'disabled' : ''}>${icon('settings')}设置</button></article>`
    }).join('')}</div>
    <div class="group-header records-header"><h2>签到记录</h2><span class="count">共 ${records.length} 条 · 本地保留最近 ${data.historyLimit} 条</span></div>
    <div class="filters">${accountSelect(options)}
      <select id="filter-result" aria-label="按结果筛选"><option value="">全部结果</option>
      ${Object.entries(recordLabels).map(([state, label]) => `<option value="${state}" ${filterResult === state ? 'selected' : ''}>${label}</option>`).join('')}</select></div>
    <div class="channel records">${records.length ? records.slice(page * pageSize, (page + 1) * pageSize).map(record => {
      const item = accounts.get(record.accountId)
      const site = data.sites.find(channel => channel.id === item.siteId)
      const source = record.source === 'login' ? '登录核对' : record.source === 'refresh' ? '刷新核对' : record.source === 'retry' ? `第 ${record.retry} 次重试` : record.source === 'auto' ? '定时签到' : '手动签到'
      const next = record.retryAt ? `预计 ${stamp(record.retryAt)} 重试` : record.exhausted ? '本轮不再重试' : ''
      const note = [record.message, next].filter(Boolean).join(' · ')
      return `<article><div>${stamp(record.at, true)}<small>${source}</small></div>
        <div class="identity"><strong>${accountName(item)}</strong><small>${site.name}</small></div>
        <div class="outcome"><strong class="${record.status}">${recordLabels[record.status]}</strong>${note ? `<small>${escapeText(note)}</small>` : ''}</div>
        <div class="gain">${record.reward == null ? '—' : `+${amount(record.reward, site, reward)}`}</div></article>`
    }).join('') : '<p class="blank">暂无符合条件的签到记录</p>'}</div>
    ${pagination(pages)}`
}

function needsAttention(account) {
  return ['error', 'login'].includes(account.state) || !!account.refreshError || account.canRefresh === false
}

function matchesScope(account) {
  if (scope === 'login') return account.state === 'login'
  if (scope === 'issues') return needsAttention(account)
  if (scope === 'open') return account.state !== 'done'
  return true
}

function overview(accounts) {
  const done = accounts.filter(item => item.state === 'done').length
  const issues = accounts.filter(needsAttention).length
  const busy = accounts.filter(item => item.busy).length
  const filters = [['all', '全部', accounts.length], ['open', '未完成', accounts.length - done], ['issues', '需处理', issues]]
  const pendingLogin = accounts.filter(item => item.state === 'login').length
  if (pendingLogin || scope === 'login') filters.push(['login', '待登录', pendingLogin])
  return `<div class="overview">
    <div class="round"><span>本轮已签 <strong>${done}</strong> / ${accounts.length}</span>
      <progress max="${accounts.length}" value="${done}" aria-label="当前范围签到进度"></progress>
      ${busy ? `<span role="status">${busy} 个任务进行中</span>` : ''}</div>
    <div class="scopes" role="group" aria-label="账号状态">${filters.map(([value, label, count]) =>
      `<button data-action="scope" data-scope="${value}" aria-pressed="${scope === value}">${label} <b>${count}</b></button>`).join('')}</div>
  </div>`
}

function panel() {
  const groups = data.sites.map(site => ({ site, items: data.accounts.filter(item => item.siteId === site.id) }))
    .filter(group => group.items.length)
  if (selected && !groups.some(group => group.site.id === selected)) selected = ''
  const query = byId('search-accounts').value.trim().toLowerCase()
  const browsing = view === 'board' || view === 'accounts'
  const matching = groups.filter(group => !selected || selected === group.site.id).map(({ site, items }) => ({
    site, items: items.filter(item => !query || [item.display, item.alias, site.name, item.host ?? site.host]
      .some(value => value?.toLowerCase().includes(query))),
  }))
  const found = matching.flatMap(group => group.items)
  const visible = matching.map(({ site, items }) => ({ site, items: browsing ? items.filter(matchesScope) : items }))
    .filter(group => group.items.length)
  const available = visible.flatMap(group => group.items)
  const queryable = view === 'usage' ? visible.filter(group => group.site.rangeUsage !== false).flatMap(group => group.items) : []
  if (!queryable.some(item => item.id === usageAccount)) usageAccount = ''
  if (!available.some(item => item.id === filterAccount)) filterAccount = ''
  const accountFilter = usageAccount || filterAccount
  const items = accountFilter ? available.filter(item => item.id === accountFilter) : available
  visibleAccounts = items
  const issues = data.accounts.filter(needsAttention).length
  const next = Math.min(...data.accounts.map(item => item.nextRun ?? Infinity))
  const latest = Math.max(0, ...items.map(lastRefresh))
  byId('total').textContent = data.accounts.length
  byId('total').title = `${data.accounts.length} 个账号`
  byId('issues').textContent = issues ? `${issues} 需处理` : ''
  byId('last-update').textContent = items.length ? `上次刷新 ${refreshStamp(latest)}` : ''
  byId('last-update').title = '当前范围内最近一次成功更新余额或用量的时间（北京时间）'
  byId('organize').hidden = false
  byId('scheduler').hidden = !data.accounts.length
  byId('scheduler').innerHTML = Number.isFinite(next) ? next <= Date.now() ? '定时任务待执行' : `定时运行中<span>下次 ${stamp(next)}</span>`
    : data.accounts.some(item => item.auto) ? '定时已暂停<span>需登录</span>' : '未开启定时'
  byId('scheduler').title = '查看定时与记录（北京时间）'
  byId('scheduler').classList.toggle('enabled', Number.isFinite(next))
  byId('execute').dataset.site = selected
  const filtered = query || accountFilter || (browsing && scope !== 'all')
  byId('execute').innerHTML = `${icon('play')}${filtered ? '筛选签到' : selected ? '本渠道签到' : '立即签到'}`
  byId('execute').disabled = !items.some(item => !item.busy && !['done', 'login', 'inactive'].includes(item.state))
  byId('refresh-all').dataset.site = selected
  byId('refresh-all').disabled = !items.some(item => !item.busy && item.state !== 'login' && item.canRefresh !== false)
  const refresh = byId('refresh-settings')
  refresh.hidden = false
  refresh.classList.toggle('enabled', !!data.refreshMinutes)
  refresh.innerHTML = `${icon('clock')}${data.refreshMinutes ? `每 ${data.refreshMinutes} 分钟刷新` : '自动刷新'}`
  for (const key of ['add', 'refresh-all', 'execute']) byId(key).hidden = !data.accounts.length
  document.querySelector('.account-tools').hidden = !data.accounts.length && !privacy
  byId('compact').hidden = view !== 'board' || !data.accounts.length
  byId('compact').setAttribute('aria-pressed', String(compact))
  byId('privacy').setAttribute('aria-pressed', String(privacy))
  byId('privacy').title = privacy ? '退出隐私模式' : '隐藏账号和金额'
  byId('search-accounts').disabled = privacy
  byId('search-accounts').placeholder = privacy ? '隐私模式已开启' : '搜索账号、备注或渠道'
  byId('panel').classList.toggle('compact', compact && view === 'board')
  for (const tab of document.querySelectorAll('#tabs button')) tab.setAttribute('aria-pressed', tab.dataset.view === view)
  const channels = byId('channels')
  channels.hidden = !data.accounts.length
  if (!data.accounts.length) {
    byId('search-accounts').value = ''
    scope = 'all'
    return emptyPanel()
  }
  const nextChannels = `
    <button data-action="filter" aria-pressed="${!selected}">全部 ${data.accounts.length}</button>
    ${groups.map(({ site, items }) => `<button data-action="filter" data-site="${site.id}" aria-pressed="${site.id === selected}">${site.name} ${items.length}</button>`).join('')}`
  if (nextChannels !== channelMarkup) {
    const offset = channels.scrollLeft
    channels.innerHTML = nextChannels
    channelMarkup = nextChannels
    channels.scrollLeft = offset
  }
  const header = browsing && found.length ? overview(found) : ''
  if (!items.length) return `${header}<p class="blank">${found.length ? '当前状态下没有账号' : '没有匹配的账号'} <button class="text" data-action="reset-filters">清除筛选</button></p>`
  if (view === 'usage') {
    const sections = visible.map(({ site, items }) => {
      const targets = items.filter(item => !usageAccount || item.id === usageAccount)
      return targets.length ? usageGroup(site, targets) : ''
    })
    return [queryable.length ? usageControls(queryable) : '', ...sections].filter(Boolean)
  }
  if (view === 'history') return historyPanel(items, available)
  if (view === 'balances') return balancePanel(items, available)
  const weekly = view === 'board' && !selected ? weeklyOverview(items, filtered) : ''
  return [header, weekly, ...visible.map(({ site, items }) => group(site, items))].filter(Boolean)
}

function renderPanel() {
  const container = byId('panel')
  const sections = panel()
  if (typeof sections === 'string') {
    previousSections = []
    container.innerHTML = sections
    return
  }
  // Each section has one root, so an account update only replaces the affected groups.
  if (sections.length !== previousSections.length) {
    container.innerHTML = sections.join('')
  } else {
    sections.forEach((html, index) => {
      if (html !== previousSections[index]) container.children[index].outerHTML = html
    })
  }
  previousSections = sections
}

function render() {
  displayDay = beijing(Date.now()).slice(0, 10)
  const current = document.activeElement
  const focus = current?.closest('[data-id]')?.dataset.id
  const feedback = byId('feedback')
  if (data.login) {
    const site = data.sites.find(item => item.id === data.login.siteId)
    const destination = site.id === 'freegg' ? '「使用日志」' : site.profilePath === '/profile' ? '「个人资料」' : '官网首页'
    const instructions = {
      submitting: `正在登录 ${site.name}，等待官网确认…`,
      prompt: `请查看 ${site.name} 的登录提示，按需确认协议、完成验证或点击登录。进入${destination}后自动核对账号。`,
      waiting: `请在专用窗口登录 ${site.name} 并进入${destination}。确认身份后窗口会自动关闭。`,
      manual: `请在专用窗口完成 ${site.name} 登录和验证。进入${destination}后，手动关闭该窗口，插件会继续核对账号。`,
      verifying: '正在核对官网账号…',
      cancelled: '正在关闭登录窗口并清理本地数据…',
    }
    feedback.innerHTML = `<div class="notice"><span>${instructions[data.login.phase] ?? instructions.waiting}</span>${data.login.phase !== 'cancelled' ? '<button data-action="cancel">取消登录</button>' : ''}</div>`
  } else if (data.notice) {
    feedback.innerHTML = `<div class="notice${data.notice.startsWith('已导入 ') ? '' : ' error'}"><span>${escapeText(data.notice)}</span><button class="icon" aria-label="关闭提示" data-action="dismiss">${icon('close')}</button></div>`
  } else feedback.replaceChildren()
  byId('add').disabled = Boolean(data.login)
  byId('proxy-settings').disabled = false
  const expanded = [...document.querySelectorAll('.models[open]')].map(item => item.closest('article').dataset.id)
  renderPanel()
  for (const id of expanded) document.querySelector(`article[data-id="${id}"] .models`)?.setAttribute('open', '')
  if (focus && !dialog.open) document.querySelector(`#panel [data-id="${focus}"] [data-action="${current.dataset.action}"]`)?.focus({ preventScroll: true })
}

async function request(input = { action: 'list' }) {
  const mutating = input.action !== 'list'
  if (commandPending) return
  commandPending = mutating
  const index = ++lastRequest
  clearTimeout(timer)
  try {
    const response = await fetch('api', {
      method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(12000),
      headers: { 'Content-Type': 'application/json', 'X-Checkin-Page': pageKey },
      body: JSON.stringify({ ...input, recordsVersion: data?.recordsVersion,
        balanceVersion: view === 'balances' ? (data?.balanceChanges ? data.balanceVersion : null) : undefined,
        version: mutating || byId('offline') ? undefined : data?.version }),
    })
    if (index !== lastRequest) return
    if (response.status === 403) return location.reload()
    if (response.status === 204) {
      connectionFailures = 0
      busyDelay = Math.min(6000, busyDelay * 2)
      return
    }
    const snapshot = await response.json()
    if (index !== lastRequest) return
    if (!response.ok) throw new Error(snapshot.error)
    if (input.action === 'export-config') {
      const link = document.createElement('a')
      link.download = `magpie-checkin-${data.usageDate}.json`
      link.href = URL.createObjectURL(new Blob([JSON.stringify(snapshot)], { type: 'application/json' }))
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 30000)
      return
    }
    if (mutating) dialog.close()
    connectionFailures = 0
    busyDelay = 1500
    snapshot.records ??= data.records
    if (snapshot.balanceVersion === data?.balanceVersion) snapshot.balanceChanges ??= data?.balanceChanges
    data = snapshot
    render()
  } catch (error) {
    if (index !== lastRequest) return
    if (!mutating) connectionFailures++
    const message = error.name === 'Error' ? error.message : '插件服务连接中断，请稍后重试'
    if (dialog.open) byId('dialog-error').textContent = message
    else byId('feedback').innerHTML = `<div class="notice error" id="offline"><span>${escapeText(message)}</span><button data-action="list">重试</button></div>`
  } finally {
    if (index === lastRequest) {
      commandPending = false
      const busy = data?.login || data?.accounts.some(item => item.busy)
      const delay = connectionFailures ? Math.min(60000, 2000 * 2 ** Math.min(connectionFailures, 5)) : busy ? busyDelay : 60000
      if (!document.hidden) timer = setTimeout(() => request(), delay)
    }
  }
}

function showDialog(title, content) {
  byId('dialog-title').textContent = title
  byId('fields').innerHTML = content
  byId('dialog-error').textContent = ''
  if (!dialog.open) dialog.showModal()
}

function organize() {
  showDialog('排序与迁移', `<input hidden id="config-file" type="file" accept=".json,application/json">
    <div class="config-actions">
      <button data-action="export-config" ${data.accounts.length ? '' : 'disabled'}>${icon('download')}导出配置</button>
      <button data-action="choose-config">${icon('upload')}导入配置</button>
    </div>
    <p class="muted config-note">配置包含账号名称、备注、排序和定时设置。导入后需重新登录，代理、余额和历史记录仅留在本机。</p>
    ${data.accounts.length ? `<div class="order-heading"><h3>显示顺序</h3><small>展开渠道可调整账号顺序</small></div>
      <div id="order-list">${data.sites.map(site => {
        const accounts = data.accounts.filter(item => item.siteId === site.id)
        if (!accounts.length) return ''
        return `<section data-order-site="${site.id}"><div class="order-line">
          <button class="subtle" data-action="expand-order" aria-expanded="false">${mark(site)}<span>${site.name}</span><small>${accounts.length} 个账号</small>${icon('chevron')}</button>${moveButtons(site.name)}</div>
          <div class="order-accounts" hidden>${accounts.map(item => `<div class="order-line" data-order-account="${item.id}"><span>${accountName(item)}</span>${moveButtons(accountName(item))}</div>`).join('')}</div>
        </section>`
      }).join('')}</div><button class="primary wide" data-action="save-order">保存顺序</button>` : ''}`)
  if (byId('order-list')) {
    updateMoves(byId('order-list'))
    for (const accounts of dialog.querySelectorAll('.order-accounts')) updateMoves(accounts)
  }
}

function moveButtons(label) {
  return `<button data-action="move-up" aria-label="上移 ${label}">${icon('move')}</button><button data-action="move-down" aria-label="下移 ${label}">${icon('move')}</button>`
}

function updateMoves(list) {
  for (const row of list.children) {
    row.querySelector('[data-action=move-up]').disabled = !row.previousElementSibling
    row.querySelector('[data-action=move-down]').disabled = !row.nextElementSibling
  }
}

async function previewImport(input) {
  const file = input.files[0]
  if (!file) return
  try {
    if (file.size > 1024 * 1024 - 128) throw new Error('文件过大，请选择小于 1 MiB 的配置')
    const config = JSON.parse(await file.text())
    if (!dialog.open || !input.isConnected) return
    if (config?.format !== 'magpie-checkin-config-v1' || !Array.isArray(config.accounts)) throw new Error('配置文件格式不正确')
    showDialog('确认导入', `<p>文件包含 ${config.accounts.length} 个账号。已绑定的账号会跳过，新增账号需在此设备登录，登录后按导入的计划执行。</p>
      <p class="muted">${data.accounts.length ? '保留当前渠道顺序和全局刷新间隔，新账号按文件顺序追加。' : '将同时应用文件的渠道顺序和全局刷新间隔。'}</p>
      <div class="dialog-row"><button data-action="close">取消</button><button id="confirm-import" class="primary">确认导入</button></div>`)
    byId('confirm-import').onclick = () => request({ action: 'import-config', config })
  } catch (error) {
    if (!input.isConnected) return
    input.value = ''
    byId('dialog-error').textContent = error instanceof SyntaxError ? '无法解析配置文件' : error.message
  }
}

function aliasInput(alias) {
  return `<label>账号备注 <span class="muted">选填</span><input id="alias" maxlength="36" placeholder="例如，主账号" value="${escapeText(alias)}"></label>`
}

function proxyAddressInput(server) {
  return `<input id="proxy-address" aria-label="代理地址" autocomplete="off" spellcheck="false" maxlength="512" placeholder="http://127.0.0.1:7890" value="${escapeText(server)}">`
}

function proxyHint(mode) {
  if (mode === 'direct') return '此账号通过浏览器直连官网'
  if (mode === 'custom') return '仅此账号使用，支持 HTTP、HTTPS 和 SOCKS5，限免认证代理'
  return data.globalProxy ? `跟随插件全局代理 · ${data.globalProxy}` : '全局代理留空，当前跟随系统设置'
}

function proxyFields({ mode = 'global', server = '' } = {}) {
  return `<div class="proxy-fields">
    <span>代理</span><div class="proxy-options" role="group" aria-label="代理模式">
      ${Object.entries(proxyLabels).map(([key, label]) => `<button data-action="proxy-mode" data-mode="${key}" aria-pressed="${mode === key}">${label}</button>`).join('')}
    </div>
    <div id="custom-proxy" ${mode === 'custom' ? '' : 'hidden'}>${proxyAddressInput(server)}</div>
    <small id="proxy-hint">${escapeText(proxyHint(mode))}</small>
  </div>`
}

function selectedProxy() {
  const mode = dialog.querySelector('.proxy-options [aria-pressed="true"]').dataset.mode
  return mode === 'custom' ? { mode, server: byId('proxy-address').value.trim() } : { mode }
}

function globalProxyDialog() {
  showDialog('全局代理', `<label>代理地址 ${proxyAddressInput(data.globalProxy)}</label>
    <p class="muted">选择「全局代理」的账号从下次任务起使用此地址。留空跟随系统设置。支持免认证的 HTTP、HTTPS 和 SOCKS5 代理。</p>
    <button class="primary wide" data-action="set-global-proxy">保存设置</button>`)
}

function refreshDialog() {
  showDialog('自动刷新用量和余额', `<label>全局刷新间隔（分钟）
    <input id="refresh-minutes" type="number" min="0" max="1440" step="1" required value="${data.refreshMinutes}"></label>
    <small>填 0 关闭，开启后可设为 1 至 1440 分钟。</small>
    <p class="muted">插件服务运行时按账号依次刷新，不受当前渠道筛选影响。签到优先，忙碌或需登录的账号会跳过。账号较多时建议设置 15 分钟以上。</p>
    <p class="muted">FreeGG 当天确认到账后才刷新。AgentRouter 使用登录签到时保存的登录状态刷新。</p>
    <button class="primary wide" data-action="set-refresh">保存设置</button>`)
}

function loginHint(manual) {
  return manual
    ? '使用普通独立窗口。请完成官网验证和登录，按页面提示关闭该窗口，插件会继续核对账号。'
    : '完成登录后自动关窗核对账号。如果官网验证失败，请勾选手动模式后重试。'
}

function browserInput(site, account) {
  const browser = account?.browser ?? 'auto'
  const { emailOnly } = site
  const display = account?.display ?? ''
  const username = emailOnly && !display.includes('@') ? '' : display
  const options = { auto: '自动选择（Chrome / Edge / Chromium）', chrome: 'Google Chrome', edge: 'Microsoft Edge' }
  return `<div class="login-options" role="group" aria-label="登录方式">
      <button data-action="login-mode" data-mode="password" aria-pressed="true">账号密码</button>
      <button data-action="login-mode" data-mode="manual" aria-pressed="false">手动登录</button>
    </div>
    <div id="password-fields">
      <label>${emailOnly ? '登录邮箱' : '用户名或邮箱'}<input id="login-name" type="${emailOnly ? 'email' : 'text'}" required autocomplete="off" spellcheck="false" maxlength="512" value="${escapeText(username)}"></label>
      <label>密码<input id="login-pass" type="password" required autocomplete="off" maxlength="512"></label>
      <p class="muted">密码仅用于本次官网登录。如需验证，请在官网窗口完成。</p>
    </div>
    <label class="login-browser">登录浏览器<select id="browser">${Object.entries(options).map(([key, label]) => `<option value="${key}" ${browser === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <div id="manual-fields" hidden>
      <label class="check"><input type="checkbox" id="manual-close" ${site.manualClose ? 'checked' : ''}>手动关闭窗口兼容模式</label>
      <p class="muted" id="login-hint">${loginHint(site.manualClose)}</p>
    </div>`
}

function loginFields(site, account) {
  if (site.id !== 'agentrouter') return browserInput(site, account)
  return `<label>站点<select id="agent-host" ${account ? 'disabled' : ''}>
    <option value="agentrouter.org">国际站 · agentrouter.org</option>
    <option value="ps.air-outer.com" ${account?.host === 'ps.air-outer.com' ? 'selected' : ''}>国内站 · ps.air-outer.com</option>
  </select></label>
  <label>AgentRouter 账号<input id="agent-name" required autocomplete="off" maxlength="512" value="${escapeText(account?.display)}"></label>
  <label>密码<input id="agent-pass" type="password" required autocomplete="off" maxlength="512"></label>
  <label>系统访问令牌（可选）<input id="agent-token" type="password" autocomplete="off" maxlength="512"></label>
  <p class="muted">登录会触发签到。令牌留空即可使用登录状态刷新余额和累计用量。登录信息由系统凭据库保管。${account ? '重新登录会替换原凭据。' : ''}</p>`
}

function loginValues() {
  if (!byId('agent-host')) {
    const browser = byId('browser').value
    if (byId('password-fields').hidden) return { browser, manualClose: byId('manual-close').checked }
    const password = byId('login-pass').value
    byId('login-pass').value = ''
    return { browser, username: byId('login-name').value, password }
  }
  const fields = { host: byId('agent-host').value, username: byId('agent-name').value,
    password: byId('agent-pass').value, accessToken: byId('agent-token').value }
  byId('agent-pass').value = byId('agent-token').value = ''
  return fields
}

function loginButton(site) {
  return site.id === 'agentrouter' ? '登录并签到' : '登录'
}

function scheduleFields(account) {
  return `<label class="check"><input type="checkbox" id="auto" ${account.auto ? 'checked' : ''}>自动签到 <span class="muted">北京时间</span></label>
    <div id="schedule-fields" ${account.auto ? '' : 'hidden'}>
      <div class="timing">
        <label>每日时间<input type="time" required id="time" value="${account.time}"></label>
        <label>间隔（分钟）<input type="number" required min="1" max="1440" id="retry-minutes" value="${account.retryMinutes}"></label>
        <label>最多重试（次）<input type="number" required min="0" max="10" id="max-retries" value="${account.maxRetries}"></label>
      </div>
      <small>已过计划时间时补签本轮。失败后按间隔重试，填 0 次可关闭重试。</small>
    </div>`
}

function formValues() {
  return {
    proxy: selectedProxy(),
    pauseRefresh: byId('pause-refresh')?.checked,
    alias: byId('alias').value, auto: byId('auto').checked, time: byId('time').value,
    retryMinutes: Number(byId('retry-minutes').value), maxRetries: Number(byId('max-retries').value),
  }
}

function addAccount(siteId) {
  const site = data.sites.find(item => item.id === siteId) ?? data.sites[0]
  showDialog('添加账号', `
    <label>渠道<select id="site">${data.sites.map(site => `<option value="${site.id}" ${site.id === siteId ? 'selected' : ''}>${site.name} · ${site.host}</option>`).join('')}</select></label>
    ${aliasInput('')}
    ${proxyFields()}
    ${scheduleFields(site.defaults)}
    <div id="login-fields">${loginFields(site)}</div>
    <button class="primary wide" data-action="connect">${loginButton(site)}</button>`)
}

function relogin(account) {
  const site = data.sites.find(item => item.id === account.siteId)
  const proxy = dialog.open && dialog.querySelector('.proxy-options') ? selectedProxy() : account.proxy
  showDialog('重新登录', `<div data-id="${account.id}"><p>请在 ${site.name} 登录原账号 ${escapeText(account.display)}。核对成功后会替换旧的登录状态。</p>
    ${proxyFields(proxy)}
    ${loginFields(site, account)}<button class="primary wide" data-action="login">${loginButton(site)}</button></div>`)
}

function manage(account) {
  const site = data.sites.find(item => item.id === account.siteId)
  showDialog('管理账号', `<div data-id="${account.id}">
    <div class="who">${mark(site)}<span class="identity">${site.name}<small>${escapeText(account.display)}</small></span></div>
    ${aliasInput(account.alias)}
    ${proxyFields(account.proxy)}
    ${scheduleFields(account)}
    <label class="check"><input type="checkbox" id="pause-refresh" ${account.pauseRefresh ? 'checked' : ''}>暂停此账号的自动刷新</label>
    <p class="muted">最近检查 ${stamp(account.updated)} · ${nextText(account)}</p>
    ${account.message ? `<p class="error">${escapeText(account.message)}</p>` : ''}
    ${account.state === 'login' && !account.unbound && site.rangeUsage !== false ? `<p class="muted">复核原账号的身份和签到状态。通过后会恢复原有计划，已到期的计划会补签。</p><button class="wide" data-action="recheck">复核登录</button>` : ''}
    ${account.canRefresh === false ? '<p class="muted">下次登录签到后可刷新用量和余额，也可以现在重新登录。</p>' : ''}
    <div class="dialog-row"><button data-action="refresh" ${account.state === 'login' || account.canRefresh === false ? 'disabled' : ''}>刷新额度</button><button data-action="relogin" ${data.login ? 'disabled' : ''}>重新登录</button></div>
    <div class="dialog-row footer"><button class="danger text" data-action="confirm">移除账号</button><button class="primary" data-action="edit">保存设置</button></div>
  </div>`)
}

dialog.addEventListener('close', () => byId('fields').replaceChildren())

function resetList(accountId = '') {
  page = 0
  filterAccount = accountId
  filterResult = usageAccount = ''
  render()
  byId('panel').scrollTop = 0
}

byId('search-accounts').addEventListener('input', () => resetList())

function batch(action, siteId) {
  const targets = visibleAccounts.filter(item => !siteId || item.siteId === siteId)
  const ids = targets.map(item => item.id)
  return { action, siteId, ids }
}

document.addEventListener('change', event => {
  const { id, checked, value } = event.target
  if (id === 'config-file') return previewImport(event.target)
  if (id === 'auto') byId('schedule-fields').hidden = !checked
  if (['period', 'usage-account', 'start', 'end'].includes(id)) {
    if (id === 'usage-account') usageAccount = value
    else if (id === 'period') {
      if (value === 'custom') customRange = queryRange()
      period = value
    } else {
      customRange = { start: byId('start').value, end: byId('end').value }
      period = 'custom'
    }
    render()
    byId(id).focus({ preventScroll: true })
  }
  if (id === 'manual-close') byId('login-hint').textContent = loginHint(checked)
  if (id === 'site') {
    const site = data.sites.find(item => item.id === value)
    byId('dialog-error').textContent = ''
    byId('login-fields').innerHTML = loginFields(site)
    dialog.querySelector('[data-action="connect"]').innerHTML = loginButton(site)
    if (byId('time').value === byId('time').defaultValue) {
      byId('time').defaultValue = byId('time').value = site.defaults.time
    }
  }
  if (id === 'filter-account' || id === 'filter-result') {
    if (id === 'filter-account') filterAccount = value
    else filterResult = value
    page = 0
    render()
    byId(id).focus()
  }
})

document.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]')
  if (!button || commandPending) return
  const action = button.dataset.action
  const siteId = button.dataset.site
  const id = button.closest('[data-id]')?.dataset.id
  const account = data?.accounts.find(item => item.id === id)
  if (action === 'close') return dialog.close()
  if (action === 'privacy') {
    privacy = !privacy
    try { localStorage.setItem('privacy', String(privacy)) } catch {}
    byId('search-accounts').value = ''
    return resetList()
  }
  if (privacy && ['manage', 'relogin', 'proxy-settings', 'add', 'organize'].includes(action)) {
    return showDialog('隐私模式已开启', '<p>此操作会显示账号或连接信息。请先点击搜索框旁的眼睛图标退出隐私模式。</p>')
  }
  if (action === 'organize') return organize()
  if (action === 'choose-config') return byId('config-file').click()
  if (action === 'expand-order') {
    const list = button.closest('section').querySelector('.order-accounts')
    list.hidden = !list.hidden
    button.setAttribute('aria-expanded', String(!list.hidden))
    return
  }
  if (action === 'move-up' || action === 'move-down') {
    const row = button.closest('[data-order-account], [data-order-site]')
    const list = row.parentElement
    if (action === 'move-up') list.insertBefore(row, row.previousElementSibling)
    else list.insertBefore(row.nextElementSibling, row)
    updateMoves(list)
    const focus = button.disabled ? row.querySelector('button[data-action^="move-"]:enabled') : button
    focus?.focus()
    return
  }
  if (action === 'save-order') {
    const sites = [...dialog.querySelectorAll('[data-order-site]')].map(row => row.dataset.orderSite)
    const ids = [...dialog.querySelectorAll('[data-order-account]')].map(row => row.dataset.orderAccount)
    return request({ action: 'reorder', sites, ids })
  }
  if (action === 'compact') {
    compact = !compact
    try { localStorage.setItem('compact', String(compact)) } catch {}
    render()
    byId('panel').scrollTop = 0
    return
  }
  if (action === 'scope') {
    scope = button.dataset.scope
    resetList()
    document.querySelector(`[data-scope="${scope}"]`)?.focus({ preventScroll: true })
    return
  }
  if (action === 'reset-filters') {
    scope = 'all'
    byId('search-accounts').value = ''
    return resetList()
  }
  if (action === 'proxy-settings') return globalProxyDialog()
  if (action === 'refresh-settings') return refreshDialog()
  if (action === 'set-refresh') {
    const minutes = byId('refresh-minutes')
    if (minutes.reportValidity()) return request({ action, minutes: minutes.valueAsNumber })
    return
  }
  if (action === 'set-global-proxy') return request({ action, server: byId('proxy-address').value.trim() })
  if (action === 'login-mode') {
    const manual = button.dataset.mode === 'manual'
    for (const option of button.parentElement.children) option.setAttribute('aria-pressed', option === button)
    byId('manual-fields').hidden = !manual
    byId('password-fields').hidden = manual
    byId('login-name').disabled = byId('login-pass').disabled = manual
    if (manual) byId('login-pass').value = ''
    byId('dialog-error').textContent = ''
    dialog.querySelector('[data-action="connect"], [data-action="login"]').innerHTML = manual ? `打开官网登录${icon('arrow')}` : '登录'
    return
  }
  if (action === 'proxy-mode') {
    const mode = button.dataset.mode
    for (const option of dialog.querySelectorAll('.proxy-options button')) option.setAttribute('aria-pressed', option === button)
    byId('custom-proxy').hidden = mode !== 'custom'
    byId('proxy-hint').textContent = proxyHint(mode)
    byId('dialog-error').textContent = ''
    if (mode === 'custom') byId('proxy-address').focus()
    return
  }
  if (action === 'query') {
    if (!byId('start').reportValidity() || !byId('end').reportValidity()) return
    const target = id || usageAccount
    return request({ ...(target ? { action: 'usage', id: target } : batch('usage', selected)), ...queryRange() })
  }
  if (action === 'refresh-channel') {
    const ids = data.accounts.filter(item => item.siteId === siteId).map(item => item.id)
    const site = data.sites.find(item => item.id === siteId)
    if (site.rangeUsage === false) return request({ action: 'refresh', siteId, ids })
    if (!byId('start').reportValidity() || !byId('end').reportValidity()) return
    return request({ action: 'usage', siteId, ids, ...queryRange() })
  }
  if (['view', 'filter', 'records', 'schedule', 'usage', 'balances'].includes(action)) {
    if (action === 'view') view = button.dataset.view
    if (action === 'balances') view = 'balances'
    if (action === 'filter') selected = siteId || ''
    if (action === 'records' || action === 'schedule' || action === 'usage') {
      view = action === 'usage' ? 'usage' : 'history'
      selected = siteId || ''
    }
    resetList(action === 'balances' ? id : '')
    if (view === 'balances' && !data?.balanceChanges) request()
    const channel = document.querySelector('.channels [aria-pressed="true"]')
    channel?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (action === 'filter') channel?.focus({ preventScroll: true })
    if (action === 'records') document.querySelector('.records-header')?.scrollIntoView({ block: 'start' })
    return
  }
  if (action === 'prev' || action === 'next') {
    page += action === 'prev' ? -1 : 1
    if (view === 'balances') byId('panel').scrollTop = 0
    return render()
  }
  if (action === 'add') return addAccount(siteId || selected)
  if (action === 'connect' || action === 'edit' || action === 'login') {
    const invalid = dialog.querySelector('input:invalid')
    if (invalid) {
      if (invalid.closest('#schedule-fields')) byId('schedule-fields').hidden = false
      return invalid.reportValidity()
    }
  }
  if (action === 'connect') {
    selected = ''
    scope = 'all'
    byId('search-accounts').value = ''
    return request({ action: 'login', siteId: byId('site').value, ...loginValues(), ...formValues() })
  }
  if (action === 'relogin' && account) return relogin(account)
  if (action === 'login' && account) {
    return request({ action, id, proxy: selectedProxy(), ...loginValues() })
  }
  if (action === 'manage' && account) return manage(account)
  if (action === 'confirm' && account) {
    return showDialog('移除账号', `<p>移除 ${escapeText(account.alias || account.display)} 的本地记录和${account.siteId === 'agentrouter' ? '系统凭据' : '浏览器目录'}？</p>
      <div class="dialog-row footer" data-id="${id}"><button data-action="close">取消</button><button class="danger-fill" data-action="remove">确认移除</button></div>`)
  }
  if (action === 'auto' && account) return request({ action, id, auto: !account.auto })
  if (action === 'edit') return request({ action, id, ...formValues() })
  if (!id && ['claim', 'refresh'].includes(action)) return request(batch(action, siteId))
  request({ action, id, siteId })
})

document.addEventListener('visibilitychange', () => {
  clearTimeout(timer)
  if (!document.hidden) request()
})
request()
