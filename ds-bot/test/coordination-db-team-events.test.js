import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCoordinationDb } from '../src/host/coordination-db.js'

const tempDirs = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-team-events-db-'))
  tempDirs.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})

const open = (home, options = {}) => openCoordinationDb({ home, now: () => 1_000, ...options })

const tableNames = (path) => {
  const raw = new DatabaseSync(path)
  try {
    return raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'team_%' ORDER BY name").all().map(row => row.name)
  } finally {
    raw.close()
  }
}

test('a fresh database gets both team event tables', (t) => {
  const home = tempDir()
  const db = open(home)
  t.after(() => db.close())
  assert.deepEqual(tableNames(join(home, 'coordination.sqlite')), ['team_events', 'team_work_guard'])
  assert.equal(db.schemaVersion(), 4)
})

test('an existing v4 database gains the tables without a version bump', (t) => {
  const home = tempDir()
  const path = join(home, 'coordination.sqlite')
  open(home).close()
  // A database written before the bus existed: same version, no team tables.
  const raw = new DatabaseSync(path)
  raw.exec('DROP TABLE team_events; DROP TABLE team_work_guard;')
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 4)
  raw.close()
  assert.deepEqual(tableNames(path), [])

  const db = open(home)
  t.after(() => db.close())
  assert.equal(db.schemaVersion(), 4)
  assert.deepEqual(tableNames(path), ['team_events', 'team_work_guard'])
  // A read-only opener keeps working: the version it checks never moved.
  const readonly = open(home, { readonly: true })
  t.after(() => readonly.close())
  assert.deepEqual(readonly.listTeamEvents({}), [])
})

test('appendTeamEvent deduplicates on its key and stamps a monotonic seq', (t) => {
  const home = tempDir()
  const db = open(home)
  t.after(() => db.close())
  const first = db.appendTeamEvent({ kind: 'work.queued', workId: 'w1', botId: 'b1', dedupKey: 'w1:1' })
  const again = db.appendTeamEvent({ kind: 'work.queued', workId: 'w1', botId: 'b1', dedupKey: 'w1:1' })
  const second = db.appendTeamEvent({ kind: 'work.started', workId: 'w1', botId: 'b1', dedupKey: 'w1:2' })
  assert.equal(first.inserted, true)
  assert.equal(again.inserted, false)
  assert.equal(second.inserted, true)
  assert.ok(second.event.seq > first.event.seq)
  // The ignored insert still burns a rowid: seq has gaps, callers page by `> since`.
  assert.equal(db.listTeamEvents({}).length, 2)
})

test('listTeamEvents pages forward from a cursor and filters by kind and bot', (t) => {
  const home = tempDir()
  const db = open(home)
  t.after(() => db.close())
  db.appendTeamEvent({ kind: 'work.queued', workId: 'w1', botId: 'b1', dedupKey: 'w1:1' })
  db.appendTeamEvent({ kind: 'work.started', workId: 'w1', botId: 'b1', dedupKey: 'w1:2' })
  db.appendTeamEvent({ kind: 'work.queued', workId: 'w2', botId: 'b2', dedupKey: 'w2:1' })
  const first = db.listTeamEvents({ limit: 2 })
  assert.equal(first.length, 2)
  const rest = db.listTeamEvents({ since: first[1].seq, limit: 10 })
  assert.deepEqual(rest.map(event => event.workId), ['w2'])
  assert.deepEqual(db.listTeamEvents({ kind: 'work.started' }).map(event => event.workId), ['w1'])
  assert.deepEqual(db.listTeamEvents({ botId: 'b2' }).map(event => event.workId), ['w2'])
})

test('markTeamEventDelivered flips only the row still pending', (t) => {
  const home = tempDir()
  const db = open(home)
  t.after(() => db.close())
  const { event } = db.appendTeamEvent({ kind: 'work.stalled', workId: 'w1', botId: 'b1', dedupKey: 'w1:1' })
  assert.equal(db.listUndeliveredTeamEvents({}).length, 1)
  assert.equal(db.markTeamEventDelivered(event.seq, 2_000), true)
  assert.equal(db.markTeamEventDelivered(event.seq, 3_000), false)
  assert.equal(db.listUndeliveredTeamEvents({}).length, 0)
  assert.equal(db.listTeamEvents({})[0].deliveredAt, 2_000)
})

test('the guard row upserts whole and keeps its event cursor', (t) => {
  const home = tempDir()
  const db = open(home)
  t.after(() => db.close())
  const first = db.putWorkGuard({ workId: 'w1', botId: 'b1', seenStatus: 'queued', eventSeq: 1, progressAt: 10, progressKey: 'a' })
  assert.equal(first.seenStatus, 'queued')
  assert.equal(first.nudges, 0)
  const second = db.putWorkGuard({ workId: 'w1', botId: 'b1', seenStatus: 'running', eventSeq: 2, progressAt: 20, progressKey: 'b', nudges: 1, lastNudgeAt: 15 })
  assert.equal(second.seenStatus, 'running')
  assert.equal(second.eventSeq, 2)
  assert.equal(second.nudges, 1)
  assert.equal(db.listWorkGuards({ workIds: ['w1'] }).length, 1)
  assert.deepEqual(db.listWorkGuards({ workIds: [] }), [])
})

test('settledWorksWithLiveGuard finds a settle the guard still calls live', (t) => {
  const home = tempDir()
  const db = open(home)
  t.after(() => db.close())
  const created = db.createWork({ botId: 'b1', kind: 'task', status: 'queued', title: 'probe' })
  db.putWorkGuard({ workId: created.work.workId, botId: 'b1', seenStatus: 'running', eventSeq: 3 })
  assert.deepEqual(db.settledWorksWithLiveGuard({}), [])
  db.settleWork({ workId: created.work.workId, outcome: 'done', force: true, summary: 'ok' })
  const found = db.settledWorksWithLiveGuard({})
  assert.equal(found.length, 1)
  assert.equal(found[0].workId, created.work.workId)
  assert.equal(found[0].status, 'done')
  assert.equal(found[0].seenStatus, 'running')
  db.putWorkGuard({ workId: created.work.workId, botId: 'b1', seenStatus: 'done', eventSeq: 4 })
  assert.deepEqual(db.settledWorksWithLiveGuard({}), [])
})

test('pruning keeps undelivered rows and the newest window', (t) => {
  const home = tempDir()
  const db = open(home)
  t.after(() => db.close())
  for (let index = 0; index < 5; index += 1) {
    db.appendTeamEvent({ at: 100 + index, kind: 'work.queued', workId: `w${index}`, botId: 'b1', dedupKey: `w${index}:1` })
  }
  db.markTeamEventDelivered(1, 200)
  db.markTeamEventDelivered(2, 200)
  // Delivered and older than the retention edge.
  assert.equal(db.pruneTeamEvents({ before: 1_000, maxRows: 0 }), 2)
  assert.deepEqual(db.listTeamEvents({}).map(event => event.seq), [3, 4, 5])
  // Row cap keeps the newest two, leaving the pending rows alone.
  db.markTeamEventDelivered(3, 200)
  assert.equal(db.pruneTeamEvents({ maxRows: 2 }), 1)
  assert.deepEqual(db.listTeamEvents({}).map(event => event.seq), [4, 5])
})

test('pruneTeamGuards drops a guard whose work is gone', (t) => {
  const home = tempDir()
  const db = open(home)
  t.after(() => db.close())
  const created = db.createWork({ botId: 'b1', kind: 'task', status: 'queued', title: 'probe' })
  db.putWorkGuard({ workId: created.work.workId, botId: 'b1', seenStatus: 'queued', eventSeq: 1 })
  db.putWorkGuard({ workId: 'ghost', botId: 'b1', seenStatus: 'queued', eventSeq: 1 })
  assert.equal(db.pruneTeamGuards(), 1)
  assert.deepEqual(db.listWorkGuards({}).map(guard => guard.workId), [created.work.workId])
})

test('a read-only database refuses the bus writes', (t) => {
  const home = tempDir()
  open(home).close()
  const readonly = open(home, { readonly: true })
  t.after(() => readonly.close())
  assert.throws(
    () => readonly.appendTeamEvent({ kind: 'work.queued', workId: 'w1', dedupKey: 'w1:1' }),
    /readonly|read-only/i,
  )
})
