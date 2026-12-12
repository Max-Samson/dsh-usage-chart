/**
 * LiveObservation（= 原 useTurnUsage）：本页观测增量 → 每轮封存。
 *
 * 只回答「本页面加载以来」的增量（投影 delta 单调归因），服务实时指示器
 * 与面板回退；如实标注，不做权威历史。权威历史一律走 HistoryFeed
 * （host /usage 折叠）——两条路径保持独立（决策 2）。
 *
 * v1.0.1：观测路径也给出每轮成本——用 /pricing 快照 + 逐轮模型/开始时刻
 * （快照 provenance / providerMetadata / requestConfig 与节点 time 推导）按高峰/空闲时段估算
 * 双币种成本，使成本视角在没有宿主历史时也能逐轮显示费用。
 */
import { useLayoutEffect, useMemo, useState } from 'react'
import type { CostCurrency, TokenUsageBuckets } from '../../pricing/calc.ts'
import { costSplitAt, DEFAULT_CNY_PER_USD, ZERO_BUCKETS } from '../../pricing/calc.ts'
import { nodeModelName, type ConversationNode } from '../snapshot.ts'
import { resolvePricing, type PricingTable } from '../pricing-api.ts'
import type { ChartCost, ChartRound } from './types.ts'

const anyTokens = (b: TokenUsageBuckets): boolean => b.uncachedInputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens > 0

interface ObservedState {
  prev: TokenUsageBuckets | undefined
  sealed: Map<number, TokenUsageBuckets>
  openTurn: number
  open: TokenUsageBuckets
}

/** 逐轮推导 { 模型, 开始时刻 }：模型取该轮 assistant 节点的模型身份（provenance / providerMetadata / requestConfig）；时刻取该轮最早节点时间。 */
function turnMeta(nodes: readonly ConversationNode[]): Map<number, { model: string | null; startedAt: number | null }> {
  const map = new Map<number, { model: string | null; startedAt: number | null }>()
  for (const node of nodes) {
    const turn = node.turn
    if (turn === undefined) continue
    let meta = map.get(turn)
    if (meta === undefined) {
      meta = { model: null, startedAt: null }
      map.set(turn, meta)
    }
    if (typeof node.time === 'number' && Number.isFinite(node.time) && (meta.startedAt === null || node.time < meta.startedAt)) {
      meta.startedAt = node.time
    }
    if (meta.model === null && node.kind === 'assistant') {
      const model = nodeModelName(node)
      if (model !== undefined) meta.model = model
    }
  }
  return map
}

/**
 * 每轮用量累积：投影每次更新时把增量记到「当前轮」，轮次推进时封存上一轮。
 * 增量单调且按 (turn, step) 有序（token-meter 的不变量），归因准确；
 * 仅覆盖本页面加载以来的观测，语义在面板中如实标注。
 *
 * `pricing` 为 /pricing 快照表（缺省 null 时观测轮次无成本）；`currency` 指定
 * 成本币种——观测轮次按快照 + 逐轮模型/时刻估算双币种成本，供成本视角使用。
 */
export function useObservedRounds(
  totals: TokenUsageBuckets | undefined,
  nodes: readonly ConversationNode[],
  pricing: PricingTable | null,
  currency: CostCurrency,
  cnyPerUsd: number = DEFAULT_CNY_PER_USD,
): readonly ChartRound[] {
  const [observed, setObserved] = useState<ObservedState>(() => ({
    prev: undefined,
    sealed: new Map(),
    openTurn: -1,
    open: { ...ZERO_BUCKETS },
  }))

  const currentTurn = useMemo(() => {
    let m = 0
    for (const n of nodes) if (n.turn > m) m = n.turn
    return m
  }, [nodes])

  useLayoutEffect(() => {
    if (totals === undefined) return
    // 用不可变状态发布提交后的快照，layout 更新在绘制前重新派生最终样本。
    // updater 必须纯净：StrictMode 重放不能重复累加或污染已封存轮次。
    setObserved((previous) => {
      if (previous.openTurn === currentTurn && previous.prev !== undefined
        && previous.prev.uncachedInputTokens === totals.uncachedInputTokens
        && previous.prev.outputTokens === totals.outputTokens
        && previous.prev.cacheReadTokens === totals.cacheReadTokens
        && previous.prev.cacheWriteTokens === totals.cacheWriteTokens) return previous
      if (previous.prev === undefined) {
        return { ...previous, prev: { ...totals }, openTurn: currentTurn }
      }
      const delta: TokenUsageBuckets = {
        uncachedInputTokens: Math.max(0, totals.uncachedInputTokens - previous.prev.uncachedInputTokens),
        outputTokens: Math.max(0, totals.outputTokens - previous.prev.outputTokens),
        cacheReadTokens: Math.max(0, totals.cacheReadTokens - previous.prev.cacheReadTokens),
        cacheWriteTokens: Math.max(0, totals.cacheWriteTokens - previous.prev.cacheWriteTokens),
      }
      const changedTurn = currentTurn !== previous.openTurn
      let sealed = previous.sealed
      if (changedTurn && anyTokens(previous.open)) {
        sealed = new Map(sealed)
        sealed.set(previous.openTurn, { ...previous.open })
      }
      // 每轮独立桶；ZERO_BUCKETS 仅作为模板，绝不原地累加。
      const open = changedTurn ? ZERO_BUCKETS : previous.open
      return {
        prev: { ...totals },
        sealed,
        openTurn: currentTurn,
        open: {
          uncachedInputTokens: open.uncachedInputTokens + delta.uncachedInputTokens,
          outputTokens: open.outputTokens + delta.outputTokens,
          cacheReadTokens: open.cacheReadTokens + delta.cacheReadTokens,
          cacheWriteTokens: open.cacheWriteTokens + delta.cacheWriteTokens,
        },
      }
    })
  }, [totals, currentTurn])

  return useMemo(() => {
    const metaByTurn = turnMeta(nodes)
    const rounds: ChartRound[] = []
    const pushRound = (turn: number, buckets: TokenUsageBuckets): void => {
      rounds.push(toObservedRound(turn, buckets, metaByTurn.get(turn), pricing, currency, cnyPerUsd))
    }
    for (const [turn, buckets] of observed.sealed) {
      pushRound(turn, buckets)
    }
    rounds.sort((a, b) => a.turn - b.turn)
    pushRound(observed.openTurn, observed.open)
    return rounds
  }, [observed, pricing, currency, nodes, cnyPerUsd])
}

/** 观测增量转 ChartRound：模型/开始时刻/成本从快照 + 节点推导（快照不可用时如实标注 cost 为 null）。 */
function toObservedRound(
  turn: number,
  buckets: TokenUsageBuckets,
  meta: { model: string | null; startedAt: number | null } | undefined,
  pricing: PricingTable | null,
  currency: CostCurrency,
  cnyPerUsd: number,
): ChartRound {
  const model = meta?.model ?? null
  const startedAt = meta?.startedAt ?? null
  let cost: ChartCost | null = null
  if (pricing !== null) {
    const resolved = resolvePricing(pricing, model, cnyPerUsd)
    const time = startedAt
    cost = {
      cny: costSplitAt(buckets, resolved.pricing, time, 'cny'),
      usd: costSplitAt(buckets, resolved.pricing, time, 'usd'),
      estimated: !resolved.known,
      unknownModel: !resolved.known,
      unpriced: resolved.unpriced,
      source: resolved.source,
      verifiedAt: resolved.verifiedAt,
    }
  }
  return {
    turn,
    buckets: { ...buckets },
    model,
    startedAt,
    endedAt: null,
    durationMs: null,
    ttftMs: null,
    outputTps: null,
    endReason: null,
    cost,
  }
}
