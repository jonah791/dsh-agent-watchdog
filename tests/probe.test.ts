/**
 * Watchdog 进展判据的纯层测试。
 *
 * 判据重点（按重要性排）：
 *   1. **`Evidence` 里没有 verdict** —— 这是整个设计的结构约束，必须钉住
 *   2. **`idleMs = -1` 表示读不到，不是 0** —— 「刚活动过」与「读不到」不同义
 *   3. **理由为空/太短 ⇒ 拒收** —— 无理由的判断不可复查
 *   4. **目标未知时点明 off-track 判不了** —— 没有方向就没有偏离
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildEvidence, buildVerdictRecord, countToolCalls, isVerdict, isVerdictRecord,
  recentTypes, REASON_MIN, VERDICTS, VERDICT_LABEL, type Snapshot,
} from '../src/probe.ts'

const NOW = 1_700_000_000_000

function snap(o: Partial<Snapshot> = {}): Snapshot {
  return {
    target: o.target ?? 'session-a',
    kind: o.kind ?? 'session',
    nowMs: o.nowMs ?? NOW,
    lastActivityMs: o.lastActivityMs ?? NOW - 60_000,
    eventCount: o.eventCount ?? 10,
    toolCallCount: o.toolCallCount ?? 4,
    recentEventTypes: o.recentEventTypes ?? ['tool/call', 'assistant/message'],
    ...(o.goal !== undefined ? { goal: o.goal } : {}),
  }
}

test('★ 结构约束：Evidence 里没有 verdict 字段（判断只能由模型下）', () => {
  const ev = buildEvidence(snap()) as unknown as Record<string, unknown>
  for (const forbidden of ['verdict', 'likelyStalled', 'suspicion', 'progress', 'healthy', 'recommendation']) {
    assert.equal(forbidden in ev, false, '证据包里不许出现「' + forbidden + '」—— 字段的位置就是一次授权')
  }
})

test('★ idleMs = -1 表示读不到（不是 0）', () => {
  const ev = buildEvidence(snap({ lastActivityMs: 0 }))
  assert.equal(ev.idleMs, -1)
  assert.match(ev.facts.join('\n'), /读不到/)
})

test('idleMs 正常时按毫秒给出，facts 里有人话时长', () => {
  const ev = buildEvidence(snap({ lastActivityMs: NOW - 42 * 60_000 }))
  assert.equal(ev.idleMs, 42 * 60_000)
  assert.match(ev.facts.join('\n'), /42 分钟前/)
})

test('事件数为 0 时给出「刚建好与卡住了同形」的提醒', () => {
  const ev = buildEvidence(snap({ eventCount: 0, toolCallCount: 0, lastActivityMs: 0 }))
  assert.match(ev.facts.join('\n'), /同形/)
})

test('★ 目标未知时，question 明确点出 off-track 判不了', () => {
  const ev = buildEvidence(snap())
  assert.match(ev.question, /off-track/)
  assert.match(ev.question, /判不了/)
  assert.match(ev.facts.join('\n'), /未提供/)
})

test('目标给了时，question 带上目标且不再说判不了', () => {
  const ev = buildEvidence(snap({ goal: '把 X 修好' }))
  assert.match(ev.facts.join('\n'), /把 X 修好/)
  assert.equal(/判不了/.test(ev.question), false)
})

test('facts 是可复算的陈述，不含评价词', () => {
  const ev = buildEvidence(snap())
  const joined = ev.facts.join('\n')
  for (const word of ['空转', '偷懒', '很好', '应该', '建议']) {
    assert.equal(joined.includes(word), false, 'facts 里不许出现评价性表述：「' + word + '」')
  }
})

test('★ 尸体样本：理由为空 ⇒ 拒收', () => {
  const { record, error } = buildVerdictRecord({
    target: 'w1', verdict: 'stalled', reason: '   ', by: 'model', nowMs: NOW,
    seen: { idleMs: 1, eventCount: 1, toolCallCount: 0 },
  })
  assert.equal(record, null)
  assert.match(error ?? '', /理由太短或为空/)
})

test('★ 尸体样本：理由太短 ⇒ 拒收', () => {
  const { record, error } = buildVerdictRecord({
    target: 'w1', verdict: 'stalled', reason: '停', by: 'model', nowMs: NOW,
    seen: { idleMs: 1, eventCount: 1, toolCallCount: 0 },
  })
  assert.equal(record, null)
  assert.match(error ?? '', new RegExp(String(REASON_MIN)))
})

test('verdict 非法 ⇒ 拒收并列出合法值', () => {
  const { record, error } = buildVerdictRecord({
    target: 'w1', verdict: 'ok', reason: '看起来很顺利的样子', by: 'model', nowMs: NOW,
    seen: { idleMs: 1, eventCount: 1, toolCallCount: 0 },
  })
  assert.equal(record, null)
  assert.match(error ?? '', /progressing/)
})

test('合法输入 ⇒ 落盘记录带 seen 快照（让判断可回溯）', () => {
  const seen = { idleMs: 5000, eventCount: 12, toolCallCount: 7 }
  const { record, error } = buildVerdictRecord({
    target: 'w1', verdict: 'progressing', reason: '产物文件在长，工具调用持续且有新文件', by: 'model', nowMs: NOW, seen,
  })
  assert.equal(error, null)
  assert.notEqual(record, null)
  assert.deepEqual(record?.seen, seen)
  assert.equal(record?.verdict, 'progressing')
})

test('isVerdict 闭集校验', () => {
  assert.equal(isVerdict('progressing'), true)
  assert.equal(isVerdict('stalled'), true)
  assert.equal(isVerdict('off-track'), true)
  assert.equal(isVerdict('done'), false)
  assert.equal(isVerdict(''), false)
  assert.equal(VERDICTS.length, 3)
})

test('三个取值都有通俗解释（给读的人）', () => {
  for (const v of VERDICTS) assert.ok(VERDICT_LABEL[v].length > 0)
})

test('isVerdictRecord：缺 seen / 理由过短 ⇒ 不合法', () => {
  const good = {
    target: 'w1', verdict: 'stalled', reason: '连续三轮没有新产物', atMs: NOW, by: 'model',
    seen: { idleMs: 1, eventCount: 1, toolCallCount: 0 },
  }
  assert.equal(isVerdictRecord(good), true)
  assert.equal(isVerdictRecord({ ...good, seen: undefined }), false)
  assert.equal(isVerdictRecord({ ...good, reason: 'x' }), false)
})

test('countToolCalls：宽松匹配（类型含 tool 就算）', () => {
  assert.equal(countToolCalls(['tool/call', 'assistant/message', 'tool/result']), 2)
  assert.equal(countToolCalls([]), 0)
  assert.equal(countToolCalls(['TOOL/X']), 1, '大小写不敏感')
})

test('recentTypes：取最近 N 条并倒序', () => {
  assert.deepEqual(recentTypes(['a', 'b', 'c', 'd', 'e', 'f'], 3), ['f', 'e', 'd'])
})
