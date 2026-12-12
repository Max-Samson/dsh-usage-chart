import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createPricingResolver, FALLBACK_PRICING } from '../lib/index.js'

// 与 history 测试相同的接缝：加载真实 hook，只模拟 React 的状态/依赖/提交顺序。
async function load(path, globals = {}, mocks = new Map()) {
  const result = await build({ entryPoints: [path], bundle: true, write: false, format: 'cjs', platform: 'node', external: ['react', 'react/jsx-runtime', 'react-dom'], plugins: [{ name: 'lifecycle-hooks', setup(b) {
    b.onResolve({ filter: /.*/ }, (a) => mocks.has(a.path) && !a.namespace.startsWith('mock') ? { path: a.path, namespace: 'mock' } : undefined)
    b.onLoad({ filter: /.*/, namespace: 'mock' }, (a) => ({ contents: mocks.get(a.path), loader: 'ts' }))
  } }] })
  const ctx = { module: { exports: {} }, require: createRequire(import.meta.url), ...globals }
  ctx.exports = ctx.module.exports; ctx.globalThis = ctx
  runInNewContext(result.outputFiles[0].text, ctx)
  return { api: ctx.module.exports, ctx }
}
const hookMocks = new Map([['react', ['useState', 'useRef', 'useCallback', 'useMemo', 'useEffect', 'useLayoutEffect'].map((name) => `export const ${name}=(...args)=>globalThis.__hooks.${name}(...args);`).join('\n')]])
function driver(ctx, hook) {
  const cells = []; let cursor = 0; let pending = []; let dirty = false
  const equal = (a, b) => a?.length === b.length && b.every((v, i) => Object.is(v, a[i]))
  const memo = (fn, deps) => { const i = cursor++; if (!equal(cells[i]?.deps, deps)) cells[i] = { deps, value: fn() }; return cells[i].value }
  const effect = (fn, deps) => { const i = cursor++; if (!equal(cells[i]?.deps, deps)) pending.push(() => { cells[i]?.cleanup?.(); cells[i] = { deps, setup: fn, cleanup: fn() } }) }
  const hooks = {
    useState(initial) {
      const i = cursor++; cells[i] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [cells[i].value, (next) => {
        // 检查 updater 可重放且不改写旧状态，模拟 StrictMode 的纯净性边界。
        const before = JSON.stringify(cells[i].value, (_k, v) => v instanceof Map ? [...v] : v)
        const value = typeof next === 'function' ? next(cells[i].value) : next
        if (typeof next === 'function') {
          assert.equal(JSON.stringify(cells[i].value, (_k, v) => v instanceof Map ? [...v] : v), before)
          assert.deepEqual(next(cells[i].value), value)
        }
        dirty ||= !Object.is(value, cells[i].value); cells[i].value = value
      }]
    },
    useRef(initial) { const i = cursor++; cells[i] ??= { current: initial }; return cells[i] },
    useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps), useEffect: effect, useLayoutEffect: effect,
  }
  return {
    render(...args) {
      let result; let count = 0
      do {
        assert.ok(count++ < 20, 'state settles without a render loop')
        dirty = false; cursor = 0; ctx.__hooks = hooks; result = hook(...args)
        const effects = pending; pending = []; effects.forEach((f) => f())
      } while (dirty)
      return result
    },
    replayEffects() { cells.filter((c) => c.setup).forEach((c) => { c.cleanup?.(); c.cleanup = c.setup() }) },
    unmount() { cells.forEach((c) => c.cleanup?.()) },
  }
}
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const response = (body) => ({ ok: true, status: 200, json: async () => body })
const success = (amount) => ({ ok: true, apiKeyConfigured: true, balances: [{ currency: 'CNY', totalBalance: amount, grantedBalance: '0', toppedUpBalance: amount }] })
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
async function balanceDriver(autoload = true) {
  const calls = []; let now = 100_000
  const { api, ctx } = await load('src/client/balance.ts', { Date: { now: () => now }, fetch: () => { const d = deferred(); calls.push(d); return d.promise } }, hookMocks)
  const h = driver(ctx, () => api.useBalance(autoload))
  return { h, calls, advance: (ms) => { now += ms } }
}

for (const oldResult of ['success', 'failure']) test(`balance ignores older ${oldResult} after newer success and does not extend cache`, async () => {
  const { h, calls, advance } = await balanceDriver()
  const pending = h.render().load()
  assert.equal(calls.length, 2)
  calls[1].resolve(response(success('5'))); await pending
  advance(59_000)
  if (oldResult === 'success') calls[0].resolve(response(success('10')))
  else calls[0].reject(Error('old failure'))
  await tick()
  assert.equal(h.render().status, 'ok')
  assert.equal(h.render().data.balances[0].totalBalance, '5')
  await h.render().load(); assert.equal(calls.length, 2)
  advance(1_001)
  const refresh = h.render().load(); assert.equal(calls.length, 3)
  calls[2].resolve(response(success('4'))); await refresh; h.unmount()
})

test('newer balance failure wins over old success and can immediately retry', async () => {
  const { h, calls } = await balanceDriver()
  const newer = h.render().load()
  calls[1].reject(Error('offline')); await newer
  calls[0].resolve(response(success('10'))); await tick()
  assert.equal(h.render().status, 'error')
  const retry = h.render().load(); assert.equal(calls.length, 3)
  calls[2].resolve(response(success('3'))); await retry
  assert.equal(h.render().data.balances[0].totalBalance, '3'); h.unmount()
})

test('balance handles structured failures, autoload=false and unmount', async () => {
  const { h, calls } = await balanceDriver(false)
  assert.equal(h.render().status, 'idle'); assert.equal(calls.length, 0)
  const first = h.render().load()
  calls[0].resolve(response({ ok: false, apiKeyConfigured: false, reason: 'no-api-key' })); await first
  assert.equal(h.render().status, 'error')
  const retry = h.render().load(); h.unmount()
  calls[1].resolve(response(success('9'))); await retry
  assert.equal(h.render().data.reason, 'no-api-key')
})

test('StrictMode effect replay invalidates the first balance request', async () => {
  const { h, calls } = await balanceDriver()
  h.render(); h.replayEffects(); assert.equal(calls.length, 2)
  calls[1].resolve(response(success('2'))); await tick()
  calls[0].resolve(response(success('8'))); await tick()
  assert.equal(h.render().data.balances[0].totalBalance, '2'); h.unmount()
})

const buckets = (input = 0, output = 0, read = 0, write = 0) => ({ uncachedInputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write })
const nodes = (turn) => [{ kind: 'assistant', turn, time: 1000, provenance: { model: 'deepseek-flash' } }]
async function observedDriver() {
  const { api, ctx } = await load('src/client/rounds/observed.ts', {}, hookMocks)
  return { ctx, api, h: driver(ctx, api.useObservedRounds) }
}

test('observed final sample publishes all buckets without another external update', async () => {
  const { h } = await observedDriver(); const n = nodes(1)
  h.render(buckets(100), n, null, 'cny')
  const final = buckets(110, 2, 3, 4)
  const result = h.render(final, n, null, 'cny')
  assert.deepEqual({ ...result[0].buckets }, buckets(10, 2, 3, 4))
  assert.strictEqual(h.render(final, n, null, 'cny'), result)
  h.replayEffects()
  assert.deepEqual({ ...h.render(final, n, null, 'cny')[0].buckets }, buckets(10, 2, 3, 4))
})

test('observed rounds, returned snapshots and separate instances never share mutable buckets', async () => {
  const { h, ctx, api } = await observedDriver()
  const one = nodes(1), two = nodes(2), three = nodes(3)
  h.render(buckets(), one, null, 'usd')
  const first = h.render(buckets(10, 2, 3, 4), one, null, 'usd')
  h.render(buckets(20, 4, 6, 8), two, null, 'usd')
  const second = h.render(buckets(21, 5, 7, 9), two, null, 'usd')
  assert.deepEqual({ ...second[0].buckets }, buckets(10, 2, 3, 4))
  assert.deepEqual({ ...second[1].buckets }, buckets(11, 3, 4, 5))
  h.render(buckets(22, 6, 8, 10), three, null, 'usd')
  assert.deepEqual({ ...first[0].buckets }, buckets(10, 2, 3, 4))
  assert.deepEqual({ ...second[1].buckets }, buckets(11, 3, 4, 5))
  const separate = driver(ctx, api.useObservedRounds)
  assert.deepEqual({ ...separate.render(buckets(999), one, null, 'usd')[0].buckets }, buckets())
})

test('undefined/baseline/repeated/decreasing totals do not create negative or duplicated observations', async () => {
  const { h } = await observedDriver(); const n = nodes(1)
  h.render(undefined, n, null, 'cny')
  assert.deepEqual({ ...h.render(buckets(100), n, null, 'cny')[0].buckets }, buckets())
  h.render(buckets(105), n, null, 'cny')
  assert.deepEqual({ ...h.render(buckets(105), nodes(2), null, 'cny')[0].buckets }, buckets(5))
  h.render(buckets(1), nodes(2), null, 'cny')
  const result = h.render(buckets(3), nodes(2), null, 'cny')
  assert.deepEqual({ ...result[1].buckets }, buckets(2))
})

test('observed costs use the final sample and revalue without adding usage', async () => {
  const { h } = await observedDriver(); const n = nodes(1)
  const resolver = createPricingResolver()
  const table = { entries: Object.fromEntries(resolver.list().map((entry) => [entry.model, entry])), fallback: FALLBACK_PRICING }
  h.render(buckets(), n, table, 'cny', 7.1)
  const final = buckets(1_000_000, 100, 50, 20)
  const result = h.render(final, n, table, 'cny', 7.1)
  assert.equal(result[0].model, 'deepseek-flash')
  assert.ok(result[0].cost.cny.total > 0)
  const repriced = h.render(final, n, table, 'usd', 7.3)
  assert.deepEqual({ ...repriced[0].buckets }, final)
  assert.equal(repriced[0].cost.cny.total, result[0].cost.cny.total, 'native dual quotes stay unchanged')
  assert.equal(repriced[0].cost.usd.total, result[0].cost.usd.total)
})

test('empty session retains balance error retry button and panel toggle, but hides idle', async () => {
  const mocks = new Map([
    ['react', 'export { useEffect, useMemo, useRef, useState, useEffect as useLayoutEffect } from "react"'],
    ['./balance.ts', 'export const currencySymbol=()=>"¥"; export const formatBalanceAmount=(v)=>v; export const primaryBalance=()=>undefined; export const useBalance=()=>({status:globalThis.__status,data:{ok:false},load:async()=>{}})'],
    ['./currency.ts', 'export const useDisplayCurrency=()=>({currency:"cny",cnyPerUsd:7.3})'],
    ['./i18n.ts', 'export const useUiLocale=()=>"en"; export const getUiCopy=()=>({balance:"Balance",usage:"Usage",expandUsage:"Expand",officialBalanceTitle:"Balance"})'],
    ['./pricing-api.ts', 'export const usePricing=()=>({table:null}); export const resolveCost=()=>undefined'],
    ['./rounds/history.ts', 'export const useHistoryRounds=()=>({status:"error",rounds:[],load:async()=>{}})'],
    ['./rounds/observed.ts', 'export const useObservedRounds=()=>[]'],
    ['./UsagePanel.tsx', 'export const UsagePanel=()=>null'],
  ])
  const { api, ctx } = await load('src/client/UsageIndicator.tsx', {}, mocks)
  const props = { sessionId: 'empty', useSession: (s) => s({ nodes: [] }), useProjection: () => undefined }
  for (const status of ['error', 'loading', 'ok', 'idle']) {
    ctx.__status = status
    const html = renderToStaticMarkup(createElement(api.UsageIndicator, props))
    if (status === 'idle') assert.equal(html, '')
    else {
      assert.match(html, /class="duc-balance"/)
      assert.match(html, /aria-expanded="false"/)
      assert.match(html, /Expand/)
    }
  }
})

// 发布回归：异常 HTTP 或畸形 JSON 不能缓存为成功，更不能流入渲染导致崩溃。
for (const [label, body, httpOk] of [
  ['HTTP failure with success body', success('5'), false],
  ['null body', null, true],
  ['non-boolean success', { ...success('5'), ok: 'true' }, true],
  ['non-array wallets', { ...success('5'), balances: {} }, true],
  ['null wallet', { ...success('5'), balances: [null] }, true],
  ['numeric amount', { ...success('5'), balances: [{ currency: 'CNY', totalBalance: 5 }] }, true],
  ['empty success', { ...success('5'), balances: [] }, true],
]) test(`balance rejects ${label} and allows immediate retry`, async () => {
  const { h, calls } = await balanceDriver(false)
  const first = h.render().load()
  calls[0].resolve({ ok: httpOk, status: httpOk ? 200 : 503, json: async () => body }); await first
  assert.equal(h.render().status, 'error')
  assert.equal(h.render().data.ok, false)
  assert.equal(h.render().data.balances, undefined)
  const retry = h.render().load(); assert.equal(calls.length, 2)
  calls[1].resolve(response(success('3'))); await retry
  assert.equal(h.render().status, 'ok'); h.unmount()
})
