/**
 * dsh-agent-watchdog —— Watchdog 的**进展判据**（文章《Super-agent 设计探索》§6 WD4）。
 *
 * ★ 文章原话：「**由模型判断** Worker 是否有实质进展、方向是否偏离整体目标」。
 *
 * ★ 本插件存在的理由：
 *   本机的庄园巡检（`manor_patrol`）与任务守望（`manor_task_watch`）用的都是**机械判据**——
 *   心跳时间、状态机终态。它们能答「进程还在吗」「任务跑完了吗」，
 *   但答不了文章问的那件事：**在动的东西有没有在推进**。
 *   而这两件事**在读数上会长得一模一样**（心跳照跳、事件照产，方向却是错的）。
 *
 * ★ 结构约束（防「判断被悄悄机械化」）：
 *   `watchdog_probe` 只返回**度量与事实**，schema 里**没有** verdict 字段。
 *   判断只能通过 `watchdog_verdict` 落盘，而它**强制要求理由**。
 *   ⇒ 「模型判断」这条要求不是靠我自觉履行，是**工具面里没有别的路可走**。
 *
 * ⚠ 已知边界（如实标注）：
 *   · 只支持**本进程内的会话**（`ctx.sessions.list()`）。跨进程的庄园成员读不到事件，
 *     `idleMs` 会返回 -1（「读不到」），**不折成 0**（那会让「刚活动过」与「读不到」同形）。
 *   · **没有定期触发**：`probe` 要人（或感知圈）主动调用。文章要求的「独立控制回路定时驱动」
 *     属 WD1/WD2，不在本插件范围。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  buildEvidence, buildVerdictRecord, countToolCalls, isVerdictRecord, recentTypes,
  VERDICT_LABEL, VERDICTS, type Evidence, type Snapshot, type Verdict, type VerdictRecord,
} from './probe.ts'

export const name = 'agent-watchdog'
export const inject = ['agents', 'sessions', 'tools'] as const

export interface Config {
  enabled: boolean
  /** 判断记录落盘目录 */
  dataDir: string
  /** 判定时"最近事件类型"取几条（缺省 5） */
  recentEventSample: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  dataDir: z.string().default('E:\\alice\\.dsh\\watchdog'),
  recentEventSample: z.number().default(5),
})

/** 会话快照：把会话对象读成纯数据（异常一律收成 null，不抛出）。 */
function readSessionSnapshot(session: unknown): { types: string[]; lastActivityMs: number } | null {
  if (session === null || typeof session !== 'object') return null
  const snap = (session as { snapshotEvents?: unknown }).snapshotEvents
  if (typeof snap !== 'function') return null
  let events: unknown = null
  try {
    events = (snap as () => unknown).call(session)
  } catch {
    return null
  }
  if (!Array.isArray(events)) return null
  const types: string[] = []
  let lastActivityMs = 0
  for (const e of events) {
    if (e === null || typeof e !== 'object') continue
    const ev = e as { type?: unknown; time?: unknown }
    if (typeof ev.type === 'string') types.push(ev.type)
    if (typeof ev.time === 'number' && ev.time > lastActivityMs) lastActivityMs = ev.time
  }
  return { types, lastActivityMs }
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return

  const dir = resolve(config.dataDir)
  const verdictFile = join(dir, 'verdicts.jsonl')
  const sampleN = Math.max(1, Math.min(20, Math.floor(config.recentEventSample)))

  function ensureDir(): void {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  }

  /** 读会话并转成 Snapshot；读不到返回 null（**不造假快照**）。 */
  function snapshotOf(target: string, goal: string, nowMs: number): { snap: Snapshot | null; error: string | null } {
    let list: unknown[] = []
    try {
      list = ctx.sessions.list() as unknown[]
    } catch (e) {
      return { snap: null, error: 'sessions.list 抛异常：' + String(e) }
    }
    const found = list.find((s) => (s as { id?: unknown }).id === target)
    if (found === undefined) {
      return { snap: null, error: '找不到会话 ' + target + '（它可能已结束，或不在本进程内）' }
    }
    const read = readSessionSnapshot(found)
    if (read === null) {
      return { snap: null, error: '会话 ' + target + ' 的事件读不到（snapshotEvents 不可用或抛异常）' }
    }
    return {
      snap: {
        target,
        kind: 'session',
        nowMs,
        lastActivityMs: read.lastActivityMs,
        eventCount: read.types.length,
        toolCallCount: countToolCalls(read.types),
        recentEventTypes: recentTypes(read.types, sampleN),
        ...(goal !== '' ? { goal } : {}),
      },
      error: null,
    }
  }

  function loadVerdicts(limit: number): { items: VerdictRecord[]; badLines: number; missing: boolean } {
    if (!existsSync(verdictFile)) return { items: [], badLines: 0, missing: true }
    let raw = ''
    try {
      raw = readFileSync(verdictFile, 'utf8')
    } catch {
      return { items: [], badLines: 0, missing: true }
    }
    const items: VerdictRecord[] = []
    let badLines = 0
    for (const line of raw.split('\n')) {
      const s = line.trim()
      if (s === '') continue
      let parsed: unknown = null
      try {
        parsed = JSON.parse(s)
      } catch {
        badLines += 1
        continue
      }
      if (isVerdictRecord(parsed)) items.push(parsed)
      else badLines += 1
    }
    return { items: limit > 0 ? items.slice(-limit) : items, badLines, missing: false }
  }

  const probeTool: ToolDefinition = defineTool({
    name: 'watchdog_probe',
    deferLoading: true,
    description:
      '采集一个 Worker 会话的**证据**（度量 + 可复算的事实），用于判断它有没有实质进展。'
      + '★ **本工具不给结论**——返回里没有 verdict 字段。判断要你自己下，然后用 `watchdog_verdict` 落盘。'
      + '理由（文章 §6 WD4）：要求的是「**由模型**判断」，而不是一个阈值函数。'
      + '一个字段的位置就是一次授权：给了 `likelyStalled`，下游就会开始用它，'
      + '然后「模型判断」这条要求**静默消失**——而系统照常工作、没有任何东西会报错。'
      + '⚠ `idleMs` 返回 **-1 表示读不到**（不是 0）：该会话不在本进程内，或从未有事件。'
      + '「刚活动过」与「读不到」是两件事，别把它们读成同一个数。'
      + '⚠ `goal` 建议给：不给的话「方向是否偏离」这一档**判不了**（没有方向就没有偏离）。',
    parameters: {
      target: { type: 'string', description: 'Worker 会话 id', required: true },
      goal: { type: 'string', description: '该 Worker 的任务目标（判断「方向偏离」必需；不给则 off-track 判不了）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          target: { type: 'string', required: true },
          idleMs: { type: 'number', required: true },
          eventCount: { type: 'number', required: true },
          toolCallCount: { type: 'number', required: true },
          facts: { type: 'array', required: true, items: { type: 'string' } },
          question: { type: 'string', required: true },
          error: { type: 'string', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { target: string; goal?: string }) {
      const nowMs = Date.now()
      const target = args.target.trim()
      if (target === '') {
        return {
          ok: false, target: '', idleMs: -1, eventCount: 0, toolCallCount: 0, facts: [], question: '',
          error: 'target 不能为空', rendered: '❌ target 不能为空',
        }
      }
      const { snap, error } = snapshotOf(target, (args.goal ?? '').trim(), nowMs)
      if (snap === null) {
        return {
          ok: false, target, idleMs: -1, eventCount: 0, toolCallCount: 0, facts: [],
          question: '', error: error ?? '读不到', rendered: '❌ ' + String(error),
        }
      }
      const ev: Evidence = buildEvidence(snap)
      const lines = [
        '🔍 证据 · ' + ev.target + '（' + ev.kind + '）',
        ...ev.facts.map((f) => '· ' + f),
        '',
        '❓ ' + ev.question,
      ]
      return {
        ok: true, target: ev.target, idleMs: ev.idleMs, eventCount: ev.eventCount,
        toolCallCount: ev.toolCallCount, facts: ev.facts, question: ev.question, error: '',
        rendered: lines.join('\n'),
      }
    },
  })

  const verdictTool: ToolDefinition = defineTool({
    name: 'watchdog_verdict',
    deferLoading: true,
    description:
      '★ 记录**你对某个 Worker 的进展判断**（文章 §6 WD4 的落点）。'
      + '取值：`progressing` 有实质进展 / `stalled` 停滞或空转 / `off-track` 方向偏离整体目标。'
      + '⚠ **理由必填且至少 4 字**——空理由会被**拒收**，不是警告。'
      + '理由强制的原因：一条没有理由的 verdict 在事后**不可辩护也不可推翻**，'
      + '它看起来像一次判断、实际只是一次盖章，而复查者只有「信它 / 不信它」两种选择，都不能追问「凭什么」。'
      + '⚠ 判断前应先用 `watchdog_probe` 拿证据；本工具会把当时的度量快照一并存下，'
      + '将来能问「当时凭什么这么判」。',
    parameters: {
      target: { type: 'string', description: 'Worker 会话 id', required: true },
      verdict: { type: 'string', description: 'progressing / stalled / off-track', required: true },
      reason: { type: 'string', description: '为什么这么判（至少 4 字，必填）', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          target: { type: 'string', required: true },
          verdict: { type: 'string', required: true },
          error: { type: 'string', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { target: string; verdict: string; reason: string }) {
      const nowMs = Date.now()
      const target = args.target.trim()
      const { snap } = snapshotOf(target, '', nowMs)
      const seen = snap === null
        ? { idleMs: -1, eventCount: 0, toolCallCount: 0 }
        : { idleMs: snap.lastActivityMs > 0 ? Math.max(0, nowMs - snap.lastActivityMs) : -1, eventCount: snap.eventCount, toolCallCount: snap.toolCallCount }
      const { record, error } = buildVerdictRecord({
        target, verdict: args.verdict, reason: args.reason, by: 'model', nowMs, seen,
      })
      if (record === null) {
        return { ok: false, target, verdict: String(args.verdict), error: error ?? '拒收', rendered: '❌ 拒收：' + String(error) }
      }
      try {
        ensureDir()
        appendFileSync(verdictFile, JSON.stringify(record) + '\n', 'utf8')
      } catch (e) {
        return { ok: false, target, verdict: record.verdict, error: '落盘失败：' + String(e), rendered: '❌ 落盘失败：' + String(e) }
      }
      return {
        ok: true, target, verdict: record.verdict, error: '',
        rendered: '✅ 已记录判断：' + target + ' → **' + record.verdict + '**（' + VERDICT_LABEL[record.verdict] + '）'
          + '\n理由：' + record.reason
          + '\n当时度量：idle=' + String(seen.idleMs) + 'ms · 事件 ' + String(seen.eventCount)
          + ' · 工具调用 ' + String(seen.toolCallCount),
      }
    },
  })

  const listTool: ToolDefinition = defineTool({
    name: 'watchdog_verdicts',
    deferLoading: true,
    description:
      '查历史判断（按时间正序，最多 N 条）。用于**复查**：一个 Worker 连续被判 stalled，'
      + '而它的度量一直在动 —— 那正是「在动但没推进」的典型形状，值得回头看。'
      + '⚠ 只读、零副作用。',
    parameters: {
      limit: { type: 'number', description: '条数上限（缺省 20）' },
      target: { type: 'string', description: '只看某个 Worker' },
      verdict: { type: 'string', description: '只看某个取值' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          total: { type: 'number', required: true },
          rows: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
            target: { type: 'string', required: true },
            verdict: { type: 'string', required: true },
            reason: { type: 'string', required: true },
            atMs: { type: 'number', required: true },
            by: { type: 'string', required: true },
          } } },
          badLines: { type: 'number', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { limit?: number; target?: string; verdict?: string }) {
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20
      const all = loadVerdicts(0)
      let rows = all.items
      const t = (args.target ?? '').trim()
      const v = (args.verdict ?? '').trim()
      if (t !== '') rows = rows.filter((r) => r.target === t)
      if (v !== '') rows = rows.filter((r) => r.verdict === v)
      const shown = rows.slice(-limit)
      const lines = shown.length === 0
        ? ['📭 无判断记录' + (all.missing ? '（文件尚未创建 —— 从未下过判断）' : '（筛选后为空）')]
        : ['🗂 判断记录 ' + rows.length + ' 条（显示最近 ' + shown.length + '）：',
          ...shown.map((r) => '· [' + r.verdict + '] ' + r.target + ' · ' + new Date(r.atMs).toISOString() + '\n  ' + r.reason)]
      if (all.badLines > 0) lines.push('⚠ 有 ' + all.badLines + ' 行读不出来（已跳过）')
      return {
        ok: true, total: rows.length,
        rows: shown.map((r) => ({ target: r.target, verdict: r.verdict, reason: r.reason, atMs: r.atMs, by: r.by })),
        badLines: all.badLines, rendered: lines.join('\n'),
      }
    },
  })

  const allTools: ToolDefinition[] = [probeTool, verdictTool, listTool]
  for (const t of allTools) ctx.tools.register(t)
}

/** 供别处复用的闭集（单一真源）。 */
export { VERDICTS, VERDICT_LABEL }
export type { Verdict }
