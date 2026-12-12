/**
 * 余额读取：浏览器 → 宿主同源路由 `/dsh-usage-chart/balance`（宿主办代理，
 * 避免浏览器直连官方 API 的 CORS 与密钥暴露问题）。数据来自官方 API 或 DSH 登录账号钱包。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

export interface BalanceInfo {
  currency: string
  totalBalance: string
  grantedBalance: string
  toppedUpBalance: string
}

export interface BalanceData {
  ok: boolean
  apiKeyConfigured: boolean
  source?: 'api' | 'account'
  reason?: 'no-api-key' | 'request-failed' | 'bad-response'
  message?: string
  isAvailable?: boolean
  balances?: BalanceInfo[]
}

/** 网络 JSON 不是可信类型：先验证渲染依赖的字段，避免错误页或畸形钱包进入 UI。 */
function isBalanceData(value: unknown): value is BalanceData {
  if (value === null || typeof value !== 'object') return false
  const body = value as Record<string, unknown>
  if (typeof body.ok !== 'boolean' || typeof body.apiKeyConfigured !== 'boolean') return false
  if (body.source !== undefined && body.source !== 'api' && body.source !== 'account') return false
  if (body.message !== undefined && typeof body.message !== 'string') return false
  if (body.isAvailable !== undefined && typeof body.isAvailable !== 'boolean') return false
  if (body.balances !== undefined) {
    if (!Array.isArray(body.balances) || !body.balances.every((wallet: unknown) => {
      if (wallet === null || typeof wallet !== 'object') return false
      const entry = wallet as Record<string, unknown>
      return ['currency', 'totalBalance', 'grantedBalance', 'toppedUpBalance']
        .every((key) => typeof entry[key] === 'string')
    })) return false
  }
  return !body.ok || (Array.isArray(body.balances) && body.balances.length > 0)
}

export type BalanceStatus = 'idle' | 'loading' | 'ok' | 'error'

const CACHE_MS = 60_000

export function useBalance(autoload = true): { status: BalanceStatus; data: BalanceData | null; load: () => Promise<void> } {
  const [status, setStatus] = useState<BalanceStatus>('idle')
  const [data, setData] = useState<BalanceData | null>(null)
  const lastOk = useRef<number | null>(null)
  const requestVersion = useRef(0)
  const mounted = useRef(true)

  const load = useCallback(async () => {
    if (!mounted.current || (lastOk.current !== null && Date.now() - lastOk.current < CACHE_MS)) return
    // 只接收最新请求；旧成功/失败都不能覆盖新余额或延长成功缓存。
    const version = ++requestVersion.current
    setStatus('loading')
    try {
      const res = await fetch('/dsh-usage-chart/balance', { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error(`Balance request failed: HTTP ${res.status}`)
      const body: unknown = await res.json()
      if (!mounted.current || version !== requestVersion.current) return
      if (!isBalanceData(body)) {
        setData({ ok: false, apiKeyConfigured: false, reason: 'bad-response' })
        setStatus('error')
        return
      }
      setData(body)
      setStatus(body.ok ? 'ok' : 'error')
      if (body.ok) lastOk.current = Date.now()
    } catch (error) {
      if (!mounted.current || version !== requestVersion.current) return
      setData({
        ok: false,
        apiKeyConfigured: false,
        reason: 'request-failed',
        message: error instanceof Error ? error.message : String(error),
      })
      setStatus('error')
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    if (autoload) void load()
    return () => {
      mounted.current = false
      // StrictMode 的 effect 重建也必须使上一生命周期的响应失效。
      requestVersion.current++
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return { status, data, load }
}

/** 币种符号。 */
export function currencySymbol(currency: string | undefined): string {
  return currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : `${currency ?? ''} `
}

/**
 * 按官方账号面板规则展示：正余额截断两位，小额正余额显示 `<0.01`；
 * 负余额四舍五入两位，且非零欠款至少显示 `-0.01`。币种符号由调用方拼接。
 */
export function formatBalanceAmount(amount: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(amount.trim())
  if (match === null || (match[2] === '' && !match[3])) return amount
  const integer = match[2] ?? ''
  const fraction = match[3] ?? ''
  const exponent = Number(match[4] ?? 0)
  // 保留非法/溢出输入的原文；不按指数展开极长字符串。
  if (!Number.isSafeInteger(exponent) || !Number.isFinite(Number(amount))) return amount
  const digits = integer + fraction
  if (!/[1-9]/.test(digits)) return '0.00'

  // 只移动“分”的切分位置，不将金额转为浮点数，避免长小数跨越分界。
  // 极小科学计数法无需补齐所有前导零，也不会下溢成零余额。
  const centsEnd = integer.length + exponent + 2
  let cents = centsEnd <= 0 ? 0n : BigInt(digits.slice(0, centsEnd).padEnd(centsEnd, '0'))
  const negative = match[1] === '-'
  if (negative) {
    const nextDigit = centsEnd < 0 ? '0' : (digits[centsEnd] ?? '0')
    if (nextDigit >= '5') cents += 1n
    if (cents === 0n) cents = 1n
  } else if (cents === 0n) {
    return '<0.01'
  }

  // BigInt 保留大额整数精度；沿用本地化千位分组和固定两位小数。
  const text = `${(cents / 100n).toLocaleString()}.${(cents % 100n).toString().padStart(2, '0')}`
  return negative ? `-${text}` : text
}

/** 多币种钱包中优先展示有余额的币种；全为零时保留第一个。 */
export function primaryBalance<T extends { totalBalance: string }>(balances: readonly T[] | undefined): T | undefined {
  return balances?.find((balance) => {
    const value = Number(balance.totalBalance)
    return Number.isFinite(value) && value > 0
  }) ?? balances?.[0]
}
