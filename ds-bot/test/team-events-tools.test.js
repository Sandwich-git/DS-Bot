import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const MINUTE = 60_000
const STALL = 10 * MINUTE
const CHIEF_SESSION = 'sess-chief'
const WORKER_SESSION = 'sess-worker'
const CHIEF = { agent: { id: CHIEF_SESSION } }
const WORKER = { agent: { id: WORKER_SESSION } }

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-team-tools-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotId: 'chief',
    revision: 1,
    bots: {
      chief: { id: 'chief', sessionId: CHIEF_SESSION, name: 'Chief', role: 'Chief of Staff', createdAt: 1 },
      worker: { id: 'worker', sessionId: WORKER_SESSION, name: 'Worker', role: 'worker', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  rt.teamEventsTickMs = 0
  rt.deliver = async () => 'exchange-1'
  rt.publishFeed = () => {}
  await rt.load()
  await new Promise(resolve => setTimeout(resolve, 60))
  let clock = Date.now()
  rt.teamEventsNow = () => clock
  const tool = name => rt.teamTools.find(definition => definition.name === name)
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    rt,
    tool,
    stop,
    setAt: (value) => { clock = value },
    now: () => clock,
    run: async (name, args, exec) => tool(name).execute(args, exec),
  }
}

function runningTask(rt, { botId = 'worker', sessionId = WORKER_SESSION, ref } = {}) {
  const created = rt.coordDb.createWork({
    botId,
    kind: 'task',
    status: 'queued',
    title: 'probe',
    ...(ref === undefined ? {} : { workRef: ref }),
  })
  rt.coordDb.rebindSession(created.work.workId, sessionId)
  rt.live.set(sessionId, { turn: 1, toolCount: 0, texts: [] })
  rt.coordDb.claimReady({ workId: created.work.workId, owner: 'test' })
  return rt.coordDb.getWork(created.work.workId)
}

test('the three team tools are offered to Bot sessions', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  for (const name of ['team_board', 'team_events', 'team_report_work']) {
    assert.equal(typeof bus.tool(name)?.execute, 'function', name)
  }
})

test('the board and the journal stay out of a worker Bot tool list', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  // Hidden, not merely refused: a Bot that may not use them must not pay for them in
  // every request's tool schema.
  const worker = bus.rt.hiddenSessionTools(WORKER_SESSION)
  const chief = bus.rt.hiddenSessionTools(CHIEF_SESSION)
  assert.equal(worker.has('team_board'), true)
  assert.equal(worker.has('team_events'), true)
  assert.equal(worker.has('team_report_work'), false)
  assert.equal(chief.has('team_board'), false)
  assert.equal(chief.has('team_events'), false)
})

test('a non Main Bot is refused with a readable reason', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  assert.match(await bus.run('team_board', {}, WORKER), /Only a Main Bot/)
  assert.match(await bus.run('team_events', {}, WORKER), /Only a Main Bot/)
})

test('team_board lists the running, the held and the stalled with their counts', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const working = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  // Push the progress clock back far enough that the board calls it stalled.
  const guard = bus.rt.coordDb.getWorkGuard(working.workId)
  bus.rt.coordDb.putWorkGuard({ ...guard, progressAt: bus.now() - 11 * MINUTE, nudges: 1 })
  const queued = bus.rt.coordDb.createWork({ botId: 'worker', kind: 'task', status: 'queued', title: 'later' })
  bus.rt.coordDb.rebindSession(queued.work.workId, 'sess-worker-2')
  bus.rt.coordDb.pauseWork(queued.work.workId, { status: 'needs_verification', reason: 'delivery_status_unreadable' })
  const board = JSON.parse(await bus.run('team_board', {}, CHIEF))
  assert.equal(board.counts.running, 1)
  assert.equal(board.counts.stalled, 1)
  assert.equal(board.counts.needsVerification, 1)
  const stalled = board.active.find(row => row.workId === working.workId)
  assert.equal(stalled.nudges, 1)
  assert.ok(stalled.stalledForMs >= STALL)
  assert.equal(stalled.bot, 'Worker')
  assert.equal(board.paused.length, 1)
  assert.equal(board.paused[0].reason, 'delivery_status_unreadable')
})

test('team_events pages forward with nextSince', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  bus.rt.coordDb.settleWork({ workId: work.workId, outcome: 'done', force: true, summary: 'ok' })
  await bus.rt.teamEventBusTick()
  const first = JSON.parse(await bus.run('team_events', { limit: 1 }, CHIEF))
  assert.equal(first.events.length, 1)
  assert.equal(first.nextSince, first.events[0].seq)
  const rest = JSON.parse(await bus.run('team_events', { since: first.nextSince }, CHIEF))
  assert.ok(rest.events.length >= 1)
  assert.equal(rest.events[0].bot, 'Worker')
  const filtered = JSON.parse(await bus.run('team_events', { kind: 'work.started' }, CHIEF))
  assert.deepEqual(filtered.events.map(event => event.kind), ['work.started'])
  // The kind list is checked in the body, not by an enum in the schema: the enum would cost
  // every request that carries this tool.
  assert.match(await bus.run('team_events', { kind: 'nope' }, CHIEF), /Unknown event kind/)
  assert.match(await bus.run('team_events', { bot: 'Nobody' }, CHIEF), /No Bot named/)
})

test('team_report_work records the report and restarts the check-in window', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const anchor = bus.rt.coordDb.getWorkGuard(work.workId).progressAt
  bus.setAt(anchor + STALL)
  const reply = await bus.run('team_report_work', {
    work_ref: work.workId,
    status: 'blocked',
    note: 'waiting on the API key the user has not sent',
  }, WORKER)
  assert.match(reply, /as blocked/)
  const guard = bus.rt.coordDb.getWorkGuard(work.workId)
  assert.equal(guard.reportStatus, 'blocked')
  // One line carries the blocker when the report is blocked.
  assert.equal(guard.reportBlocker, 'waiting on the API key the user has not sent')
  const reported = bus.rt.coordDb.listTeamEvents({ kind: 'work.reported' })
  assert.equal(reported.length, 1)
  assert.equal(reported[0].payload.status, 'blocked')
  // The report is progress: no check-in at the old deadline.
  await bus.rt.teamEventBusTick()
  assert.equal(bus.rt.coordDb.listTeamEvents({ kind: 'work.stalled' }).length, 0)
  const board = JSON.parse(await bus.run('team_board', {}, CHIEF))
  assert.equal(board.active.find(row => row.workId === work.workId).report.status, 'blocked')
})

test('team_report_work refuses a work that belongs to another Bot', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt, { botId: 'chief' })
  assert.match(await bus.run('team_report_work', { work_ref: work.workId, status: 'working' }, WORKER), /Only the Bot doing this work/)
  await assert.rejects(
    bus.run('team_report_work', { work_ref: work.workId, status: 'later' }, CHIEF),
    /must be one of/,
  )
  assert.match(await bus.run('team_report_work', { work_ref: 'nope', status: 'working' }, CHIEF), /no work/i)
})

test('the board hides a settled work and its guard is dropped', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  bus.rt.coordDb.settleWork({ workId: work.workId, outcome: 'done', force: true, summary: 'ok' })
  await bus.rt.teamEventBusTick()
  const board = JSON.parse(await bus.run('team_board', {}, CHIEF))
  assert.equal(board.active.some(row => row.workId === work.workId), false)
  assert.equal(board.paused.some(row => row.workId === work.workId), false)
  assert.equal(bus.rt.coordDb.getWorkGuard(work.workId), undefined)
})

test('the board counts a work chain once, not once per running row', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const root = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  // A sibling under the same root chain, also running.
  const sibling = bus.rt.coordDb.createWork({ botId: 'worker', kind: 'task', status: 'queued', title: 'sibling', parentWorkId: root.workId })
  bus.rt.coordDb.rebindSession(sibling.work.workId, 'sess-worker-2')
  bus.rt.live.set('sess-worker-2', { turn: 1, toolCount: 0, texts: [] })
  bus.rt.coordDb.claimReady({ workId: sibling.work.workId, owner: 'test' })
  await bus.rt.teamEventBusTick()
  const board = JSON.parse(await bus.run('team_board', {}, CHIEF))
  assert.equal(board.counts.running, 1)
  assert.equal(board.active.filter(row => row.status === 'running').length, 1)
})

test('a follow-up after a terminal parent delegates successfully, re-parented', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const parent = bus.rt.coordDb.createWork({ botId: 'chief', kind: 'task', status: 'queued', title: 'done parent' })
  bus.rt.coordDb.rebindSession(parent.work.workId, 'sess-parent')
  bus.rt.coordDb.claimReady({ workId: parent.work.workId, owner: 'test' })
  bus.rt.coordDb.settleWork({ workId: parent.work.workId, outcome: 'done', force: true, summary: 'ok' })
  const opened = bus.rt.openCall({
    workId: 'w-followup',
    callerBotId: 'chief',
    calleeBotId: 'worker',
    parentWorkId: parent.work.workId,
    title: 'follow-up task',
  })
  assert.equal(opened.workId, 'w-followup')
  const child = bus.rt.coordDb.getWork('w-followup')
  assert.ok(child !== undefined)
  assert.notEqual(child.parentWorkId, parent.work.workId)
})
