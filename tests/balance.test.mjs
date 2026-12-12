import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'

// 直接加载真实客户端模块，不复制格式化实现，也不需要账户或网络请求。
const result = await build({ entryPoints: ['src/client/balance.ts'], bundle: true, write: false, format: 'cjs', platform: 'node', external: ['react'] })
const context = { module: { exports: {} }, require: createRequire(import.meta.url) }
context.exports = context.module.exports
runInNewContext(result.outputFiles[0].text, context)
const { formatBalanceAmount, primaryBalance } = context.module.exports
const grouped = (integer, fraction) => `${BigInt(integer).toLocaleString()}.${fraction}`

// 对照官方 formatBalance.client.spec.ts；仅币种符号仍由调用方负责。
// https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/client/ui-settings-account/src/client/formatBalance.ts
for (const [amount, expected] of [
  ['0.000000', '0.00'], ['12.34000000', '12.34'], ['1234.56999', grouped('1234', '56')],
  ['0.00000001', '<0.01'], ['0.01', '0.01'], ['-0.000001', '-0.01'],
  ['-12.345', '-12.35'], ['-0.0000', '0.00'], ['0E-16', '0.00'],
  ['5.0000000000000000', '5.00'], ['5e0', '5.00'], ['1E-8', '<0.01'],
  ['55.6787307800000000', '55.67'], ['1.9999999999999999', '1.99'],
  ['0.0099999999999999999', '<0.01'], ['0.010000000000000001', '0.01'],
  ['-0.0099999999999999999', '-0.01'], ['-0.01', '-0.01'],
  ['-0.0149999999999999999', '-0.01'], ['-0.015', '-0.02'],
  ['-1.005', '-1.01'], ['-9.995', '-10.00'],
  ['-999.995', `-${grouped('1000', '00')}`],
  ['1e-400', '<0.01'], ['-1e-400', '-0.01'],
  ['9007199254740993.129', grouped('9007199254740993', '12')],
  ['1.23456999e3', grouped('1234', '56')], ['-12345e-3', '-12.35'],
  [' +001.2390 ', '1.23'], ['.009', '<0.01'], ['1.', '1.00'], ['-0', '0.00'],
]) {
  test(`balance formats ${amount} as ${expected}`, () => {
    assert.equal(formatBalanceAmount(amount), expected)
  })
}

test('invalid balances remain unchanged instead of becoming a plausible amount', () => {
  for (const amount of ['', ' ', 'NaN', 'Infinity', '-Infinity', 'abc', '1.2.3', '0x10', '.', '1e', '1e999999999999999999']) {
    assert.equal(formatBalanceAmount(amount), amount)
  }
})

test('formatting does not change funded-wallet selection or fallback order', () => {
  const zero = { currency: 'USD', totalBalance: '0' }
  const funded = { currency: 'CNY', totalBalance: '0.000001' }
  assert.equal(primaryBalance([zero, funded]), funded)
  assert.equal(primaryBalance([zero, { totalBalance: '-0.01' }]), zero)
  assert.equal(primaryBalance([]), undefined)
  assert.equal(primaryBalance(undefined), undefined)
})
