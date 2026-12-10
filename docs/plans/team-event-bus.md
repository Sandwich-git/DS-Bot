# Team Event Bus（团队事件总线）设计

> 状态：**待确认人拍板（Phase 0，只有设计，无实现）**
> 分支：`feat/team-event-bus`（自 `origin/dev` a7df74deb 开出）
> 上游化时按 `docs/plans/README.md` 规范改名为 `2026-12-10-team-event-bus.md`，并在该文件「按领域索引」第 2 节补一行。

## 1. 为什么做

Chief 现在只能靠每轮 prompt 里的状态快照和 `list_bots` 猜"某个 Bot 卡住了"。SQLite
`coordination.sqlite` 里已经有权威的 `works` 状态机，但**没有任何机制**把状态变化变成
Chief 能消费的事件，也没有任何机制在 `running` 长时间不动时把那个 Bot 叫起来。

本设计加一条只读旁路 **团队事件总线**：

- 把 `works` 的状态迁移落成**可回放的事件日志**（`team_events`），供 Chief 用工具读、供界面吃 feed；
- 加**活性守卫**：`running` 且 10 分钟无进展 → 叫一次；再 10 分钟 → 再叫一次并升级给 Chief；
  `running` 但 Bot 实际没在干活 → 记 `work.orphaned`、先试着叫醒，叫不醒立刻升级；
- 每单最多 2 次 nudge，**不自动杀、不重复派单、不替调度器做决定**。

三条硬不变量（本设计全程遵守，测试要能红）：

1. 事件总线**只追加自己的两张表**，不改、不删、不重写 `works`/`calls`/`inbox`/`waits`/`ready` 任何一行；
2. 除"发一条 nudge/升级消息"外，事件总线**不调用** `settleWork`/`stopWork`/`pauseWork`/`resumeWork`/`requeue*`，即不杀、不重派；
3. 只读宿主（`rt.readOnly() !== undefined`）下**一次写都不做**。

## 2. 模块位置与依赖（第 1 项）

### 2.1 插在哪里

`ds-bot/index.js:103` 的 `MODULES` 数组里，插在 **`schedules` 与 `browser` 之间**
（实现阶段修正：`browser.js` 必须是最后一个 push `rt.teamTools` 的模块，
`install.test.js:360` 断言 `rt.teamTools.at(-1).name === 'read_browser'`，所以事件总线要排在
`browser` 之前；`rt.publishFeed` 是运行期才用，install 早于 `feed` 没有影响）：

```js
// ds-bot/index.js:102（现状，只列相关片段）
..., jobs, workspacePanel, engineSettings, messageFeedback, cloudAuth, phone, im, externalApi,
channel, remote, officeSkills, goalSkills, maintenanceSkills, manualSkills, localAgents]
```
→ 改成 `..., learning, schedules, teamEvents, browser, browserPlugins, ...`

理由（按 `for (const module of MODULES) module.install(rt)` 的顺序，`ds-bot/index.js:130`）：
`rt.feedTap`/`rt.publishFeed` 由 `feed.js` 在 `feed.js:181`/`feed.js:197` 赋值，事件总线只在
tick/投递里用它（运行期，不是 install 期），所以 install 顺序不必晚于 `feed`；
而 `rt.teamTools` 的 push 顺序决定工具列表顺序，必须排在 `browser` **之前**（见 §11.4）。

### 2.2 依赖的 `rt.*` 是否就绪（全部按 install 顺序更早）

| 依赖 | 提供者（file:line） | 用途 |
|---|---|---|
| `rt.existingCoordDb()` / `rt.coordDb` | `coordination-db.js:5170` / `coordination-db.js:5204`（getter） | 读写 `works` 与两张新表 |
| `rt.deliver` | `delivery.js:578`（`async function deliver` 定义在 `delivery.js:281`） | 发 nudge / 升级 |
| `rt.publishFeed` | `feed.js:197` | 推 `team.event` |
| `rt.teamTools` | `ds-bot/index.js:120`（数组在 `createRuntime` 里就建好） | 注册两个工具 |
| `rt.live` | `turns.js:327` 定义、`turns.js:3212` `Object.assign(rt, { live, ... })` | 判"Bot 到底在不在干活" |
| `rt.hasActiveWorkClaim(workId)` / `rt.hasActiveSessionClaim(sessionId)` | `dsh-adapter.js:4567` / `dsh-adapter.js:4575` | 判孤儿 work |
| `rt.hasSubagents` / `rt.runningJobs` / `rt.waitsForApproval` | `turns.js` / `jobs.js` / `approvals.js`（均早于 `feed`） | 同上 |
| `rt.isMain` / `rt.chatOf` / `rt.botOf` / `rt.findBot` / `rt.selfOf` | `store.js:1521` / `store.js:1563` / `store.js:1813` / `store.js:1764` | 工具鉴权、Bot 名、找主 Bot |
| `rt.resolveLogicalSession` | `threads.js:376` | 把 `work.logicalAddress` 还原成 Session |
| `rt.readOnly` | `store.js:462` | 只读宿主短路 |
| `rt.warn` / `rt.ctx.effect` | `diagnostics.js` / DSH | 日志、定时器清理 |

**不需要**（也不得使用）：`rt.recoverStrandedRunningWork`（它会重派，违反 §1 不变量 2）、
`rt.markWorkWorked`（在 `handoffs.js:1891` 是空函数，不产生进度信号）。

### 2.3 文件

新增 `ds-bot/src/host/team-events.js`，导出 `export function install(rt)`，与其它模块同构
（对照 `feed.js:57`）。

## 3. 事件表与守卫表（第 2 项）

### 3.1 两处 DDL，同一份常量

在 `coordination-db.js` 里定义 `const TEAM_EVENTS_SQL = ...`（放在 `const SCHEMA_SQL`
`coordination-db.js:281` 之前），并在 `SCHEMA_SQL` 末尾（`coordination-db.js:445` `ready` 索引之后、
`:446` 收尾反引号之前）以 `${TEAM_EVENTS_SQL}` 拼接，新库一次 `conn.exec(SCHEMA_SQL)`
`coordination-db.js:795` 就建好。

```sql
CREATE TABLE IF NOT EXISTS team_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  bot_id       TEXT,
  work_id      TEXT,
  work_ref     TEXT,
  from_status  TEXT,
  to_status    TEXT,
  payload_json TEXT,
  delivered    INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
  delivered_at INTEGER,
  dedup_key    TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_team_events_work ON team_events (work_id, seq);
CREATE INDEX IF NOT EXISTS idx_team_events_kind ON team_events (kind, seq);
CREATE INDEX IF NOT EXISTS idx_team_events_pending ON team_events (seq) WHERE delivered = 0;
CREATE INDEX IF NOT EXISTS idx_team_events_at ON team_events (at);

CREATE TABLE IF NOT EXISTS team_work_guard (
  work_id        TEXT PRIMARY KEY,
  bot_id         TEXT,
  seen_status    TEXT,
  event_seq      INTEGER NOT NULL DEFAULT 0,
  progress_key   TEXT,
  progress_at    INTEGER,
  nudges         INTEGER NOT NULL DEFAULT 0,
  last_nudge_at  INTEGER,
  escalated_at   INTEGER,
  orphaned_at    INTEGER,
  notified_at    INTEGER,   -- needs_verification 只通知一次
  reported_at    INTEGER,   -- team_report_work 最近一次汇报
  report_status  TEXT,
  report_note    TEXT,
  report_blocker TEXT,
  updated_at     INTEGER NOT NULL
);
```

`dedup_key` 是你列的 11 个字段之外多出来的第 12 个列，理由见 §4.5。
`team_work_guard` 是**新表**（不是塞进 `team_events`）：事件是只能追加的日志，守卫要 upsert。
`works` 的行从不删除（全仓没有 `DELETE FROM works`），所以守卫表不加外键、不做级联；
tick 里顺手清理 `work` 已不存在的孤儿守卫行。

### 3.2 已存在的 v4 库怎么升级（关键，不能错）

`coordination-db.js:789-806` 只在该库 `user_version < SCHEMA_VERSION` 时执行 `SCHEMA_SQL`；
**一个已经在用的 v4 库不会走那段**。而 `SCHEMA_VERSION = 4`（`coordination-db.js:33`）被
只读打开路径校验（`coordination-db.js:757-771`：版本**小于**它就抛
`coordination/schema_uninitialized`，大于则抛 `coordination/schema_newer`），所以**不能**靠升到 5 来建表：会让别的只读打开者
（`channel.js:342` `readOnlyLiveOverlay`、手机/只读宿主）在新版本写库之前全部打不开。

采用仓里已有的"加法不升版本"先例——`inbox.archived` 那一段
（`coordination-db.js:807-826`，注释明说"without bumping SCHEMA_VERSION"）：在
**`:826` 之后、`:827` 的 journal_mode 切换之前**插入

```js
// team event bus 的两张表是纯加法：先例见上面 inbox.archived。
const teamEventTables = new Set(conn.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('team_events', 'team_work_guard')",
).all().map(row => row.name))
if (teamEventTables.size < 2) {
  schemaTransaction(() => { conn.exec(TEAM_EVENTS_SQL) })
}
```

结果：`PRAGMA user_version` 保持 4；已建好的 v4 库在第一次可写打开时补表；只读打开者不受影响；
新库由 `SCHEMA_SQL` 直接建好。`team-events` 模块在 `coordDb` 只读或两表不存在时必须整体跳过。

### 3.3 句柄上新暴露的函数（`openCoordinationDb` 的 return，`coordination-db.js:5000-5069`）

| 函数 | 语义 |
|---|---|
| `appendTeamEvent({ at, kind, botId, workId, workRef, fromStatus, toStatus, payload, dedupKey })` | `INSERT OR IGNORE`，返回 `{ inserted, event }`；与 `putWorkGuard` 由调用方包在同一个 `transaction()` 里 |
| `listTeamEvents({ since = 0, kind, botId, workId, limit = 200 })` | `seq ASC`，动态 WHERE（照 `listWorks` `coordination-db.js:4846-4867` 的写法） |
| `listUndeliveredTeamEvents({ limit = 50 })` | `WHERE delivered = 0 ORDER BY seq ASC` |
| `markTeamEventDelivered(seq, at)` | `UPDATE ... SET delivered = 1, delivered_at = ? WHERE seq = ? AND delivered = 0` |
| `getWorkGuard(workId)` / `putWorkGuard(row)` / `listWorkGuards({ workIds, limit })` | 守卫表读写，`putWorkGuard` 整行 upsert |
| `settledWorksWithLiveGuard({ limit = 200 })` | 补算"停机期间落定"的事件，SQL 见 §4.4 |
| `pruneTeamEvents({ before, maxRows })` | 只删 `delivered = 1` 的老行 |
| `pruneTeamGuards()` | 删掉 `works` 里已不存在的守卫行（手工改库/恢复后才会出现） |
| `deleteWorkGuards(workIds)` | 批量删守卫，供测试与手工修复用 |

`mapTeamEvent(row)` / `mapWorkGuard(row)` 照 `mapWork`（`coordination-db.js:150`）的
snake_case → camelCase 写法，放在 `mapReady`（`coordination-db.js:268`）之后。

## 4. 事件源（第 3 项）

### 4.1 先纠正三个"水位字段"的预期

以 `works` 实际 DDL（`coordination-db.js:282-332`）为准：

| 列 | 真实语义 | 能不能当水位 |
|---|---|---|
| `updated_at` INTEGER ms（`:329`） | **任何**对该行的一次写都会刷新它（收消息 `receiveMessage`、`recordActiveTurn`、改 meta、pause…） | 不能当"进展"，也不当"事件游标"：没有跨行顺序、同毫秒会撞、还混着无关写 |
| `revision` INTEGER（`:292`） | 只在收到 **`kind='revise'` 消息**时 `+1`（`coordination-db.js:1704-1708` `stmt.bumpRevision`） | 不能，绝大多数 work 永远是 1 |
| `active_turn` INTEGER NULL（`:312`） | DSH 的 turn 序号，由 `recordActiveTurn`（`coordination-db.js:2569-2582`）写；requeue/park 时置 NULL | 能当"换了一轮"的标记，但不能单独当进展 |
| `claimed_at` / `started_at` / `finished_at`（`:315`/`:330`/`:331`） | 本次派发的领取/开始/落定时刻 | 能当"这一轮什么时候开始" |
| `progress_signature` / `stagnation_key` / `stagnation_count`（`:319-321`） | 只由 `recordProgressCheck`（`coordination-db.js:3678`）写，经 `rt.recordWorkProgress`（`handoffs.js:1532`）调用；判定是**访问次数**（`DEFAULT_STAGNATION_THRESHOLD = 3`，`coordination-db.js:89`）不是墙钟，且会**直接 pause**（`:3736-3752`） | 不能：语义是"同一个未解决点被看了 N 次"，与本设计的"10 分钟墙钟"是两套机制，见 §11.1 |

结论：**没有现成的墙钟水位**。本设计不新增 `works` 列，而是：

- **事件游标**用自建日志：`team_events.seq`（`AUTOINCREMENT`，跨重启单调）+ 每单的
  `team_work_guard.event_seq`；
- **进展水位**用 `team_work_guard.progress_at` + `progress_key`，键由下面的活动签名算出（§5.1）。

### 4.2 每次 tick 读活跃 work 的确切 SQL

不手写 SQL，复用 `listWorks`（`coordination-db.js:4846`）：

```js
const works = coordDb.listWorks({ activeOnly: true, limit: null })
```
它生成（`:4846-4866`）：
```sql
SELECT * FROM works WHERE status NOT IN ('done', 'failed', 'stopped')
ORDER BY updated_at DESC, work_id ASC
```
`limit: null` 是必须的（`:4860-4862` 的注释：截断窗口曾漏掉 1000 行以外的真实派发子单）。

### 4.3 状态映射

| `works.status` | 事件 `kind` | 备注 |
|---|---|---|
| `idle` | —（不产生事件） | 前台 work 的静止态 |
| `queued` | `work.queued` | |
| `running` | `work.started`；若 `from_status` 是 `paused`/`needs_verification` 则 `work.resumed` | 由 `claimReady`（`:2223-2236`）或 `recordDirectDeliveryAttempt`（`:2588`）写入 |
| `waiting` | `work.waiting` | 由 `parkWaiting`（`:2652`）等写入 |
| `paused` | `work.paused` | `pauseWork`（`:3564`） |
| `needs_verification` | `work.needs_verification` | `pauseWork({ status: 'needs_verification' })` |
| `done` / `failed` / `stopped` | `work.done` / `work.failed` / `work.stopped` | `settleWork`（`:3134`）/`stopWork`（`:3529`） |
| `stopping` | **不可达** | 见 §11.3 |

守卫自己产生的三种：`work.stalled`、`work.orphaned`、`work.escalated`（§5）。

### 4.4 停机期间落定的事件怎么补

`rt.onWorkSettled`（`coordination-db.js:5008` / `dsh-adapter.js:811-825`）是进程内回调，
重启前的落定它不知道。补算靠守卫表与 `works` 的 join，**不扫全表**：

```sql
SELECT w.work_id, w.work_ref, w.bot_id, w.status, w.finished_at, w.result_summary,
       g.seen_status, g.event_seq
FROM team_work_guard g JOIN works w ON w.work_id = g.work_id
WHERE w.status IN ('done', 'failed', 'stopped')
  AND COALESCE(g.seen_status, '') NOT IN ('done', 'failed', 'stopped')
LIMIT 200
```
成本被守卫表大小界住，与 `works` 历史长度无关。**不**在 `works(finished_at)` 上建索引
（那是改现有表结构）。

### 4.5 去重键

`dedup_key = \`\${work_id}:\${event_seq}\``，`event_seq` 来自该 work 的守卫行，**与事件插入在
同一个 `transaction()`（`coordination-db.js:1224`）里** `+1`。因此：

- 同一次状态迁移不可能插出第二行（换状态才换 `seen_status`，才换键）；
- 崩溃点只可能落在事务内或外，不会出现"事件写了、游标没动"而重放；
- `dedup_key` **不含** `updated_at`，否则重启后同一迁移会换键重放。

## 5. 活性守卫（第 5 项）

### 5.1 进展签名与墙钟

每次 tick 对每个 `running` 的 work 算：

```js
const entry = rt.live?.get(sid)                       // turns.js:327
const sig = [
  work.activeTurn ?? -1,                              // :312
  work.updatedAt,                                     // :329
  entry?.turn ?? -1,                                  // turns.js:327：这个会话有活着的 turn
  entry?.toolCount ?? -1,                             // turns.js:846
  entry?.workToolCount ?? -1,                         // turns.js:856
  entry?.texts?.length ?? -1,                         // turns.js:859
].join(':')
```
**实现口径**（确认人 Phase 1 §2 的有效信号清单）：`progress_key` 只用
`revision`、`active_turn`、`updated_at`、`reported_at` 四项——即
"team_report_work 调用 / revision 变化 / active_turn 变化 / 状态迁移（会刷新 `updated_at`）"。
`markWorkWorked` 是空函数，不算信号；单轮里的工具调用不从这里观察。
签名变了才写库：停滞期间一个写都没有，所以不需要额外的落盘节流。
第一次看到某个 work 时 `progress_at` 取它自己的 `claimed_at`（而不是"现在"），
否则启动时已经在跑的 work 会被白送 10 分钟。

**等人不算停滞**：`rt.waitsForApproval(sid)` 为真时（审批卡、用户提问），
每 60s 把 `progress_at` 推到现在（`HOLD_REFRESH_MS`），不产生任何 nudge。

### 5.2 状态机（严格照确认人给的档位）

常量：`STALL_MS = 10 * 60_000`、`NUDGE_LIMIT = 2`（与 `GOAL_IDLE_NUDGES = 2`
`constants.js:153` 同值，沿用群目标"两次不答就停"的既有口径）、`ORPHAN_GRACE_MS = 60_000`、
`TICK_MS = 30_000`。

```
每 tick，对每个 work（在事务里读守卫行）：

A. status !== 'running' → 只更新 seen_status、清 orphaned_at；nudges / last_nudge_at 一律不动。
                            进度签名变化照记 progress_at。
                            （重派后的新 running 沿用旧计数："每单最多 2 次"按 work 累计，不按轮次）
B. status === 'running':
   B1. sig 变了 → progress_at = now（不动 nudges、不动 last_nudge_at：动了就得从头再等 10 分钟）
       审批/用户提问挂起中 → 每 60s 把 progress_at 推到现在，不计停滞
   B2. 孤儿判定（硬信号，先判）。以下为"是孤儿"：
        rt.hasActiveWorkClaim(work.workId) === false
        && 对 sid ∈ {work.sessionId, rt.resolveLogicalSession(work.logicalAddress)}：
             rt.live.get(sid)?.turn === undefined
             && rt.hasSubagents(sid) !== true
             && (rt.runningJobs(sid)?.length ?? 0) === 0
             && rt.waitsForApproval(sid) !== true
        && now - (progress_at ?? work.claimedAt ?? work.updatedAt) >= ORPHAN_GRACE_MS

        首次是孤儿（orphaned_at 为空）：
          ① append 'work.orphaned'，set orphaned_at = now
          ② 立刻尝试唤醒（§5.4）
             deliver 抛错 ⇒ 同一 tick 内 append 'work.escalated'(reason='orphaned_wake_failed')
                            + 推给 Main Bot
        已是孤儿（orphaned_at 非空）且当前 tick 仍满足上面条件：
          若 progress_at < orphaned_at（叫醒后一点动静都没有）
          ⇒ append 'work.escalated'(reason='orphaned_no_progress') + 推给 Main Bot
        回到不孤儿 ⇒ 清 orphaned_at（下次再孤儿就再叫一次）
   B3. 停滞判定：非孤儿 && now - progress_at >= STALL_MS
       nudges === 0 → append 'work.stalled'(nudgeIndex=1)，nudge，nudges=1，last_nudge_at=now
       nudges === 1 → append 'work.stalled'(nudgeIndex=2)
                      + append 'work.escalated'(reason='stalled_twice')
                      + 第二次 nudge + 推给 Main Bot，nudges=2
       nudges >= 2  → 什么都不做（不再叫、不杀、不重派）

升级（'work.escalated'）**每段 running 最多一条**：`escalated_at` 非空就不再升级，payload.reason
记首次原因；work 一旦离开 `running`，`escalated_at` 清空，下次再跑重新给一次预算
（前台/群作业会长期在 running 与 idle 之间来回，不清空就永远只有第一次能被升级）。
nudge 按 work 累计，最多 `NUDGE_LIMIT` 条，重派不清零。
孤儿升级要等 `ORPHAN_GRACE_MS`（60s）——先给唤醒一次机会，再判"叫不醒"。
两者都不动 `works` 行。
```

### 5.3 nudge 发什么、发给谁（按 work 种类分档）

```
[Work #W123 · a team check-in for the work you are on]

请汇报一句话，说明现在属于哪种情况：继续（还差什么）/ 卡点（卡在哪）/ 需要谁（要谁来接）。
不要重开已完成的步骤。
```

| `work.kind` | nudge | 理由（证据） |
|---|---|---|
| `task` | 发，`role: 'work_nudge'`，进 `work.session_id` | 后台任务的会话就是任务自己的会话，回复进任务报告，不污染用户聊天 |
| `foreground` | **不发**，只记事件 + 升级 | 前台 work 的会话就是用户自己的聊天（`createWork` `logicalAddress = foreground:<botId>`，`:1502-1507`），插一条系统消息会直接出现在用户眼前 |
| `room_work` 且 `origin_kind ∈ {'group','group_report'}` | **不发**，只记事件 + 升级 | 这类单由群 relay 驱动，`coordination-db.js:3820-3822`/`:3881-3883` 明确把它们标成 `relay_managed` 交给 `settleRoomBatches`；插消息会和群轮次打架 |

（这一档位是本设计最需要拍板的地方，见 §12.1。）

### 5.4 投递函数与幂等

**函数**：`rt.deliver`（`delivery.js:281`，导出在 `delivery.js:578`）。用到的形态：

```js
await rt.deliver({
  toId: botId,                    // 目标 Bot
  sessionId,                      // 或 logicalAddress；解析顺序见 delivery.js:376
  logicalAddress: work.logicalAddress,
  role: 'work_nudge',             // 或 'work_alert'：两个新 header，改动见 §9
  text,
  work: work.workId,              // 进 source.work，便于会话里回指
  workRef: work.workRef,
  idempotencyKey: event.dedup_key,// DSH 侧幂等：delivery.js:338/450
})
```
- 目标会话解析：`sessionId ?? rt.resolveLogicalSession(logicalAddress) ?? rt.chatOf(toId)`（`delivery.js:376`）；
- `wake` 默认 true → `agent.followup(message, { idempotencyKey })`（`delivery.js:450`），会话空闲则起一轮、忙碌则排队；
- 这些 role 不在 `EXCHANGE_ROLES`（`delivery.js:83`），所以**不写 pair 账本**，不会变成 Bot 之间的对话。

**「已投递」幂等**：`team_events.delivered` / `delivered_at`。
投递成功后同一 tick 内 `markTeamEventDelivered(seq, now)`；投递抛错保持 `delivered = 0`，
下一 tick 由 `claimUndeliveredTeamEvents` 重试，且 `idempotencyKey` 用同一个 `dedup_key`
让 DSH 侧把重复投递吃掉。重启后 `delivered = 0` 的行照旧重试。

### 5.5 升级发给谁

`rt.state.mainBotIds?.[0]`（先例：`goals.js:596` `notifyMainGoalOutcome` → `goals.js:611-617`
`rt.deliver({ toId: mainBotId, role: 'report', ... })`）。差别：本设计用 `role: 'work_alert'`
（不是 `report`），因为 `headerFor` 的 `report` 分支要 `roomName`（`delivery.js:57`），
团队级升级不该伪造群名。
若 `mainBotIds[0] === work.botId`（卡住的正是主 Bot）→ 取下一个 Main Bot；一个都没有则只记事件、
不投递（`rt.deliver` 对未知 Bot 会抛 `Unknown Bot`，`delivery.js:333`）。

## 6. 推送对象与 feed（第 4、7 项）

### 6.1 「caller」到底是哪个字段（结论）

- **caller Bot = `calls.caller_bot_id`**，所在行是 `child_work_id = <workId> AND status = 'open'`
  的那条，用 `coordDb.listCalls({ childWorkId, status: 'open', limit: 1 })`（`coordination-db.js:4872`）读。
  `calls.return_address` 是 caller 的逻辑地址（`createCall` `:1908` `lockedReturnAddress`）。
- `works.parent_work_id` 只在真有一次 call 时被回填（`createCall` `:1925-1929`），
  它指向 caller 的**work**，不是 caller 本身。
- `works.origin_kind` 是自由标签（`'group'`、`'group_report'`、`'request_dedup'`…），**不是** caller。
- `works.room_id` 只在群作业里有值，**不是** caller。
- 没有 open call 的单属于用户/API 发起（`api_run_id` 非空或 `origin_kind = 'request_dedup'`），**没有 caller**。

### 6.2 terminal / needs_verification 推给谁（与预期不同的地方）

**terminal（done/failed/stopped）不新增任何消息。** caller 已经收到结果：`settleWork` 会给父
work 插一条 `kind='result'` 的 inbox 行（`coordination-db.js:3417-3449`）、关掉 call 的 wait
（`:3451-3461`）并唤醒父 work；`handoffs.js:2326-2355` 再补 pair 账本。再推一条系统消息就是
**第二次唤醒同一个 caller**，会在它的会话里多出噪音——所以 terminal 事件只进
`team_events` + `team.event` feed + `team_board()`。

**needs_verification 推一次**（确认人 Phase 1 口径 ②）：它不会自己再动，需要有人拍板，
所以 `work.needs_verification` 事件投一次 `work_alert` 给 **caller**，没有 caller 时给 Main Bot；
守卫的 `notified_at` 保证每段挂起只投一次（离开该状态后清空）。它不会阻塞父单
（`blockingRequiredWaitsFor` 把 `paused`/`needs_verification`/`stopping` 排除，
`coordination-db.js:1066-1080`；`settleWork` 同口径注释 `:3465-3470`）。

**paused 视为停滞证据**：转入 `paused` 且 `pause_reason='no_progress'` 时补一条
`work.escalated`（`reason='paused_no_progress'`），推给 caller/Main Bot 一次。

### 6.3 投递目标与退避（实现口径）

| 事件 | 收件人 | 说明 |
|---|---|---|
| `work.stalled`（nudge） | 该 work 的 Bot（`toId=botId`，`sessionId/logicalAddress` 指向 work 会话） | 只对 `kind='task'` 发；前台/群只记事件不发消息（payload `nudged:false`） |
| `work.orphaned` | 该 work 的 Bot | 同上，只对 `kind='task'` |
| `work.escalated` | caller（`calls.caller_bot_id`）→ 再补 Main Bot（`state.mainBotIds[0]`） | 去重、跳过卡住的 Bot 自己；一个都没有就只记事件 |
| `work.needs_verification` | 同上 | 每段挂起一次 |

投递失败：`delivered=0` 留给下一 tick 重投，`idempotencyKey` 固定为 `dedup_key`（升级再加 `:<toId>`）；
同一事件最多试 2 次（`DELIVERY_ATTEMPTS`），仍失败就标记已处理并 `rt.warn`——**不阻塞 tick**。
`work.orphaned` 是例外：唤醒投递失败时同一 tick 立刻补 `work.escalated`
（`reason='orphaned_wake_failed'`）。

### 6.3 feed

`rt.publishFeed('team.event', payload)`（`feed.js:197`），**一条 `team_events` 行发一条**，
在该 SQLite 事务提交之后立即发，不合并、不节流；单次 tick 最多发 50 条，多余的留给下一 tick。

```js
{ seq, at, kind, workId, workRef, botId, fromStatus, toStatus }
```
**不带** `payload_json`（NUL/长文本不进 SSE），需要细节的消费者用 `team_events(since)` 或
`team_board()` 二次读。`rt.publishFeed` 在无监听者时自己短路（`feed.js:197-200`），不需要我们判。

## 7. 工具（第 6 项）

三个工具都 `rt.teamTools.push(defineTool({...}))`（`defineTool` 来自
`@deepseek-ai/dsh-tools`，先例 `goals.js:816`、`schedules.js:348`）。

**主 Bot 专属的两个工具不进普通 Bot 的工具面**：`team_board` / `team_events` 加进
`BUILTIN_PACKS['team-admin'].tools`（`builtin-packs.js:5`），于是
`hiddenTeamToolsFor`（`tools.js:2180`）对非主 Bot 把它们藏掉，`filterBuiltinTools`
（`builtin-packs.js:50`）也不会把它们放进请求——**隐藏而不是"调用时才拒绝"**：
每次请求都要为工具描述付 token，而 worker Bot 永远用不到这两条。
`team_report_work` 对所有 Bot 开放（它就是给 worker 用的）。
执行期仍保留 `rt.isMain` 兜底：

```js
const self = rt.selfOf(exec.agent?.id)
if (rt.isMain(self) !== true) return 'Only a Main Bot can read the team board. Ask the Main Bot.'
```

### 7.1 `team_board()`

- 入参：`{}`（`additionalProperties: false`）。
- 出参（`output.schema`，先例 `schedules.js:360-372`）：

```js
{
  at,
  counts: { running, queued, waiting, paused, needsVerification, stalled, orphaned },
  active: [{
    workId, ref, bot, kind, status, title, since,
    caller,            // §6.1 的 caller Bot 名，可能缺
    nudges, stalledForMs, orphaned, escalated,
  }],
  paused: [{ workId, ref, bot, reason, status, at }],  // channel.js:342-378 同字段
}
```
- 数据源：`coordDb.listWorks({ activeOnly: true, limit: null })` + `listCalls` + `listWorkGuards`。

### 7.2 `team_events(since, kind?, bot?, limit)`

- 入参：`since`(integer, 默认 0)、`kind`(string, 枚举同 §4.3 + 三种守卫事件)、`bot`(string, Bot 名或 id)、`limit`(integer 1–200, 默认 50)。
- 出参：`{ events: [...], nextSince }`，`nextSince = events.at(-1)?.seq ?? since`，
  便于"读一页再读下一跳"。`bot` 用 `rt.findBot(nameOrId)`（`store.js:1764`）解析。

## 8. 测试计划（第 8 项）

新增文件，全部放 `ds-bot/test/`：

### 8.1 `ds-bot/test/coordination-db-team-events.test.js`（表与升级，最重要）

用 `coordination-db.test.js:31` 的 `makeDb(t)` 同一写法（`openCoordinationDb({ home, now })` 临时目录）。

| 用例名 | 判据怎么红 |
|---|---|
| `team event tables are created on a fresh database` | 删掉 `SCHEMA_SQL` 里的拼接 ⇒ `sqlite_master` 查不到 `team_events` |
| `an existing v4 database gains the tables without a version bump` | 先用旧 schema 建库（`PRAGMA user_version = 4` 且无新表）→ 关闭 → 重开 → 断言两表存在且 `user_version === 4`。漏掉 §3.2 的补表块 ⇒ 表不存在；改成升版本 ⇒ 版本断言红 |
| `appendTeamEvent deduplicates on dedup_key` | 同键插两次，第二次 `inserted === false`，行数仍 1 |
| `listTeamEvents pages by seq and filters by kind and bot` | 插 3 条，`since` 翻页少一条就红 |
| `markTeamEventDelivered only flips undelivered rows` | 二次标记返回 `false`，`delivered_at` 不变 |
| `settledWorksWithLiveGuard finds settles missed while stopped` | 守卫 `seen_status='running'` + `works.status='done'` ⇒ 命中；`seen_status='done'` ⇒ 不命中 |

### 8.2 `ds-bot/test/team-events.test.js`（状态机，注入时钟 + 假 delivery）

骨架：`createRuntime(fakeContext(), { home: tmp })`（同 `install.test.js:11-31`），
然后 `rt.teamEventsNow = () => t`、`rt.teamEventsTickMs = 0`（关掉自动 tick）、
`rt.deliver = async args => { sent.push(args); return 'x' }`（`rt.deliver` 是运行期经 `rt` 调的，
见 `ds-bot/index.js:95-97` 的注释），works 用 `rt.coordDb.createWork(...)` 造，然后手动
`await rt.teamEventBusTick()`。

| 用例名 | 判据怎么红 |
|---|---|
| `a status transition becomes exactly one event` | `queued → running`，只 `tick` 一次得 1 条 `work.started`；去掉 `seen_status` 比较 ⇒ 每 tick 都插一条 |
| `repeated ticks do not duplicate an unchanged status` | 连 `tick` 三次，行数仍 1 |
| `a job that settles while the bus is down is recorded on the next tick` | 手工把库改成 `done`（绕过 `onWorkSettled`），下一 tick 出 `work.done`；漏 §4.4 的 join ⇒ 0 条 |
| `running with no progress for ten minutes gets one nudge` | `t=0` 起 `running`，`t=9:59` 无事件，`t=10:00` 恰一条 `work.stalled` + 一次 `rt.deliver`；把阈值写成 60s ⇒ `9:59` 就红 |
| `a second ten minutes gets a second nudge and one escalation` | `t=20:00` ⇒ 第二条 `work.stalled`（nudgeIndex=2）+ 一条 `work.escalated`，`deliver` 共 3 次（2 nudge + 1 升级） |
| `a third window stops nudging and never kills or redispatchs` | `t=30:00`/`40:00` 之后 `deliver` 次数不变、`works.status` 仍是 `running`、`ready` 表没新增；一旦偷调 `stopWork`/`requeueStrandedRunningWork` 就红 |
| `escalation happens at most once per work` | 先走完 20 分钟的双 nudge 升级，再让同一个 work 变成孤儿并唤醒失败 ⇒ `work.escalated` 仍只有 1 条（`escalated_at` 有值即不再升） |
| `progress resets the window without clearing the nudge count` | `t=10:00` 第一次 nudge（nudges=1）→ `t=12:00` 改 `entry.toolCount`（progress_at=12:00，nudges 仍 1）→ `t=20:00` 无事件、`t=22:00` 出第二条 `work.stalled`（nudgeIndex=2）+ `work.escalated`；若进度时把 `nudges` 清零，22:00 只会再来一条 nudgeIndex=1、没有 escalated ⇒ 红 |
| `running without a live turn is recorded as orphaned and woken once` | 造 `running` 但 `rt.live` 无 `turn`、`hasActiveWorkClaim` false、`claimedAt` 早于 60s ⇒ `work.orphaned` + 一次 deliver |
| `a failed wake escalates immediately` | 让 `rt.deliver` 抛 `Unknown Bot` ⇒ 同一 tick 既有 `work.orphaned` 又有 `work.escalated` |
| `a foreground or relay-managed work is never nudged` | `kind='foreground'` 与 `kind='room_work', origin_kind='group'` 各造一单，10 分钟只出 `work.stalled`，`deliver` 0 次 |
| `a read-only host writes nothing` | `rt.readOnly = () => 'read-only'` ⇒ tick 后两表行数 0（含守卫） |
| `terminal events never send a second message to the caller` | 子单落定 ⇒ `deliver` 0 次（结果由 `settleWork` 的 inbox 行负责） |
| `delivery retries an undelivered event with the same idempotency key` | 首次 `deliver` 抛错 ⇒ `delivered=0`；下一 tick 重投，`idempotencyKey` 与首投相同 |
| `every appended event is published to the feed` | 覆写 `rt.publishFeed` 收参数 ⇒ `team.event` 条数 === 新增行数 |

### 8.3 `ds-bot/test/team-events-tools.test.js`

| 用例名 | 判据怎么红 |
|---|---|
| `team_board and team_events are offered to Bot sessions` | `rt.teamTools` 里找得到两个名字（漏 push 即红） |
| `a non Main Bot is refused with a readable reason` | `rt.isMain` 返回 false 时 `execute` 返回以 `Only a Main Bot` 开头的字符串 |
| `team_board lists a stalled work with its nudge count` | 造守卫 `nudges=1, progress_at=now-11min` ⇒ `counts.stalled === 1` 且该行 `nudges === 1` |
| `team_events pages forward with nextSince` | `limit=2` 时 `events.length === 2`、`nextSince` 等于第二条 `seq`，用它再读拿到剩下的 |

### 8.4 必须同步改的既有测试

- `ds-bot/test/install.test.js:58` 的 `ctx.calls` 快照：在 `'effect ds-bot: live feed'`（`:246`）
  之后、`'effect ds-bot: font route ds-bot-serif-latin.woff2'`（`:247`）之前插入
  `'effect ds-bot: team event bus'`。**不改就红**（这条正好证明模块插对了位置）。
- `node scripts/rt-contract.mjs --write-types` 重生成 `ds-bot/src/host/rt-types.d.ts`
  （`rt-contract.test.js:60-69` 会比对），并在
  `ds-bot/test/rt-contract-baseline.json` 的 `externalHooks` 里登记 `teamEventsNow`、
  `teamEventsTickMs`（先例 `:65` `schedulerReconcileIntervalMs`）。

## 9. 文件清单（第 9 项）

| 文件 | 改动 |
|---|---|
| `ds-bot/src/host/team-events.js` | **新增**：tick、事件推导、守卫、nudge/升级、两个工具、feed 发布 |
| `ds-bot/src/host/coordination-db.js` | 加 `TEAM_EVENTS_SQL`、拼进 `SCHEMA_SQL`、§3.2 的补表块、8 个句柄函数 + 2 个 `map*`（**不改任何现有表/列**） |
| `ds-bot/src/host/delivery.js` | `headerFor`（`:29-67`）加 `work_nudge` / `work_alert` 两个分支；不动 `deliver` 参数 |
| `ds-bot/index.js` | `MODULES`（`:102`）插入 `teamEvents`，加一行 import |
| `ds-bot/src/host/rt-types.d.ts` | 由 `node scripts/rt-contract.mjs --write-types` 生成 |
| `ds-bot/test/` | 3 个新测试文件 + `install.test.js` 那一行 + `rt-contract-baseline.json` 两个 hook |

⛔ 不动：`client.js` 与 `ds-bot/src/client/`（无 UI）、`CHANGELOG.md`、任何现有表的 DDL。

## 10. 上游化风险与合并方式（第 10 项）

| 耦合点 | 风险 | 处理 |
|---|---|---|
| `MODULES` 顺序（`index.js:102`） | 上游每加一个模块都要改这行和 `install.test.js` 快照，冲突率最高 | 只改 `MODULES` 一行 + `install.test.js` 一行；冲突时按 `scripts/merge-dev.sh` 保留两侧，并把新 effect 行插在自己模块的相邻位置 |
| `SCHEMA_SQL` 与补表块（`coordination-db.js:281/807-826`） | 上游若正好在升 `SCHEMA_VERSION` 或改 `inbox` 迁移，补表块位置会挪 | 补表块用 `sqlite_master` 判存在，和版本无关；合并时把块放在"最后一个 ALTER 块之后"即可 |
| `rt.*` 契约（`rt-contract.test.js`） | 新增 `rt.teamEventBusTick`/`rt.teamEventsNow`/`rt.teamEventsTickMs` 会要求重生成 types | `--write-types` 通常只增不改；两个 timing/clock hook 要在 baseline 登记，否则 `danglingReads` 红 |
| `delivery.js` 的 `headerFor` | 上游频繁改 header 文案，冲突就在这一大串 `if` | 新增两个分支放在最后 `if (role === 'reply')` 之前，与现有分支无交叉 |
| `works` 状态机语义 | 上游若新增状态（如真的开始写 `stopping`），映射表要补 | 映射表覆盖 `WORK_STATUSES`（`coordination-db.js:65-76`）全部取值；遇到未映射状态在 tick 里 `rt.warn` 一次而不是静默 |
| 大小 | `coordination-db.js` 已 226KB | 只加约 130 行，且集中在 `map*` / DDL / 句柄返回三处 |

## 11. 与预期不符之处（查证结论，请确认人复核）

### 11.1 「停滞」已经有一套完全不同的机制，且会**自动 pause**
`recordProgressCheck`（`coordination-db.js:3678`）按"同一 `unresolvedKey` + 同一
`progress_signature` 被访问 `DEFAULT_STAGNATION_THRESHOLD = 3` 次"判停滞，命中后**直接
`pauseWork(reason: 'no_progress')`**（`:3736-3752`）。它是**次数**语义、**会杀**（停）作业；
确认人要的是**墙钟**语义、**不杀**。两者必须并存但不能互相踩：事件总线只读
`stagnation_count`，绝不写 `stagnation_*`，也绝不调用 `recordProgressCheck` / `rt.recordWorkProgress`。
本设计的 `work.stalled` 与它的 `paused(no_progress)` 是两个不同事件，可能先后出现（先被
paused 的单不再是 `running`，本设计随即停止计时）。

### 11.2 `rt.markWorkWorked` 是空函数
`handoffs.js:1891` `const markWorkWorked = () => {}`（兼容残留）。所以"工具调用算不算进展"
必须自己从 `rt.live` 的 `toolCount` 读，不能指望 work 行上有痕迹。

### 11.3 `stopping` 状态不可达
`works.status` 的 CHECK 里有 `stopping`（`:288-290`），但全仓**没有任何一处把它写进去**
（只有查询/校验在读）。所以事件映射表里它是"不可达"，不产生 `work.stopping`。

### 11.4 `ctx.calls` 快照会锁死插入位置
`install.test.js:58` 是全量 `deepEqual`。新模块只要注册 `ctx.effect` 就必须改这一行——
反过来说，这行改在哪里，就证明了模块插在哪里。实现时它落在 `'on agent/created'` 与
`'on agent/status'` 之间（`learning` 的监听之后、`browser` 的监听之前）。
另外 `install.test.js:360` 还锁了 `rt.teamTools.at(-1) === 'read_browser'`，这是模块必须排在
`browser` 之前的硬约束（见 §2.1）。

### 11.5 本仓没有 `dev` 的本地引用
`remote.origin.fetch` 原本只镜像 `refs/heads/main`，`git branch -r` 看不到 `dev`；
`origin/dev` 实际存在（`a7df74deb`；`git rev-list --left-right --count main...origin/dev` = `2 111`，
即 `main` 独有 2 个提交、`dev` 多出 111 个）。已补 refspec 并从 `origin/dev` 开分支
（AGENTS.md:51 要求从最新 `dev` 开、PR 进 `dev`）。

## 12. 待确认人拍板

1. **nudge 的可见性**（§5.3）：`foreground`/`room_work(group)` 我按"不插系统消息、只升级"设计。
   若你要的是"连前台也提醒"，那 nudge 会出现在用户自己的聊天里，需要你点头。
2. **nudge 的回答落在哪**：现在 nudge 的话术让 Bot 在**原会话**里回一句，回答留在那个会话
   （任务报告/群聊/自己的聊天），事件总线只从"进度签名变了"推断它答了。若你要的是
   "回答变成一条事件给 Chief 读"，得加一个 `team_report_work` 工具给 Bot 调——这是新工具面，
   本轮没写。
3. **`work.escalated` 的收件人**：默认 `state.mainBotIds[0]`。你们有多个 Main Bot 时，是固定给
   第一个、还是给"不卡住的那个"、还是全部？
4. **保留期**：`team_events` 默认留 7 天或 5000 行（只删已投递的）。要更长就改常量。
5. **文档名**：本轮按你给的 `docs/plans/team-event-bus.md`；上游 PR 时按仓规改成
   `2026-12-10-team-event-bus.md` 并补 `docs/plans/README.md` 索引行，可以吗？

## 12. 运行时验证（真实 bench，2026-12-10）

隔离环境：WSL2 Ubuntu 22.04 + 便携 Node v22.24.0 + mini harness（npm 上已构建的
`@deepseek-ai/dsh@0.2.2-rc.5`，`/root/bench-harness`），bench 数据目录
`.dsh-test-smoke` 软链到 `/root/bench-home`（ext4，能设 0600）；**从未接触用户运行的
DS Bot 与 `~/.dsh`**。端口 web **3096** / mock **8796**，
`CONTEXT_WINDOW=100000 CHECK_RATIO=0.45`，`MOCK_LOG_TOOLS=1 MOCK_LOG_CHARS=20000`。
插件加载确认：`dsh web: http://127.0.0.1:3096/?token=…`，web.log 无
`skipping profile bundle "ds-bot"`。

### 12.1 工具面按角色分流

同一 bench 里 21 个带团队工具的请求只落在两个会话上：

```
session 8ce7cbc0 -> ["team_board","team_events","team_report_work"]   # Chief（Main）
session feb3d0f2 -> ["team_report_work"]                              # Writer（worker）
```

worker 调 `team_board` 得到 `The tool team_board is not in my tool list.`——
不是"调用被拒"，是**根本没下发**（见 §7 与 `builtin-packs.js`）。

### 12.2 一单真实派活：W2 的完整迁移

`Chief → 转告 Writer: 早`（mock 已有命令 → `delegate_work`）。`team_events` 里该 work：

```json
{"seq":5,"kind":"work.queued","from_status":null,"to_status":"queued","work_ref":"W2","bot_id":"session-db03…"}
{"seq":6,"kind":"work.started","from_status":"queued","to_status":"running","work_ref":"W2"}
{"seq":8,"kind":"work.done","from_status":"running","to_status":"done","work_ref":"W2"}
```

字段齐全（work_id / work_ref / bot_id / from_status / to_status / at）。

**终态不重复推**：caller 的 inbox 里引用 W2 的 `result` 行**恰好 1 条**
（`dedup_key = call:c_6da63f4b…:result`），`calls` 行 `status=done, delivery_status=delivered`；
同一 caller 的另一条 result 属于更早的 `create_bot` 流程，不是 W2 的重复推送。

### 12.3 卡住：真 `work.stalled` + nudge

让 Writer 接一单 `慢慢做 660`（mock 让回复延迟 660 秒，turn 全程存活），10.5 分钟时抓取：

```json
{"seq":16,"kind":"work.stalled","payload":{"nudgeIndex":1,"idleForMs":600357,"botId":"session-db03…"}}
guard: {"work_id":"3bda21ae…","nudges":1,"progress_at":1796897921903,"orphaned_at":null}
mock 日志里的催办请求：1 条（prompt 含 "[Work #W3 · a team check-in on this work …]"）
升级请求：0 条（第 1 次 nudge 不升级，符合设计）
```

turn 存活、work running、进度 600s 不动 → 走的是 `work.stalled`（`orphaned_at` 为空，
不是 orphaned），nudge 真的进了那个 work 的会话。

同一轮里还验证了"running 但没人在跑"的分支：直接插一条 `status='running'` 且
`claimed_at` 早 11 分钟的 task work，2 秒内得到

```json
{"kind":"work.orphaned","payload":{"idleForMs":660449,"botId":"session-db03…"}}
```

并投出 1 条唤醒（mock 日志同样看到 `team check-in`），与 §5.2 的 B2 一致。

### 12.4 `team_report_work` 重置计时

对上述孤儿探针（work_ref `W99`）从 worker 会话调用报告，前后守卫行：

```json
before: {"nudges":1,"progress_at":1796896616999,"reported_at":null}
after : {"nudges":1,"progress_at":1796897282019,"reported_at":1796897282019,
         "report_status":"working","report_note":"仍在外采数据"}
progress advanced: 665020 ms
事件: {"kind":"work.reported","payload":{"status":"working","note":"仍在外采数据","workRef":"W99"}}
```

即报告把 `progress_at` 推到报告时刻（下一轮 10 分钟从这里重新起算），并留下一条
`work.reported` 事件——计时器真的被重置，不是只在单测里。

### 12.5 第 2 次 nudge 与 20 分钟升级（task）

同一 bench 里让 Writer 接一单 `慢慢做 1300`（W3），从 running 起算跑满 20 分钟。时间线
（UTC；本地 +08:00）：

| 时刻 | 事件 |
|---|---|
| 10:39:31.125 | W3 claimed |
| 10:39:31.479 | `work.started`（title `慢慢做 1300`） |
| 10:44:32.940 | mock 收到静默流的第 1 次重试（同一 prompt） |
| 10:49:32.617 | `work.stalled` 第 1 次，`idleForMs 600040`，`delivered_at 10:49:33.755` |
| 10:49:32–34 | DSH 对静默流重试一次后截断 turn：web.log `Stopping repeated stream-stall timeout retries for session-8ee9… after 1 retry (turn 3, step 1, silent 300490ms)`；work 被重新置 running，写入落在 10:49:34.144，守卫 `progress_at` 随之为 10:49:34.565 |
| 10:54:33.621 | 下一次 prompt 带上第 1 条 check-in（mock 日志） |
| 10:59:35.454 | `work.stalled` 第 2 次，`idleForMs 600889`（距 progress 锚 600.889s、距第 1 次 nudge 602.837s）；同一毫秒 `work.escalated`，`reason stalled_twice`；两条 `delivered_at` 10:59:35.597 / 10:59:35.636 |
| 10:59:56 | 取证窗口结束：无第 3 条 stalled/escalated；W3 仍是 running（未杀、未重派） |
| 11:04:34.615 | mock 流最终超时，W3 `failed`（`TIMEOUT: DeepSeek Messages stream idle timeout`）；守卫离开 running，`escalated_at` 清空，`nudges` 仍为 2 |

事件 JSON（`team_events` 原样）：

```json
{"seq":11,"kind":"work.stalled","work_ref":"W3","payload":{"nudgeIndex":1,"idleForMs":600040,"botId":"session-8ee9…"},"delivered":1}
{"seq":15,"kind":"work.stalled","work_ref":"W3","payload":{"nudgeIndex":2,"idleForMs":600889,"botId":"session-8ee9…"},"delivered":1}
{"seq":16,"kind":"work.escalated","work_ref":"W3","payload":{"reason":"stalled_twice","idleForMs":600889},"delivered":1}
```

守卫：`nudges=2`、`last_nudge_at=escalated_at=10:59:35.454`、`orphaned_at=null`。
升级文本被 caller（Chief）读到（mock 日志 11:04:37.600）：
`[Team check · work stalled twice] Work #W3 on Writer has not moved for 10 minutes after two check-ins.`

**nudge 注入计数**：2 条 nudge 事件都 `delivered=1`。模型侧读到的是第 1 条——Writer 的 task
会话 prompt 在 10:54:33.621、10:59:34.462、11:04:36.989、11:09:38.383 各带 1 段
`[Work #W3 · a team check-in on this work · answer in one line]`（重试复用同一 prompt，
所以第 1 条重复出现）；第 2 条投递后，会话正在跑长 turn，11:04:34 的流超时先让 work 失败，
没等到下一次 prompt 读它。

**要如实说明的一点**：mock 靠"延迟回复"维持活 turn，但 DSH 对静默流有 ~300s stall 超时，
重试一次后 ~600s 截断（web.log 的 `silent 300490ms`）。所以第 10 分钟那次 turn 结束让
work 重新置 running，事件总线把这次写回记为进展（`progress_at` 从 10:49:34.565 重新起算），
第二个 10 分钟窗口因此从 10:49:34 数到 10:59:35。W3 的 `status` 全程是 running，没有
done/failed/paused——这正是"持续 running 不汇报"；单 turn 的截断是 mock/DSH 的限制，
不是总线行为。它也顺带验证了"进展重置窗口、nudge 计数不清零"（§8.2 同名用例）。

### 12.6 foreground：只升级、不插消息

按 W275 允许的方式**构造**一条 foreground work 行（`fg:session-75c8…`，`status='running'`，
`claimed_at=10:39:33.106`），并在同一会话里放一条活 turn（mock 的
`[Message from Chief]\n慢慢做 1300`，延迟回复；同样在 ~600s 被 DSH 截断）。目的是让
`isOrphaned()` 看到 `rt.live` 里有 turn，从而走 stalled 分支而不是 orphaned。

10:49:34.565（`idleForMs 601459`）：

```json
{"seq":12,"kind":"work.stalled","work_ref":null,"payload":{"nudgeIndex":0,"nudged":false,"idleForMs":601459,"botId":"session-75c8…"},"delivered":1}
{"seq":13,"kind":"work.escalated","work_ref":null,"payload":{"reason":"stalled_unattended","idleForMs":601459},"delivered":1}
```

守卫：`nudges=0`、`escalated_at=10:49:34.565`、`orphaned_at=null`。

- **没有 nudge**：Coder 会话的 mock prompt 里没有任何 `team check-in`；`work_nudge` 投递 0 条
  （守卫 `nudges=0`）。`work.stalled` 带 `nudged:false`，`noticeFor` 直接返回不投递。
- **升级到了 Chief**：`escalated` 的 `delivered_at=10:49:35.516`；Chief 的会话在
  10:59:33.521 读到 `[Team check · work stalled unattended] Work #fg:session-75c8… on Coder
  has not moved for 10 minutes and no longer moves on its own.`（mock 的并发节流让模型读取
  晚了约 10 分钟；投递本身在升级时刻完成）。
- **证据窗口之后**：Coder 的活 turn 在 ~10:54:34 被截断，这条构造行仍在 running，
  于是 10:54:34.204 出现 `work.orphaned {"idleForMs":901098}`（`delivered=1`，但 foreground
  不唤醒，所以没有消息）；`escalated_at` 已置位，没有第二条升级。这是构造行在活 turn
  结束后的自然结果，列在这里避免误读。
- 一个文案问题：foreground work 没有 `work_ref`，升级文本里出现原始 id
  `Work #fg:session-…`。是否改成 "its own chat" 需要另开一单（本轮只取证，未改代码）。

### 12.7 未验（更新）

- **真实用户前台 turn**：bench 里用 `/api/bot send` 给 Bot 聊天窗口发消息不会把 foreground work
  翻成 running（25 秒的慢 turn 期间 fg 一直 idle，`meta` 无 `directTurn`），所以 §12.6 的 fg 行
  是构造的；真实用户 turn 走的是同一分支，单测已覆盖。具体原因未深挖（可能与 mini harness 的
  `sessionController`/`session/event` 路径有关）。
- **完全连续的 20 分钟 turn**：mock 的静默流活不过 ~600s（DSH stall 超时 + 1 次重试），
  所以第 2 次 nudge 前 work 经历了一次截断→重新 running；第 2 条 nudge 的消息也在
  11:04:34 的流超时前没被模型读走。若要在完全连续的 turn 上复跑，需要更长的 stall 超时
  或真实模型。
- **`room_work`** 的"只升级不插消息"仍未单独在 bench 复跑（单测
  「a group work driven by its relay is never messaged either」覆盖）。

取证脚本与原始记录（未入库）：`.work/w275-run.mjs`、`.work/w275-run.jsonl`、
`.work/w275-evidence.json`。bench 已 stop，3096/8796 已释放，`.dsh-test-smoke` 已删。
