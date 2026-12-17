/**
 * 事件类别关键字段（PRD 02 FR-2）
 * - Node 与 Worker 双端共用，避免算法漂移
 * - 字典页"字段完整率"仅按此清单计算，避免把"没有的可选字段"误算成缺失
 *   造成全员 🟠；未配置关键字段的事件不参与 🟠 判定
 */
export const EVENT_KEY_FIELDS = Object.freeze({
  pv: ['url'], // referrer 天然可空（直达/站内跳转），不作关键字段
  click: ['elementType|tag'], // PC 端只有 tag、H5 两者都有，别名任一有值即完整；elementLabel 天然可空不作关键字段
  page_leave: ['stayTime']
})

/** 取关键字段清单（未知事件名返回空数组） */
export function keyFieldsOf(eventName) {
  return EVENT_KEY_FIELDS[eventName] || []
}

/**
 * 事件来源判定（字典页"来源"列），与 SDK packages/sdk/src/core/event.js
 * 的 eventSource() 同口径：behavior/perf/error/replay/log 均为 SDK 自动采集，
 * track 为手动埋点。此前字典页只认 behavior/perf，ResourceError 等 error
 * 事件被误标"手动埋点"。
 */
const AUTO_EVENT_TYPES = new Set(['behavior', 'perf', 'error', 'replay', 'log'])
const AUTO_EVENT_NAMES = new Set(['pv', 'page_leave', 'click'])

export function eventSourceOf(name, type) {
  if (AUTO_EVENT_NAMES.has(name)) return 'auto'
  return AUTO_EVENT_TYPES.has(type) ? 'auto' : 'manual'
}
