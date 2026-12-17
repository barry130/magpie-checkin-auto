import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Accounts } from '../lib/accounts.mjs'
import { newApiStatus } from '../lib/new-api.mjs'
import { plan, settings } from '../lib/schedule.mjs'
import { siteFor } from '../lib/sites.mjs'

const site = siteFor('anyrouter')
const midnight = Date.parse('2027-01-01T00:00:00+08:00')
const minute = 60000
const yesterday = { checkin_date: '2026-12-31', quota_awarded: 12500000 }
const today = { checkin_date: '2027-01-01', quota_awarded: 12500000 }

function status(checked, records, channel = site) {
  return newApiStatus(channel, { stats: { checked_in_today: checked, records } }, 500000, midnight)
}

test('AnyRouter requires a matching flag and Beijing date even at the year boundary', () => {
  for (const result of [status(true, [yesterday]), status(true), status(false, [today]), status(undefined, [today])]) {
    assert.equal(result.state, 'confirming')
    assert.equal(result.reward, null)
  }
  assert.equal(status(false, [yesterday]).state, 'ready')
  const verified = status(true, [yesterday, today])
  assert.equal(verified.state, 'done')
  assert.equal(verified.reward, 25)
  assert.equal(verified.resetAt, midnight + 86400000)
  assert.equal(newApiStatus(site, { enabled: false }, 500000, midnight).state, 'inactive')
  assert.equal(status(true, [], siteFor('wududu')).state, 'done')
})

test('scheduled conflicts keep a bounded later retry and expire the next day', () => {
  const account = { ...settings(site), siteId: site.id, auto: true, ...status(true, [yesterday]) }
  const at = midnight + 65 * minute
  account.failure = { at, count: 2, until: account.resetAt }
  assert.deepEqual(plan(account, at), { nextRun: at + 30 * minute, retry: 2 })
  account.failure.count = 3
  assert.deepEqual(plan(account, at), { nextRun: midnight + 485 * minute, retry: 3 })
  assert.equal(plan({ ...account, state: 'ready' }, at).nextRun, at + 30 * minute)
  assert.equal(plan({ ...account, auto: false }, at).nextRun, null)
  assert.equal(plan({ ...account, maxRetries: 0 }, at).exhausted, true)
  account.failure.count = 4
  const tomorrow = account.resetAt + 5 * minute
  assert.deepEqual(plan(account, at), { nextRun: tomorrow, exhausted: true })
  assert.deepEqual(plan(account, account.resetAt), { nextRun: tomorrow })
})

function setup(t) {
  t.mock.method(Date, 'now', () => midnight + 6 * minute)
  const root = mkdtempSync(join(tmpdir(), 'magpie-anyrouter-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const saved = {
    id: randomUUID(), profile: randomUUID(), subject: 'test', siteId: site.id, auto: true,
    state: 'done', claimed: false, reward: null, resetAt: midnight + 86400000,
  }
  writeFileSync(join(root, 'accounts.json'), JSON.stringify([saved]))
  const manager = new Accounts(root)
  const current = () => manager.account(saved.id)
  const refresh = result => manager.finish(current(), { action: 'metrics' }, result, { balance: 10, totalCost: 1 })
  return { root, manager, current, refresh }
}

test('old unpaid done states reopen and background refresh can correct a stale result', t => {
  const { root, manager, current, refresh } = setup(t)
  assert.equal(current().state, 'pending')
  manager.finish(current(), { action: 'claim', schedule: {} }, status(true, [yesterday]), {})
  assert.equal(manager.records[0].status, 'confirming')
  assert.equal(current().failure.count, 1)
  refresh(status(true, [yesterday]))
  assert.equal(current().failure.count, 1)
  refresh(status(true, [today]))
  assert.equal(current().failure, null)
  assert.equal(current().state, 'done')
  refresh(status(false, [yesterday]))
  assert.equal(current().state, 'ready')
  assert.equal(current().reward, null)
  assert.equal(manager.records.length, 1)
  manager.finish(current(), { action: 'claim', schedule: {} }, { ...status(true, [today]), claimed: true }, {})
  refresh(status(true, [today]))
  assert.equal(current().claimed, true)
  assert.equal(manager.records[0].status, 'claimed')
  assert.equal(new Accounts(root).account(current().id).state, 'done')
})

test('a delayed ledger confirms only a matching submitted reward and only once', t => {
  const { manager, current, refresh } = setup(t)
  const submission = { ...status(true, [yesterday]), pendingReward: 25 }
  manager.finish(current(), { action: 'claim', schedule: {} }, submission, {})
  const original = manager.records[0]
  assert.equal(original.reward, null)
  refresh(status(true, [{ ...today, quota_awarded: 5000000 }]))
  assert.equal(manager.records[0].status, 'confirming')
  refresh(status(true, [today]))
  assert.equal(manager.records[0].status, 'claimed')
  assert.equal(manager.records[0].at, original.at)
  assert.equal(manager.records[0].reward, 25)
  assert.equal(manager.records[0].retryAt, null)
  manager.finish(current(), { action: 'claim' }, status(true, [today]), {})
  refresh(status(true, [today]))
  assert.equal(manager.records.length, 1)
})
