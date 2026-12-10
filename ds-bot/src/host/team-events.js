// The team event bus: an append-only journal of what happens to the team's works, plus a
// liveness guard that speaks up when a running work stops moving.
//
// It only appends its own two tables and never settles, pauses, stops or requeues a work.
// The scheduler and the stagnation check own those decisions; a second owner that also
// dispatched would fight them, so this module only observes, records and asks.
import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from './tools.js'

const TICK_MS = 1_000
const STALL_MS = 10 * 60_000
const NUDGE_LIMIT = 2
const ORPHAN_GRACE_MS = 60_000
const HOLD_REFRESH_MS = 60_000
const EVENT_RETENTION_MS = 7 * 24 * 60 * 60_000
const EVENT_KEEP_ROWS = 5000
const PRUNE_EVERY_MS = 60 * 60_000
const DELIVERY_ATTEMPTS = 2
const REPORT_STATUSES = ['working', 'blocked', 'done']

// A status change becomes an event of its own kind. `idle` is the resting state of a
// foreground work and is not worth a row; `stopping` is in the CHECK constraint but no
// caller ever writes it.
const STATUS_EVENT = new Map([
  ['queued', 'work.queued'],
  ['waiting', 'work.waiting'],
  ['paused', 'work.paused'],
  ['needs_verification', 'work.needs_verification'],
  ['done', 'work.done'],
  ['failed', 'work.failed'],
  ['stopped', 'work.stopped'],
])
const RESUMABLE = new Set(['paused', 'needs_verification'])
const TERMINAL_STATUSES = new Set(['done', 'failed', 'stopped'])

const WORK_EVENT_KINDS = [
  'work.queued', 'work.started', 'work.resumed', 'work.waiting', 'work.paused',
  'work.needs_verification', 'work.done', 'work.failed', 'work.stopped',
  'work.stalled', 'work.orphaned', 'work.escalated', 'work.recovered', 'work.reported',
]

const nudgeText = workRef => `Work #${workRef}: nothing has moved on this work for 10 minutes. `
  + 'Report in one line what is true now: continue (and what is left), blocked (on what), or needs who '
  + '(who should take it over). Do not restart finished steps. team_report_work records it.'

const orphanText = workRef => `Work #${workRef} is marked running but nothing is running in its session. `
  + 'Continue from where it stopped; if you cannot, say in one line what is blocking it.'

const escalatedText = ({ workRef, botName, minutes, reason }) => {
  if (reason === 'needs_verification_held') return `Work #${workRef} on ${botName} is held for verification and cannot move on its own.`
  const head = `Work #${workRef} on ${botName} has not moved for ${minutes} minutes`
  if (reason === 'stalled_twice') return `${head} after two check-ins. The Bot may be stuck: look at it and either unblock it or stop it.`
  if (reason === 'paused_no_progress') return `${head} and was paused for making no progress. It waits for a decision.`
  if (reason === 'orphaned_wake_failed') return `${head} and is marked running while nothing runs in its session; waking it failed.`
  if (reason === 'orphaned_no_progress') return `${head} and stayed orphaned after a wake attempt: nothing runs in its session for it.`
  return `${head} and no longer moves on its own. Look at it and either unblock it or stop it.`
}

const emptyGuard = (work, at) => ({
  workId: work.workId,
  botId: work.botId,
  seenStatus: null,
  eventSeq: 0,
  progressKey: null,
  progressAt: work.claimedAt ?? work.startedAt ?? work.updatedAt ?? at,
  nudges: 0,
  lastNudgeAt: null,
  escalatedAt: null,
  orphanedAt: null,
  notifiedAt: null,
  reportedAt: null,
  reportStatus: null,
  reportNote: null,
  reportBlocker: null,
})

const sameGuard = (left, right) => (
  left.seenStatus === right.seenStatus
  && left.eventSeq === right.eventSeq
  && left.progressKey === right.progressKey
  && left.progressAt === right.progressAt
  && left.nudges === right.nudges
  && left.lastNudgeAt === right.lastNudgeAt
  && left.escalatedAt === right.escalatedAt
  && left.orphanedAt === right.orphanedAt
  && left.notifiedAt === right.notifiedAt
  && left.reportedAt === right.reportedAt
  && left.reportStatus === right.reportStatus
)

const minutesOf = ms => Math.max(0, Math.round(ms / 60_000))

export function install(rt) {
  const { ctx } = rt
  let disposed = false
  let ticking = false
  let timer
  let lastPruneAt = 0
  /** @type {Map<number, number>} seq -> failed notice attempts */
  const noticeAttempts = new Map()

  const now = () => {
    const injected = rt.teamEventsNow
    if (typeof injected === 'function') {
      const value = Number(injected())
      if (Number.isFinite(value)) return value
    }
    return Date.now()
  }

  const coordDb = () => {
    try {
      const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (!db || db.readonly === true || db.isClosed?.() === true) return null
      return db
    } catch {
      return null
    }
  }

  const botNameOf = botId => rt.botOf?.(botId)?.name ?? botId ?? 'unknown Bot'

  const callerOf = (db, work) => {
    try {
      const call = db.listCalls({ childWorkId: work.workId, status: 'open', limit: 1 })[0]
      return typeof call?.callerBotId === 'string' ? call.callerBotId : undefined
    } catch {
      return undefined
    }
  }

  const mainBotId = () => {
    const ids = rt.state?.mainBotIds
    return Array.isArray(ids) && typeof ids[0] === 'string' ? ids[0] : undefined
  }

  const isNudgeable = work => work.kind === 'task'

  const sessionIdsOf = (work) => {
    const ids = new Set()
    if (typeof work.sessionId === 'string' && work.sessionId !== '') ids.add(work.sessionId)
    if (typeof work.logicalAddress === 'string' && work.logicalAddress !== '') {
      const resolved = rt.resolveLogicalSession?.(work.logicalAddress)
      if (typeof resolved === 'string' && resolved !== '') ids.add(resolved)
    }
    return [...ids]
  }

  const sessionActive = (work) => {
    for (const sid of sessionIdsOf(work)) {
      if (rt.live?.get?.(sid)?.turn !== undefined) return true
      if (rt.hasSubagents?.(sid) === true) return true
      if ((rt.runningJobs?.(sid)?.length ?? 0) > 0) return true
      if (rt.waitsForApproval?.(sid) === true) return true
    }
    return false
  }

  // Waiting on a person is not a stall: an approval card or a user question holds the turn
  // until someone answers, and nudging the Bot would only queue noise behind it.
  const waitingOnUser = (work) => {
    for (const sid of sessionIdsOf(work)) {
      if (rt.waitsForApproval?.(sid) === true) return true
    }
    return false
  }

  const isOrphaned = (work, guard, at) => {
    if (typeof rt.hasActiveWorkClaim !== 'function') return false
    if (rt.hasActiveWorkClaim(work.workId) === true) return false
    if (sessionActive(work)) return false
    const anchor = guard.progressAt ?? work.claimedAt ?? work.updatedAt ?? at
    return at - anchor >= ORPHAN_GRACE_MS
  }

  const liveEntryOf = (work) => {
    for (const sid of sessionIdsOf(work)) {
      const entry = rt.live?.get?.(sid)
      if (entry !== undefined) return entry
    }
    return undefined
  }

  // A tool that has started but not returned, a local-agent CLI still doing something, a
  // background job or a subagent all mean real work is in flight: refresh the clock instead
  // of reading that stretch as a stall. A bare live turn with no tool, job or subagent is
  // NOT active execution, so a silent session still stalls.
  const activelyExecuting = (work) => {
    for (const sid of sessionIdsOf(work)) {
      const entry = rt.live?.get?.(sid)
      if (entry !== undefined && ((entry.calls?.size ?? 0) > 0 || entry.localDoing !== undefined)) return true
      if ((rt.runningJobs?.(sid)?.length ?? 0) > 0) return true
      if (rt.hasSubagents?.(sid) === true) return true
    }
    return false
  }

  // New activity is progress, not just a finished result: a new turn, a revise, any write
  // to the work row, a tool starting or returning, output text, or an explicit
  // team_report_work. `markWorkWorked` stays a no-op.
  const progressKeyOf = (work, guard) => {
    const entry = liveEntryOf(work)
    return [
      work.revision,
      work.activeTurn ?? -1,
      work.updatedAt,
      guard.reportedAt ?? 0,
      entry?.turn ?? -1,
      entry?.toolCount ?? -1,
      entry?.workToolCount ?? -1,
      entry?.localSideEffectTools ?? -1,
      entry?.texts?.length ?? -1,
    ].join(':')
  }

  function planWork(work, stored, at) {
    const guard = { ...(stored ?? emptyGuard(work, at)) }
    const events = []
    let changed = stored === undefined
    const push = (kind, extra = {}) => {
      guard.eventSeq += 1
      events.push({
        kind,
        fromStatus: extra.fromStatus ?? null,
        toStatus: work.status,
        payload: extra.payload,
        dedupKey: `${work.workId}:${guard.eventSeq}`,
      })
      changed = true
    }

    // 1. A changed key is the only proof that something moved. A work seen for the first
    //    time keeps the clock its own row carries (`claimed_at`), so a work that was already
    //    running when the bus started is not given a fresh ten minutes.
    const key = progressKeyOf(work, guard)
    if (guard.progressKey !== key) {
      guard.progressKey = key
      if (stored !== undefined) guard.progressAt = at
      // Real progress undoes a stall: a work that moved again is not stuck, so the board
      // stops showing it escalated and the next stall starts a fresh escalation budget.
      if (guard.escalatedAt !== null) {
        guard.escalatedAt = null
        push('work.recovered', { payload: { reason: 'progress' } })
      }
      changed = true
    }
    if (guard.progressAt === null || guard.progressAt === undefined) {
      guard.progressAt = work.claimedAt ?? work.startedAt ?? work.updatedAt ?? at
      changed = true
    }

    // 2. Status transitions.
    const previous = guard.seenStatus
    if (previous !== work.status) {
      guard.seenStatus = work.status
      changed = true
      const kind = work.status === 'running'
        ? (RESUMABLE.has(previous) ? 'work.resumed' : 'work.started')
        : STATUS_EVENT.get(work.status)
      if (kind !== undefined) {
        push(kind, {
          fromStatus: previous ?? null,
          payload: {
            botId: work.botId,
            workRef: work.workRef ?? null,
            kind: work.kind,
            title: work.title ?? null,
            roomId: work.roomId ?? null,
            previous: previous ?? null,
            ...(work.pauseReason ? { pauseReason: work.pauseReason } : {}),
            ...(work.resultSummary ? { resultSummary: String(work.resultSummary).slice(0, 400) } : {}),
          },
        })
      }
      if (work.status !== 'running') {
        // A work that leaves `running` starts a fresh escalation budget next time it runs.
        guard.escalatedAt = null
        guard.orphanedAt = null
      }
      if (work.status !== 'needs_verification') guard.notifiedAt = null
    }

    // 3. A work paused for making no progress is itself the evidence.
    if (work.status === 'paused' && work.pauseReason === 'no_progress' && guard.escalatedAt === null) {
      guard.escalatedAt = at
      push('work.escalated', { payload: { reason: 'paused_no_progress', pauseReason: work.pauseReason } })
    }

    // 4. Held for verification: the transition event above already says so; a work that
    //    arrives already held still gets one event and one notice.
    if (work.status === 'needs_verification' && guard.notifiedAt === null) {
      guard.notifiedAt = at
      changed = true
      // A transition already recorded the kind above; only a work that was held when the
      // bus first looked needs the event synthesized here.
      if (previous === work.status) {
        push('work.needs_verification', { payload: { reason: work.pauseReason ?? 'needs_verification' } })
      }
    }

    // 5. Liveness, only while the work claims to be running.
    if (work.status === 'running') {
      if (waitingOnUser(work)) {
        if (at - (guard.progressAt ?? 0) > HOLD_REFRESH_MS) {
          guard.progressAt = at
          changed = true
        }
      } else if (activelyExecuting(work)) {
        // A tool is in flight (a 12-minute build, a screenshot loop) or a job/subagent is
        // live: keep the clock fresh so a long tool is never read as a stall. Throttled to
        // one write per HOLD_REFRESH_MS while it keeps running.
        if (at - (guard.progressAt ?? 0) >= HOLD_REFRESH_MS) {
          guard.progressAt = at
          changed = true
        }
      } else if (isOrphaned(work, guard, at)) {
        const idleForMs = at - (guard.progressAt ?? at)
        if (guard.orphanedAt === null) {
          guard.orphanedAt = at
          push('work.orphaned', { payload: { idleForMs, botId: work.botId } })
        } else if (guard.escalatedAt === null && at - guard.orphanedAt >= ORPHAN_GRACE_MS && (guard.progressAt ?? 0) < guard.orphanedAt) {
          guard.escalatedAt = at
          push('work.escalated', { payload: { reason: 'orphaned_no_progress', idleForMs } })
        }
      } else if (guard.orphanedAt !== null) {
        guard.orphanedAt = null
        changed = true
      } else {
        const idleForMs = at - (guard.progressAt ?? at)
        if (idleForMs >= STALL_MS) {
          if (isNudgeable(work)) {
            if (guard.nudges < NUDGE_LIMIT) {
              guard.nudges += 1
              guard.lastNudgeAt = at
              push('work.stalled', { payload: { nudgeIndex: guard.nudges, idleForMs, botId: work.botId } })
              if (guard.nudges === NUDGE_LIMIT && guard.escalatedAt === null) {
                guard.escalatedAt = at
                push('work.escalated', { payload: { reason: 'stalled_twice', idleForMs } })
              }
            }
          } else if (guard.escalatedAt === null) {
            // A foreground chat is the user's own conversation and a group work belongs to
            // its relay: neither may receive a system message. Go straight to the deciders.
            guard.escalatedAt = at
            push('work.stalled', { payload: { nudgeIndex: 0, nudged: false, idleForMs, botId: work.botId } })
            push('work.escalated', { payload: { reason: 'stalled_unattended', idleForMs } })
          }
        }
      }
    }

    return { guard, events, changed }
  }

  // --- delivery ---------------------------------------------------------------------

  async function deliver(target, message) {
    if (typeof rt.deliver !== 'function') return false
    try {
      await rt.deliver(message)
      return true
    } catch (error) {
      rt.warn?.('ds-bot: team event notice to %s failed: %s', target, error?.message ?? error)
      return false
    }
  }

  // A work's own session moves when a part rotates, so prefer the logical address when it
  // still resolves and fall back to the session recorded on the row.
  const targetOf = (work) => {
    const address = work?.logicalAddress
    if (typeof address === 'string' && address !== '') {
      const resolved = rt.resolveLogicalSession?.(address)
      if (typeof resolved === 'string' && resolved !== '') return { logicalAddress: address }
    }
    return typeof work?.sessionId === 'string' && work.sessionId !== '' ? { sessionId: work.sessionId } : {}
  }

  async function noticeFor(db, event) {
    const payload = event.payload ?? {}
    const work = event.workId ? db.getWork(event.workId) : undefined
    const botId = event.botId ?? work?.botId
    if (botId === undefined) return true
    const workRef = work?.workRef ?? event.workRef ?? event.workId
    if (event.kind === 'work.stalled') {
      if (payload.nudged === false) return true
      return deliver(botId, {
        toId: botId,
        ...targetOf(work),
        role: 'work_nudge',
        text: nudgeText(workRef),
        work: event.workId,
        ...(work?.workRef ? { workRef: work.workRef } : {}),
        idempotencyKey: event.dedupKey,
      })
    }
    if (event.kind === 'work.orphaned') {
      // Only a background task is woken with a message; a foreground chat is the user's own
      // conversation and a group work is owned by its relay.
      if (work === undefined || isNudgeable(work) === false) return true
      return deliver(botId, {
        toId: botId,
        ...targetOf(work),
        role: 'work_nudge',
        text: orphanText(workRef),
        work: event.workId,
        ...(work.workRef ? { workRef: work.workRef } : {}),
        idempotencyKey: event.dedupKey,
      })
    }
    if (event.kind !== 'work.escalated' && event.kind !== 'work.needs_verification') return true

    const reason = payload.reason ?? 'needs_verification_held'
    const text = escalatedText({
      workRef,
      botName: botNameOf(botId),
      minutes: minutesOf(Number(payload.idleForMs) || 0),
      reason: event.kind === 'work.needs_verification' ? 'needs_verification_held' : reason,
    })
    const targets = new Set()
    const caller = work === undefined ? undefined : callerOf(db, work)
    if (caller !== undefined && caller !== botId) targets.add(caller)
    const main = mainBotId()
    if (main !== undefined && main !== botId && main !== caller) targets.add(main)
    if (targets.size === 0) return true
    let delivered = false
    for (const toId of targets) {
      const ok = await deliver(toId, {
        toId,
        role: 'work_alert',
        note: event.kind === 'work.needs_verification' ? 'work needs verification' : `work ${reason.replaceAll('_', ' ')}`,
        text,
        work: event.workId,
        ...(work?.workRef ? { workRef: work.workRef } : {}),
        ...(work?.roomId ? { roomId: work.roomId } : {}),
        idempotencyKey: `${event.dedupKey}:${toId}`,
      })
      delivered = delivered || ok
    }
    return delivered
  }

  // A wake that cannot be delivered is the loudest signal there is: nobody else will ever
  // pick that work up, so the escalation goes out in the same tick.
  async function escalateOrphan(db, event) {
    const work = event.workId === undefined ? undefined : db.getWork(event.workId)
    const guard = work === undefined ? undefined : db.getWorkGuard(work.workId)
    if (work === undefined || guard === undefined || guard.escalatedAt !== null) return
    const at = now()
    const next = { ...guard, escalatedAt: at, eventSeq: guard.eventSeq + 1 }
    let escalated
    db.transaction(() => {
      db.putWorkGuard({ ...next, updatedAt: at })
      const result = db.appendTeamEvent({
        at,
        kind: 'work.escalated',
        botId: work.botId,
        workId: work.workId,
        workRef: work.workRef,
        fromStatus: guard.seenStatus ?? null,
        toStatus: work.status,
        payload: { reason: 'orphaned_wake_failed', idleForMs: at - (guard.progressAt ?? at) },
        dedupKey: `${work.workId}:${next.eventSeq}`,
      })
      escalated = result.event
    })
    if (escalated === undefined) return
    rt.publishFeed?.('team.event', {
      seq: escalated.seq,
      at: escalated.at,
      kind: escalated.kind,
      workId: escalated.workId,
      workRef: escalated.workRef,
      botId: escalated.botId,
      fromStatus: escalated.fromStatus,
      toStatus: escalated.toStatus,
    })
    const ok = await noticeFor(db, escalated)
    if (ok) db.markTeamEventDelivered(escalated.seq, now())
  }

  async function flushNotices(db, appended) {
    if (appended.length === 0) return
    for (const event of appended) {
      try {
        rt.publishFeed?.('team.event', {
          seq: event.seq,
          at: event.at,
          kind: event.kind,
          workId: event.workId,
          workRef: event.workRef,
          botId: event.botId,
          fromStatus: event.fromStatus,
          toStatus: event.toStatus,
        })
      } catch (error) {
        rt.warn?.('ds-bot: team event feed failed: %s', error?.message ?? error)
      }
    }
    for (const event of appended) {
      const needsNotice = event.kind === 'work.stalled'
        || event.kind === 'work.orphaned'
        || event.kind === 'work.escalated'
        || event.kind === 'work.needs_verification'
      if (!needsNotice) {
        db.markTeamEventDelivered(event.seq, now())
        continue
      }
      // One retry, then stop: a dead session must not keep the bus busy forever.
      const attempts = (noticeAttempts.get(event.seq) ?? 0) + 1
      let ok = false
      try {
        ok = await noticeFor(db, event)
      } catch (error) {
        rt.warn?.('ds-bot: team event notice for %s failed: %s', event.seq, error?.message ?? error)
      }
      if (ok) {
        noticeAttempts.delete(event.seq)
        db.markTeamEventDelivered(event.seq, now())
      } else if (event.kind === 'work.orphaned') {
        noticeAttempts.delete(event.seq)
        db.markTeamEventDelivered(event.seq, now())
        try {
          await escalateOrphan(db, event)
        } catch (error) {
          rt.warn?.('ds-bot: team event could not escalate %s: %s', event.seq, error?.message ?? error)
        }
      } else if (attempts >= DELIVERY_ATTEMPTS) {
        noticeAttempts.delete(event.seq)
        rt.warn?.('ds-bot: team event %s (%s) could not be delivered; recorded only', event.seq, event.kind)
        db.markTeamEventDelivered(event.seq, now())
      } else {
        noticeAttempts.set(event.seq, attempts)
      }
    }
  }

  // --- one tick ---------------------------------------------------------------------

  async function tick() {
    if (disposed || ticking) return { events: 0 }
    if (rt.readOnly?.() !== undefined) return { events: 0 }
    const db = coordDb()
    if (db === null) return { events: 0 }
    ticking = true
    const appended = []
    try {
      const at = now()
      let works
      try {
        works = db.listWorks({ activeOnly: true, limit: null })
      } catch (error) {
        rt.warn?.('ds-bot: team event bus could not read works: %s', error?.message ?? error)
        return { events: 0 }
      }
      const guards = new Map()
      if (works.length > 0) {
        for (const guard of db.listWorkGuards({ workIds: works.map(work => work.workId), limit: works.length })) {
          guards.set(guard.workId, guard)
        }
      }
      for (const work of works) {
        const stored = guards.get(work.workId)
        let plan
        try {
          plan = planWork(work, stored, at)
        } catch (error) {
          rt.warn?.('ds-bot: team event bus could not read work %s: %s', work.workId, error?.message ?? error)
          continue
        }
        if (plan.changed === false) continue
        if (stored !== undefined && sameGuard(stored, plan.guard)) continue
        try {
          db.transaction(() => {
            db.putWorkGuard({ ...plan.guard, updatedAt: at })
            for (const event of plan.events) {
              const result = db.appendTeamEvent({
                at,
                kind: event.kind,
                botId: work.botId,
                workId: work.workId,
                workRef: work.workRef,
                fromStatus: event.fromStatus,
                toStatus: event.toStatus,
                payload: event.payload,
                dedupKey: event.dedupKey,
              })
              if (result.event !== undefined) appended.push(result.event)
            }
          })
        } catch (error) {
          rt.warn?.('ds-bot: team event bus could not record %s: %s', work.workId, error?.message ?? error)
        }
      }
      // A settle the host missed (restart, crash) still leaves the guard saying "live".
      try {
        for (const row of db.settledWorksWithLiveGuard({ limit: 200 })) {
          const guard = db.getWorkGuard(row.workId)
          if (guard === undefined) continue
          const kind = STATUS_EVENT.get(row.status)
          if (kind === undefined) continue
          const next = {
            ...guard,
            seenStatus: row.status,
            eventSeq: guard.eventSeq + 1,
            escalatedAt: null,
            orphanedAt: null,
            notifiedAt: null,
          }
          db.transaction(() => {
            const result = db.appendTeamEvent({
              at,
              kind,
              botId: row.botId,
              workId: row.workId,
              workRef: row.workRef,
              fromStatus: guard.seenStatus ?? null,
              toStatus: row.status,
              payload: { botId: row.botId, workRef: row.workRef ?? null, recovered: true },
              dedupKey: `${row.workId}:${next.eventSeq}`,
            })
            if (result.event !== undefined) appended.push(result.event)
            // A settled work is done: drop its guard so the board and later ticks never
            // resurrect it as stalled or escalated.
            db.deleteWorkGuards([row.workId])
          })
        }
      } catch (error) {
        rt.warn?.('ds-bot: team event bus could not reconcile settled works: %s', error?.message ?? error)
      }
      await flushNotices(db, appended)
      if (at - lastPruneAt >= PRUNE_EVERY_MS) {
        lastPruneAt = at
        try {
          db.pruneTeamEvents({ before: at - EVENT_RETENTION_MS, maxRows: EVENT_KEEP_ROWS })
          db.pruneTeamGuards()
        } catch (error) {
          rt.warn?.('ds-bot: team event prune failed: %s', error?.message ?? error)
        }
      }
      return { events: appended.length }
    } catch (error) {
      rt.warn?.('ds-bot: team event bus tick failed: %s', error?.message ?? error)
      return { events: 0 }
    } finally {
      ticking = false
    }
  }

  // --- tools ------------------------------------------------------------------------

  const selfOfExec = exec => (exec?.agent?.id === undefined ? undefined : rt.selfOf?.(exec.agent.id))

  rt.teamTools.push(defineTool({
    name: 'team_board',
    description: 'Every live work: running, waiting, held, stuck, and who asked. Main Bots only.',
    parameters: {},
    output,
    async execute(_args, exec) {
      const self = selfOfExec(exec)
      if (rt.isMain(self) !== true) return 'Only a Main Bot can read the team board. Ask the Main Bot.'
      if (rt.readOnly?.() !== undefined) return 'The team board is unavailable on a read-only host.'
      const db = coordDb()
      if (db === null) return 'The coordination database is not available here.'
      const at = now()
      const works = db.listWorks({ activeOnly: true, limit: null })
      const guards = new Map(
        db.listWorkGuards({ workIds: works.map(work => work.workId), limit: Math.max(1, works.length) })
          .map(guard => [guard.workId, guard]),
      )
      const active = []
      const paused = []
      const counts = { running: 0, queued: 0, waiting: 0, paused: 0, needsVerification: 0, stalled: 0, orphaned: 0 }
      const runningRoots = new Set()
      for (const work of works) {
        if (work.kind === 'foreground' && work.status === 'idle') continue
        if (TERMINAL_STATUSES.has(work.status)) continue
        const guard = guards.get(work.workId)
        const caller = callerOf(db, work)
        const idleForMs = guard?.progressAt ? Math.max(0, at - guard.progressAt) : 0
        const stalled = work.status === 'running' && idleForMs >= STALL_MS
        if (work.status === 'running') {
          // A work chain is one piece of work: several running rows under one root (a
          // fan-out, or a stale row left running) are counted and listed once.
          const root = work.rootWorkId ?? work.workId
          if (runningRoots.has(root)) continue
          runningRoots.add(root)
          counts.running += 1
          if (stalled) counts.stalled += 1
          if (guard?.orphanedAt) counts.orphaned += 1
        } else if (work.status === 'queued') counts.queued += 1
        else if (work.status === 'waiting') counts.waiting += 1
        else if (work.status === 'paused') counts.paused += 1
        else if (work.status === 'needs_verification') counts.needsVerification += 1
        const row = {
          workId: work.workId,
          ref: work.workRef ?? null,
          bot: botNameOf(work.botId),
          kind: work.kind,
          status: work.status,
          title: work.title ?? null,
          since: work.claimedAt ?? work.startedAt ?? work.createdAt,
          caller: caller === undefined ? null : botNameOf(caller),
          nudges: guard?.nudges ?? 0,
          stalledForMs: stalled ? idleForMs : 0,
          orphaned: Boolean(guard?.orphanedAt),
          escalated: Boolean(guard?.escalatedAt),
          report: guard?.reportStatus
            ? { status: guard.reportStatus, note: guard.reportNote ?? null, blocker: guard.reportBlocker ?? null, at: guard.reportedAt ?? null }
            : null,
        }
        if (work.status === 'paused' || work.status === 'needs_verification') {
          paused.push({ ...row, reason: work.pauseReason ?? work.status })
        } else {
          active.push(row)
        }
      }
      return JSON.stringify({ at, counts, active, paused })
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'team_events',
    description: 'Read the team event journal forward from a cursor. Main Bots only.',
    parameters: {
      since: { type: 'integer', description: 'After this seq; 0 for all' },
      kind: { type: 'string', description: 'Only this kind' },
      bot: { type: 'string', description: 'Only this Bot' },
      limit: { type: 'integer', description: '1-200, default 50' },
    },
    output,
    async execute(args, exec) {
      const self = selfOfExec(exec)
      if (rt.isMain(self) !== true) return 'Only a Main Bot can read the team event journal. Ask the Main Bot.'
      const input = args ?? {}
      const extra = Object.keys(input).find(key => !['since', 'kind', 'bot', 'limit'].includes(key))
      if (extra !== undefined) return `Unexpected argument "${extra}". Use since, kind, bot, limit.`
      if (input.kind !== undefined && WORK_EVENT_KINDS.includes(input.kind) === false) {
        return `Unknown event kind "${input.kind}". Use one of: ${WORK_EVENT_KINDS.join(', ')}.`
      }
      if (rt.readOnly?.() !== undefined) return 'The team event journal is unavailable on a read-only host.'
      const db = coordDb()
      if (db === null) return 'The coordination database is not available here.'
      const since = Number.isFinite(input.since) ? Math.max(0, Math.trunc(input.since)) : 0
      const limit = Number.isFinite(input.limit) ? Math.min(200, Math.max(1, Math.trunc(input.limit))) : 50
      let botId
      if (typeof input.bot === 'string' && input.bot.trim() !== '') {
        const found = rt.findBot?.(input.bot.trim())
        if (found === undefined) return `No Bot named "${input.bot}". Use list_bots for the exact name.`
        botId = found.id
      }
      const events = db.listTeamEvents({
        since,
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(botId !== undefined ? { botId } : {}),
        limit,
      })
      return JSON.stringify({
        events: events.map(event => ({
          seq: event.seq,
          at: event.at,
          kind: event.kind,
          workId: event.workId,
          workRef: event.workRef,
          bot: event.botId === null || event.botId === undefined ? null : botNameOf(event.botId),
          from: event.fromStatus,
          to: event.toStatus,
          payload: event.payload,
        })),
        nextSince: events.length > 0 ? events[events.length - 1].seq : since,
      })
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'team_report_work',
    description: 'Report where your work stands in one line. Counts as progress.',
    parameters: {
      work_ref: { type: 'string', required: true, description: 'Work ref (W12) or id' },
      status: { type: 'string', required: true, enum: REPORT_STATUSES, description: 'working, blocked or done' },
      note: { type: 'string', description: 'One line; when blocked, what or who is in the way' },
    },
    output,
    async execute(args, exec) {
      if (rt.readOnly?.() !== undefined) return 'Reporting work is unavailable on a read-only host.'
      const self = selfOfExec(exec)
      const db = coordDb()
      if (db === null) return 'The coordination database is not available here.'
      const ref = typeof args?.work_ref === 'string' ? args.work_ref.trim().replace(/^#/, '') : ''
      if (ref === '') return 'Give the work reference (or its id).'
      const status = typeof args?.status === 'string' ? args.status : ''
      if (REPORT_STATUSES.includes(status) === false) return `status must be one of: ${REPORT_STATUSES.join(', ')}.`
      const work = db.getWorkByRef(ref) ?? db.getWork(ref)
      if (work === undefined) return `No work "${ref}" is open. Use team_board for the current references.`
      if (work.botId !== self && rt.isMain(self) !== true) return 'Only the Bot doing this work, or a Main Bot, can report it.'
      const at = now()
      const guard = db.getWorkGuard(work.workId) ?? emptyGuard(work, at)
      const note = typeof args?.note === 'string' ? args.note.trim().slice(0, 300) : ''
      // One line carries the blocker too: when it is blocked, that sentence is what is in the way.
      const blocker = status === 'blocked' ? note : ''
      const next = {
        ...guard,
        reportedAt: at,
        reportStatus: status,
        reportNote: note === '' ? null : note,
        reportBlocker: blocker === '' ? null : blocker,
        progressAt: at,
        progressKey: null,
        eventSeq: guard.eventSeq + 1,
      }
      db.transaction(() => {
        db.putWorkGuard({ ...next, updatedAt: at })
        db.appendTeamEvent({
          at,
          kind: 'work.reported',
          botId: work.botId,
          workId: work.workId,
          workRef: work.workRef,
          fromStatus: guard.seenStatus ?? null,
          toStatus: work.status,
          payload: { status, note: next.reportNote, blocker: next.reportBlocker, workRef: work.workRef ?? null },
          dedupKey: `${work.workId}:${next.eventSeq}`,
        })
      })
      const label = work.workRef === undefined || work.workRef === null ? work.workId : `#${work.workRef}`
      return `Reported work ${label} as ${status}.`
    },
  }))

  // --- timer ------------------------------------------------------------------------

  const intervalOf = () => {
    const configured = rt.teamEventsTickMs
    if (configured === 0) return 0
    if (Number.isFinite(configured) && configured > 0) return Math.max(50, Math.trunc(configured))
    return TICK_MS
  }

  ctx.effect(() => {
    const every = intervalOf()
    if (every > 0) {
      // Read the switch every time: a host that turns the timer off (0) keeps the manual
      // entry point, which is what the tests drive.
      timer = setInterval(() => {
        if (rt.teamEventsTickMs === 0) return
        void tick()
      }, every)
      timer.unref?.()
    }
    return () => {
      disposed = true
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      noticeAttempts.clear()
    }
  }, 'ds-bot: team event bus')

  Object.assign(rt, { teamEventBusTick: tick })
}
