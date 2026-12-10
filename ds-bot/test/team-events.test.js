import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const MINUTE = 60_000
const STALL = 10 * MINUTE
const CHIEF = 'chief'
const WORKER = 'worker'

// A fresh runtime on its own home, with a two-Bot team seeded before any work exists, and
// the tick timer switched off so the test drives every observation itself.
async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-team-events-'))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  rt.teamEventsTickMs = 0
  const sent = []
  const feed = []
  rt.deliver = async (message) => { sent.push(message); return 'exchange-1' }
  rt.publishFeed = (event, data) => { feed.push([event, data]) }
  await rt.load()
  rt.state.mainBotIds = [CHIEF]
  rt.state.bots[CHIEF] = { id: CHIEF, name: 'Chief', role: 'Chief of Staff', createdAt: 1 }
  rt.state.bots[WORKER] = { id: WORKER, name: 'Worker', role: 'worker', createdAt: 2 }
  // The startup sweep settles works it cannot place; let it finish before this test's works,
  // then pin the bus clock to the real one so `claimed_at` and the bus agree on "now".
  await new Promise(resolve => setTimeout(resolve, 60))
  let clock = Date.now()
  rt.teamEventsNow = () => clock
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    rt,
    sent,
    feed,
    stop,
    advance: (ms) => { clock += ms },
    setAt: (value) => { clock = value },
    now: () => clock,
    progressAtOf: (workId) => rt.coordDb.getWorkGuard(workId)?.progressAt,
    events: () => rt.coordDb.listTeamEvents({ limit: 500 }),
    kinds: () => rt.coordDb.listTeamEvents({ limit: 500 }).map(event => event.kind),
    nudges: () => sent.filter(message => message.role === 'work_nudge'),
    alerts: () => sent.filter(message => message.role === 'work_alert'),
  }
}

// A task work already claimed, with a live turn in its session: a Bot genuinely working.
function runningTask(rt, { sessionId = 's1' } = {}) {
  const created = rt.coordDb.createWork({ botId: WORKER, kind: 'task', status: 'queued', title: 'probe' })
  rt.coordDb.rebindSession(created.work.workId, sessionId)
  rt.live.set(sessionId, { turn: 1, toolCount: 0, texts: [] })
  rt.coordDb.claimReady({ workId: created.work.workId, owner: 'test' })
  return rt.coordDb.getWork(created.work.workId)
}

// A running work whose session has no live turn: the Bot is idle while the work says running.
function idleTask(rt, { sessionId = 's1' } = {}) {
  const created = rt.coordDb.createWork({ botId: WORKER, kind: 'task', status: 'queued', title: 'probe' })
  rt.coordDb.rebindSession(created.work.workId, sessionId)
  rt.coordDb.claimReady({ workId: created.work.workId, owner: 'test' })
  return rt.coordDb.getWork(created.work.workId)
}

test('a status transition becomes exactly one event, however often the bus looks', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const created = bus.rt.coordDb.createWork({ botId: WORKER, kind: 'task', status: 'queued', title: 'probe' })
  await bus.rt.teamEventBusTick()
  bus.rt.coordDb.rebindSession(created.work.workId, 's1')
  bus.rt.live.set('s1', { turn: 1 })
  bus.rt.coordDb.claimReady({ workId: created.work.workId, owner: 'test' })
  await bus.rt.teamEventBusTick()
  await bus.rt.teamEventBusTick()
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.queued', 'work.started'])
  assert.equal(bus.events()[1].fromStatus, 'queued')
  assert.equal(bus.events()[1].workId, created.work.workId)
})

test('a settle the bus missed while it was down is recorded on the next tick', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  // Nothing tells the bus: settle through the coordination database only.
  bus.rt.coordDb.settleWork({ workId: work.workId, outcome: 'done', force: true, summary: 'ok' })
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.started', 'work.done'])
  assert.equal(bus.events().at(-1).payload.recovered, true)
})

test('one millisecond short of ten minutes is quiet, ten minutes gets one check-in', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const anchor = bus.progressAtOf(work.workId)
  bus.setAt(anchor + STALL - 1)
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.started'])
  assert.equal(bus.nudges().length, 0)
  bus.setAt(anchor + STALL)
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.started', 'work.stalled'])
  assert.equal(bus.nudges().length, 1)
  assert.equal(bus.nudges()[0].toId, WORKER)
  assert.equal(bus.events().at(-1).payload.nudgeIndex, 1)
})

test('a second ten minutes nudges again, then escalates once', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const anchor = bus.progressAtOf(work.workId)
  bus.setAt(anchor + STALL)
  await bus.rt.teamEventBusTick()
  bus.setAt(anchor + 2 * STALL)
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.started', 'work.stalled', 'work.stalled', 'work.escalated'])
  assert.equal(bus.nudges().length, 2)
  assert.deepEqual(bus.alerts().map(message => message.toId), [CHIEF])
  assert.equal(bus.events().at(-1).payload.reason, 'stalled_twice')
})

test('after two check-ins the bus goes quiet and never kills or redispatchs', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const anchor = bus.progressAtOf(work.workId)
  bus.setAt(anchor + STALL)
  await bus.rt.teamEventBusTick()
  bus.setAt(anchor + 2 * STALL)
  await bus.rt.teamEventBusTick()
  const before = bus.sent.length
  bus.setAt(anchor + 3 * STALL)
  await bus.rt.teamEventBusTick()
  bus.setAt(anchor + 4 * STALL)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.sent.length, before)
  assert.equal(bus.rt.coordDb.getWork(work.workId).status, 'running')
  assert.deepEqual(bus.rt.coordDb.peekReady({ limit: 10 }), [])
  assert.equal(bus.kinds().filter(kind => kind === 'work.escalated').length, 1)
})

test('progress restarts the window without clearing the nudge count', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const anchor = bus.progressAtOf(work.workId)
  bus.setAt(anchor + STALL)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.nudges().length, 1)
  // A new turn is the progress signal a work row carries.
  bus.rt.coordDb.recordActiveTurn(work.workId, 2)
  await bus.rt.teamEventBusTick()
  const movedTo = bus.progressAtOf(work.workId)
  assert.ok(movedTo > anchor)
  bus.setAt(movedTo + STALL - 1)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.nudges().length, 1)
  bus.setAt(movedTo + STALL)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.nudges().length, 2)
  assert.equal(bus.events().filter(event => event.kind === 'work.escalated').length, 1)
  assert.equal(bus.events().filter(event => event.kind === 'work.stalled').at(-1).payload.nudgeIndex, 2)
})

test('a foreground work is escalated without any message to its chat', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const created = bus.rt.coordDb.createWork({ botId: WORKER, kind: 'foreground', status: 'running', sessionId: 'fg1' })
  bus.rt.live.set('fg1', { turn: 1 })
  await bus.rt.teamEventBusTick()
  bus.setAt(bus.progressAtOf(created.work.workId) + STALL)
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.nudges(), [])
  assert.equal(bus.events().find(event => event.kind === 'work.stalled').payload.nudged, false)
  assert.equal(bus.events().find(event => event.kind === 'work.escalated').payload.reason, 'stalled_unattended')
  assert.equal(bus.alerts().length, 1)
  assert.equal(bus.rt.coordDb.getWork(created.work.workId).status, 'running')
})

test('a group work driven by its relay is never messaged either', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const created = bus.rt.coordDb.createWork({
    botId: WORKER,
    kind: 'room_work',
    status: 'running',
    roomId: 'r1',
    originKind: 'group',
    sessionId: 'g1',
  })
  bus.rt.live.set('g1', { turn: 1 })
  await bus.rt.teamEventBusTick()
  bus.setAt(bus.progressAtOf(created.work.workId) + STALL)
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.nudges(), [])
  assert.equal(bus.alerts().length, 1)
  assert.equal(bus.rt.coordDb.getWork(created.work.workId).status, 'running')
})

test('a running work with nothing running in its session is orphaned and woken once', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  idleTask(bus.rt)
  bus.advance(61_000)
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.started', 'work.orphaned'])
  assert.equal(bus.nudges().length, 1)
  assert.match(bus.nudges()[0].text, /marked running but nothing is running/)
  // Woken, but nothing moved: the next look escalates instead of waking again.
  bus.advance(STALL)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.events().at(-1).kind, 'work.escalated')
  assert.equal(bus.events().at(-1).payload.reason, 'orphaned_no_progress')
  assert.equal(bus.nudges().length, 1)
})

test('a wake that cannot be delivered escalates in the same tick', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  idleTask(bus.rt)
  bus.rt.deliver = async () => { throw new Error('Unknown Bot worker') }
  bus.advance(61_000)
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.started', 'work.orphaned', 'work.escalated'])
  assert.equal(bus.events().at(-1).payload.reason, 'orphaned_wake_failed')
})

test('a work held for verification is told once, to the deciders only', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const created = bus.rt.coordDb.createWork({ botId: WORKER, kind: 'task', status: 'queued', title: 'probe' })
  bus.rt.coordDb.rebindSession(created.work.workId, 's1')
  bus.rt.coordDb.pauseWork(created.work.workId, { status: 'needs_verification', reason: 'delivery_status_unreadable' })
  await bus.rt.teamEventBusTick()
  await bus.rt.teamEventBusTick()
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.needs_verification'])
  assert.equal(bus.alerts().length, 1)
  assert.equal(bus.nudges().length, 0)
})

test('a work paused for making no progress is escalated once', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const created = bus.rt.coordDb.createWork({ botId: WORKER, kind: 'task', status: 'queued', title: 'probe' })
  bus.rt.coordDb.rebindSession(created.work.workId, 's1')
  bus.rt.coordDb.pauseWork(created.work.workId, { reason: 'no_progress' })
  await bus.rt.teamEventBusTick()
  await bus.rt.teamEventBusTick()
  assert.deepEqual(bus.kinds(), ['work.paused', 'work.escalated'])
  assert.equal(bus.events().at(-1).payload.reason, 'paused_no_progress')
  assert.equal(bus.alerts().length, 1)
})

test('a read-only host writes nothing at all', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  runningTask(bus.rt)
  bus.rt.readOnly = () => 'the team is read-only here'
  const result = await bus.rt.teamEventBusTick()
  assert.equal(result.events, 0)
  assert.deepEqual(bus.kinds(), [])
  assert.deepEqual(bus.rt.coordDb.listWorkGuards({}), [])
})

test('every appended event reaches the feed once', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const appended = bus.events()
  assert.equal(bus.feed.length, appended.length)
  assert.deepEqual(bus.feed.map(([event]) => event), appended.map(() => 'team.event'))
  assert.deepEqual(bus.feed.map(([, data]) => data.seq), appended.map(event => event.seq))
})

test('a failing delivery never stops the bus or changes the work', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  bus.rt.deliver = async () => { throw new Error('no session') }
  await bus.rt.teamEventBusTick()
  bus.advance(STALL)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.rt.coordDb.getWork(work.workId).status, 'running')
  bus.advance(1_000)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.rt.coordDb.getWork(work.workId).status, 'running')
  assert.equal(bus.rt.coordDb.getWork(work.workId).error, null)
})

test('the timer can be switched off while manual ticks keep working', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  runningTask(bus.rt)
  assert.equal(bus.rt.teamEventsTickMs, 0)
  const manual = await bus.rt.teamEventBusTick()
  assert.equal(manual.events, 1)
})

test('an active turn with steady tool output for 16 minutes is never stalled', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const entry = bus.rt.live.get('s1')
  // A tool returns every two minutes: real, fresh activity inside one turn.
  for (let step = 1; step <= 8; step += 1) {
    bus.setAt(bus.now() + 2 * MINUTE)
    entry.toolCount += 1
    entry.workToolCount += 1
    await bus.rt.teamEventBusTick()
  }
  assert.equal(bus.rt.coordDb.listTeamEvents({ kind: 'work.stalled' }).length, 0)
  assert.ok(bus.progressAtOf(work.workId) > bus.now() - 2 * MINUTE, 'progress_at keeps moving')
})

test('a single long-running tool is heartbeated, not stalled', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const entry = bus.rt.live.get('s1')
  // A 12-minute tool: no output, but the tool call is still in flight.
  entry.calls = new Map([['c1', { name: 'run_code', args: '{}', seq: 1 }]])
  for (let step = 1; step <= 13; step += 1) {
    bus.setAt(bus.now() + MINUTE)
    await bus.rt.teamEventBusTick()
  }
  assert.equal(bus.rt.coordDb.listTeamEvents({ kind: 'work.stalled' }).length, 0)
})

test('a live turn with no output or heartbeat for eleven minutes stalls', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  const anchor = bus.progressAtOf(work.workId)
  bus.setAt(anchor + 11 * MINUTE)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.rt.coordDb.listTeamEvents({ kind: 'work.stalled' }).length, 1)
})

test('a settled work produces no stall/escalation and its guard is dropped', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const work = runningTask(bus.rt)
  await bus.rt.teamEventBusTick()
  assert.ok(bus.rt.coordDb.getWorkGuard(work.workId) !== undefined)
  bus.rt.coordDb.settleWork({ workId: work.workId, outcome: 'done', force: true, summary: 'ok' })
  await bus.rt.teamEventBusTick()
  await bus.rt.teamEventBusTick()
  await bus.rt.teamEventBusTick()
  const kinds = bus.kinds()
  assert.ok(kinds.includes('work.done'))
  assert.equal(kinds.filter(kind => kind === 'work.stalled' || kind === 'work.escalated').length, 0)
  assert.equal(bus.rt.coordDb.getWorkGuard(work.workId), undefined)
})

test('progress after a stall clears the escalation and records recovery', async (t) => {
  const bus = await start()
  t.after(bus.stop)
  const created = bus.rt.coordDb.createWork({ botId: WORKER, kind: 'foreground', status: 'running', sessionId: 'fg1' })
  bus.rt.live.set('fg1', { turn: 1, toolCount: 0, texts: [] })
  await bus.rt.teamEventBusTick()
  const anchor = bus.progressAtOf(created.work.workId)
  bus.setAt(anchor + STALL)
  await bus.rt.teamEventBusTick()
  assert.ok(bus.rt.coordDb.getWorkGuard(created.work.workId).escalatedAt !== null)
  assert.equal(bus.rt.coordDb.listTeamEvents({ kind: 'work.escalated' }).length, 1)
  // A tool returns: real progress undoes the escalation.
  const entry = bus.rt.live.get('fg1')
  entry.toolCount += 1
  bus.setAt(anchor + STALL + MINUTE)
  await bus.rt.teamEventBusTick()
  assert.equal(bus.rt.coordDb.getWorkGuard(created.work.workId).escalatedAt, null)
  assert.equal(bus.rt.coordDb.listTeamEvents({ kind: 'work.recovered' }).length, 1)
  assert.equal(bus.rt.coordDb.listTeamEvents({ kind: 'work.escalated' }).length, 1)
})
