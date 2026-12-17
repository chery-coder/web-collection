/**
 * @file 免登录路径判定（Worker 与 Node 双端同源，杜绝两端漂移）
 *
 * 阶段0止血：此前免登录名单按前缀匹配，`/api/collect` 把
 * `/api/collect-config`（含 PUT/rollback 写接口）一起放行。
 * 现在改为「方法 + 精确路径」匹配；仅带路径参数的公开端点用锚定正则。
 *
 * 两类豁免：
 * 1. PUBLIC：真正公开（登录/注册/刷新、采集入口、能力探测、品牌读取、分享看板、邀请接受）。
 *    处理器内部仍有各自校验（采集秘钥、分享 token、邀请 token、品牌写鉴权）。
 * 2. SDK_INGEST：免登录但处理器必须校验采集秘钥/CI token（spans、SDK 自监控上报、
 *    SDK 体积上报、diagnostics 轮询）。严格模式下 SDK 不再被 401，匿名也不能滥用：
 *    校验口径与 /api/collect 一致——应用设了 collect_key_hash 才强制比对。
 */

/** 精确公开路径：[method|null(任意), path] */
const PUBLIC_EXACT = [
  ['POST', '/api/collect'],
  ['POST', '/api/replay-assets'],
  [null, '/api/collect.gif'],
  ['POST', '/api/auth/login'],
  ['POST', '/api/auth/register'],
  ['POST', '/api/auth/refresh'],
  ['GET', '/api/capabilities'],
  ['GET', '/api/brand']
]

/** 带路径参数的公开端点（锚定正则，不做前缀放行） */
const PUBLIC_PATTERNS = [
  ['GET', /^\/api\/dashboards\/shared\/[^/]+$/],
  ['POST', /^\/api\/invitations\/[^/]+\/accept$/]
]

/** SDK 上报类：免登录、处理器校验采集秘钥（或 CI token） */
const SDK_INGEST_EXACT = [
  ['POST', '/api/spans'],
  ['POST', '/api/monitoring/sdk'],
  ['POST', '/api/sdk-size'],
  ['GET', '/api/diagnostics']
]

function matches(list, method, path) {
  const m = String(method || 'GET').toUpperCase()
  return list.some(([wantMethod, wantPath]) =>
    (wantMethod === null || wantMethod === m) &&
    (wantPath instanceof RegExp ? wantPath.test(path) : wantPath === path))
}

/** 是否公开端点（免登录） */
export function isPublicApiPath(method, path) {
  return matches(PUBLIC_EXACT, method, path) || matches(PUBLIC_PATTERNS, method, path)
}

/** 是否 SDK 上报端点（免登录但需采集秘钥/CI token 校验） */
export function isSdkIngestPath(method, path) {
  return matches(SDK_INGEST_EXACT, method, path)
}

/**
 * 严格模式下该请求是否需要登录会话。
 * 非 /api/ 路径（静态资源、/health、/sdk-config、/mcp）不走此门。
 */
export function requiresAuthPath(method, path) {
  if (!String(path || '').toLowerCase().startsWith('/api/')) return false
  return !isPublicApiPath(method, path) && !isSdkIngestPath(method, path)
}
