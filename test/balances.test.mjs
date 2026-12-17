import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Accounts } from '../lib/accounts.mjs'

function setup(t, entries, run) {
  const root = mkdtempSync(join(tmpdir(), 'magpie-balances-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const accounts = entries.map((entry, index) => ({
    id: randomUUID(), profile: randomUUID(), subject: String(index).padStart(64, '0'), display: 'Account ' + index,
    siteId: 'anyrouter', auto: false, state: 'ready', ...entry,
  }))
  writeFileSync(join(root, 'accounts.json'), JSON.stringify(accounts))
  const manager = new Accounts(root, run)
  const current = (index = 0) => manager.account(accounts[index].id)
  const refresh = (balance, index = 0) => manager.finish(current(index), { action: 'metrics' }, {}, { balance })
  return { root, manager, current, refresh }
}

test('first read sets a baseline, missing and identical reads are ignored, zero and small amounts are recorded', t => {
  const { root, manager, current, refresh } = setup(t, [{}])
  refresh(0.1 + 0.2)
  refresh(0.3)
  refresh(null)
  refresh(NaN)
  manager.finish(current(), { action: 'metrics' }, { state: 'error', message: 'offline' }, {})
  assert.equal(current().balance, 0.3)
  assert.equal(current().balanceChanges, undefined)
  refresh(0)
  refresh(0.000002)
  refresh(0.000002)
  const restored = new Accounts(root).account(current().id)
  assert.deepEqual(restored.balanceChanges.map(({ before, after, source }) => [before, after, source]), [
    [0, 0.000002, 'metrics'], [0.3, 0, 'metrics'],
  ])
  assert.equal(manager.records.length, 0)
})

test('one claim separates prior changes from the post-claim reading even when the net change is zero', async t => {
  const { manager, current, refresh } = setup(t, [{ balance: 100 }], async ({ report, beforeClaim }) => {
    report({ balance: 75 })
    beforeClaim()
    report({ balance: 100 })
    return { state: 'done', claimed: true, reward: 25, resetAt: Date.now() + 3600000 }
  })
  const finished = new Promise(resolve => { manager.onScheduleChange = () => { if (!manager.running) resolve() } })
  manager.command({ action: 'claim', id: current().id })
  await finished
  refresh(100)
  assert.deepEqual(current().balanceChanges.map(({ before, after, source }) => [before, after, source]), [
    [75, 100, 'manual'], [100, 75, 'beforeClaim'],
  ])
  assert.equal(manager.records.length, 1)
  assert.equal(manager.records[0].reward, 25)
})

test('old accounts use cached balances, history loads on demand and is excluded from configuration', t => {
  const { manager, current, refresh } = setup(t, [{ balance: 3 }, { siteId: 'apifuli', balance: 10 }])
  const initial = manager.snapshot()
  refresh(2)
  refresh(11, 1)
  const board = manager.snapshot()
  assert.notEqual(board.balanceVersion, initial.balanceVersion)
  assert.equal(board.balanceChanges, undefined)
  assert.equal(board.accounts[0].balanceChanges, undefined)
  const details = manager.snapshot(board.version, board.recordsVersion, null)
  assert.equal(details.balanceChanges.length, 2)
  assert.ok(details.balanceChanges[0].at >= details.balanceChanges[1].at)
  assert.equal(details.records, undefined)
  assert.equal(manager.snapshot(details.version, details.recordsVersion, details.balanceVersion), null)
  refresh(2)
  const same = manager.snapshot(details.version, details.recordsVersion, details.balanceVersion)
  assert.equal(same.balanceChanges, undefined)
  assert.equal(same.balanceVersion, details.balanceVersion)
  assert.equal(manager.exportConfig().accounts[0].balanceChanges, undefined)
  const remaining = manager.command({ action: 'remove', id: current().id, balanceVersion: same.balanceVersion })
  assert.deepEqual(remaining.balanceChanges.map(item => item.accountId), [current(1).id])
})

test('the retention limit applies per account and covers both direct and daily allowance updates', t => {
  const { manager, current } = setup(t, [{ siteId: 'agentrouter', balance: 0 }, { siteId: 'freegg', balance: 0 }])
  const { balanceLimit } = manager.snapshot()
  manager.finish(current(1), { action: 'refresh' }, { state: 'done', balance: 5, reward: 5, resetAt: Date.now() + 3600000 }, {})
  for (let i = 1; i <= balanceLimit + 1; i++) {
    manager.finish(current(), { action: 'refresh' }, { balance: i }, {})
  }
  assert.equal(current().balanceChanges.length, balanceLimit)
  assert.equal(current().balanceChanges.at(-1).before, 1)
  assert.equal(current().balanceChanges[0].after, balanceLimit + 1)
  assert.equal(current(1).balanceChanges.length, 1)
  assert.equal(current(1).balanceChanges[0].after, 5)
})
