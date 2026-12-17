/**
 * Watchdog 进展判据的**纯层**（零 IO）。
 *
 * ★★ 存在理由（文章《Super-agent 设计探索》§6 WD4）：
 *   「**由模型判断** Worker 是否有实质进展、方向是否偏离整体目标」。
 *
 *   注意它要求的主语是**模型**。这句话的难点不在「收集证据」（那部分机械可做），
 *   而在「不许把这个判断机械化」——而机械化的诱惑极大，因为它便宜、稳定、可自动。
 *
 * ★ 所以本模块的结构性约束是：**它只能产出度量与事实，产不出 verdict**。
 *   · `Evidence` 里**没有** `verdict` 字段（不是「留空」，是这个类型里没有这个位置）
 *   · 所有 `facts` 都是**可复算的陈述**（「最后活动在 42 分钟前」），
 *     不是**评价**（「它在空转」）—— 评价只能由读 facts 的模型下
 *
 *   为什么这条约束值得写进类型而不是写进注释：
 *   一旦这里出现 `suspicion: number` 或 `likelyStalled: boolean`，
 *   下游就会开始用它（因为它方便），然后「模型判断」这条要求**静默消失**——
 *   而系统照常工作、读数照常产出，**没有任何东西会报错**。
 *   一个字段的位置就是一次授权：不给它位置，它就没法被用。
 *
 * ⚠ 本模块**也不能**回答「进展够不够」：那需要知道任务目标，
 *   而目标在派活方手里，不在证据里。所以 `question` 字段存在的意义是
 *   把问题**连同证据一起**交给有目标上下文的那一方（模型 / 派活者）。
 */

/** 进展判断的三个取值（闭集）。 */
export const VERDICTS = ['progressing', 'stalled', 'off-track'] as const
export type Verdict = (typeof VERDICTS)[number]

export function isVerdict(v: unknown): v is Verdict {
  return typeof v === 'string' && (VERDICTS as readonly string[]).includes(v)
}

/** 取值的通俗解释（给读的人看；不进 verdict 本身）。 */
export const VERDICT_LABEL: Record<Verdict, string> = {
  progressing: '有实质进展',
  stalled: '停滞或空转（在动但没推进，或者根本没动）',
  'off-track': '方向偏离整体目标',
}

/** 采集到的原始度量（IO 层填，纯层只读）。 */
export interface Snapshot {
  target: string
  kind: 'session' | 'manor'
  /** 判定时刻 */
  nowMs: number
  /** 最后一次活动的时刻（ms；0 = 读不到） */
  lastActivityMs: number
  /** 累计事件数 */
  eventCount: number
  /** 累计工具调用数 */
  toolCallCount: number
  /** 最近若干事件的类型（按时间倒序，最多 5 个） */
  recentEventTypes: string[]
  /** 派活方给的任务目标（可空 —— 空时 question 会点出「目标未知」） */
  goal?: string
}

/**
 * 交给模型的证据包 —— **没有 verdict 字段**（见文件头注）。
 */
export interface Evidence {
  target: string
  kind: 'session' | 'manor'
  /** 距最后活动多久（ms）；`-1` = 读不到最后活动时刻（**不是 0**） */
  idleMs: number
  eventCount: number
  toolCallCount: number
  /** 可复算的事实陈述（不是评价） */
  facts: string[]
  /** 交给模型的问题（含判据与「必须给理由」的要求） */
  question: string
}

function humanMs(ms: number): string {
  if (ms < 0) return '读不到'
  const s = Math.round(ms / 1000)
  if (s < 60) return String(s) + ' 秒'
  const m = Math.round(s / 60)
  if (m < 60) return String(m) + ' 分钟'
  const h = Math.floor(m / 60)
  const rem = m % 60
  return String(h) + ' 小时' + (rem > 0 ? ' ' + String(rem) + ' 分' : '')
}

/**
 * 把快照转成证据包。
 *
 * ⚠ 每个 `facts` 条目都必须能被一次读盘/一次事件计数**复算**出来。
 *   写不出复算方式的句子（「看起来快完成了」）不许进来。
 */
export function buildEvidence(s: Snapshot): Evidence {
  const idleMs = s.lastActivityMs > 0 ? Math.max(0, s.nowMs - s.lastActivityMs) : -1
  const facts: string[] = []
  facts.push('目标：' + (s.goal !== undefined && s.goal !== '' ? s.goal : '**未提供**（判断方向是否偏离需要它）'))
  facts.push('最后活动：' + (idleMs < 0 ? '读不到（该会话不在本进程内，或从未有过事件）' : humanMs(idleMs) + '前'))
  facts.push('累计事件 ' + String(s.eventCount) + ' 条，其中工具调用 ' + String(s.toolCallCount) + ' 次')
  if (s.eventCount === 0) {
    facts.push('⚠ 事件数为 0 —— 会话可能存在但从未产生过事件（「刚建好」与「卡住了」在这一读数上同形）')
  }
  if (s.recentEventTypes.length > 0) {
    facts.push('最近事件类型（新→旧）：' + s.recentEventTypes.join(' → '))
  }
  const question = '这个 Worker ' + (s.goal !== undefined && s.goal !== '' ? '相对上面那个目标' : '')
    + '有实质进展吗？方向是否偏离？'
    + '判据：progressing = ' + VERDICT_LABEL.progressing
    + '；stalled = ' + VERDICT_LABEL.stalled
    + '；off-track = ' + VERDICT_LABEL['off-track'] + '。'
    + '★ 必须给理由（`watchdog_verdict` 会拒收空理由）——理由是这条判断将来唯一的可追溯线索。'
    + (s.goal === undefined || s.goal === ''
      ? '⚠ 目标未知时，「off-track」这一档**判不了**（没有方向就没有偏离）；只能在 progressing / stalled 之间选，或补上目标再判。'
      : '')
  return { target: s.target, kind: s.kind, idleMs, eventCount: s.eventCount, toolCallCount: s.toolCallCount, facts, question }
}

/** 一条落盘的判断。 */
export interface VerdictRecord {
  target: string
  verdict: Verdict
  reason: string
  atMs: number
  /** 谁下的判断（会话 id / 'manual'） */
  by: string
  /** 下判断时看到的度量（让判断可回溯：将来能问「当时凭什么这么判」） */
  seen: { idleMs: number; eventCount: number; toolCallCount: number }
}

/** `reason` 的长度下限 —— 低于此长度视为「没写理由」。 */
export const REASON_MIN = 4
/** `reason` 的长度上限（防把整段文本塞进记录）。 */
export const REASON_MAX = 1000

/**
 * 构造一条判断记录 —— **理由为空则返回 `null`**（调用侧据此拒收）。
 *
 * ★ 为什么理由必须强制：一条没有理由的 verdict 在事后**不可辩护也不可推翻**。
 *   它看起来像一次判断，实际只是一次盖章 —— 而盖章会让后面的复查无从下手：
 *   复查者只有两种选择，信它或不信它，都不能追问「凭什么」。
 */
export function buildVerdictRecord(input: {
  target: string
  verdict: unknown
  reason: unknown
  by: string
  nowMs: number
  seen: { idleMs: number; eventCount: number; toolCallCount: number }
}): { record: VerdictRecord | null; error: string | null } {
  if (!isVerdict(input.verdict)) {
    return { record: null, error: 'verdict 必须是 ' + VERDICTS.join(' / ') + ' 之一（收到：' + String(input.verdict) + '）' }
  }
  const raw = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (raw.length < REASON_MIN) {
    return { record: null, error: '理由太短或为空（至少 ' + String(REASON_MIN) + ' 字）—— 没有理由的判断不可复查' }
  }
  const reason = raw.length > REASON_MAX ? raw.slice(0, REASON_MAX) : raw
  return {
    record: {
      target: input.target,
      verdict: input.verdict,
      reason,
      atMs: input.nowMs,
      by: input.by,
      seen: input.seen,
    },
    error: null,
  }
}

export function isVerdictRecord(v: unknown): v is VerdictRecord {
  if (v === null || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o['target'] === 'string' && o['target'] !== ''
    && isVerdict(o['verdict'])
    && typeof o['reason'] === 'string' && o['reason'].length >= REASON_MIN
    && typeof o['atMs'] === 'number'
    && typeof o['by'] === 'string'
    && o['seen'] !== null && typeof o['seen'] === 'object'
}

/**
 * 从事件数组里数工具调用 —— **宽松匹配**（事件 type 含 'tool'）。
 *
 * 判据宽松的理由：事件类型是宿主定义的、会随版本变化；把类型名写死会让
 * 统计在升级后**静默归零**（而「0 次工具调用」与「统计口径不认这些类型」在读数上同形）。
 * 宽松匹配的代价是可能多算，但多算比归零安全：它不会把「在干活」误读成「没动」。
 */
export function countToolCalls(types: readonly string[]): number {
  return types.filter((t) => t.toLowerCase().includes('tool')).length
}

/** 最近 N 条事件的类型（按时间倒序）。 */
export function recentTypes(types: readonly string[], n = 5): string[] {
  return types.slice(-n).reverse()
}
