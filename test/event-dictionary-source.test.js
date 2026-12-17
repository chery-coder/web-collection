/**
 * 事件字典"来源"判定——与 SDK eventSource() 同口径。
 * 回归：此前只认 behavior/perf，ResourceError（type=error）被误标"手动埋点"。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { eventSourceOf, keyFieldsOf } from '../packages/event-keyfields.js'

test('SDK 自动采集类型均为 auto', () => {
  assert.equal(eventSourceOf('ResourceError', 'error'), 'auto')
  assert.equal(eventSourceOf('UnhandledRejection', 'error'), 'auto')
  assert.equal(eventSourceOf('click', 'behavior'), 'auto')
  assert.equal(eventSourceOf('scroll', 'behavior'), 'auto')
  assert.equal(eventSourceOf('lcp', 'perf'), 'auto')
  assert.equal(eventSourceOf('replay_segment', 'replay'), 'auto')
  assert.equal(eventSourceOf('console_error', 'log'), 'auto')
})

test('手动埋点仍为 manual', () => {
  assert.equal(eventSourceOf('order_submit', 'track'), 'manual')
  assert.equal(eventSourceOf('custom_event', undefined), 'manual')
})

test('pv/page_leave/click 按名称兜底为 auto', () => {
  assert.equal(eventSourceOf('pv', undefined), 'auto')
  assert.equal(eventSourceOf('page_leave', undefined), 'auto')
  assert.equal(eventSourceOf('click', undefined), 'auto')
})

test('关键字段口径不变', () => {
  assert.deepEqual(keyFieldsOf('click'), ['elementLabel', 'elementType'])
  assert.deepEqual(keyFieldsOf('pv'), ['url'])
  assert.deepEqual(keyFieldsOf('ResourceError'), [])
})
