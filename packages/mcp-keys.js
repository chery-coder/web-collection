/**
 * @file MCP 只读秘钥（mcpk_）共享纯逻辑（Worker 与 Node 双端同源）
 *
 * 设计见改造方案「MCP 只读秘钥详细设计」：
 * - 秘钥绑定一组应用，只读、可过期、可吊销；明文只在创建时返回一次，库里存 sha256。
 * - 后端按顺序校验：秘钥有效（401）→ GET + 允许名单（403）→ appId 必填/唯一/在范围内（403）
 *   → 按 L2 访问等级裁剪字段。
 * - 告警渠道只返回绑定应用 + 全局渠道，全局只给名称和类型。
 */

export const MCPK_PREFIX = 'mcpk_'

/** mcpk_ 可读路径允许名单（精确匹配，共 13 个） */
export const MCP_READ_PATHS = [
  '/api/events',
  '/api/logs',
  '/api/summary',
  '/api/issues',
  '/api/replays',
  '/api/replays/segments',
  '/api/traces',
  '/api/alerts',
  '/api/alert-channels',
  '/api/analytics/sessions',
  '/api/analytics/paths',
  '/api/analytics/click-paths',
  '/api/analytics/heatmap',
  '/api/analytics/live'
]

export function isMcpKey(value) {
  return String(value || '').startsWith(MCPK_PREFIX)
}

/**
 * 校验 mcpk_ 读请求的方法/路径/appId（秘钥本身有效性由调用方查库判断）。
 * @param {{method:string, path:string, appIdValues:string[], appIds:string[]}} input
 *   appIdValues 为 query 中 appId 与 app_id 的全部出现值（防双参数绕过）。
 * @returns {{ok:true, appId:string} | {ok:false, status:number, error:string}}
 */
export function validateMcpReadRequest({ method, path, appIdValues, appIds }) {
  if (String(method || '').toUpperCase() !== 'GET' || !(MCP_READ_PATHS.includes(path) || /^\/api\/ingest-batches\/[^/]+$/.test(path))) {
    return { ok: false, status: 403, error: 'MCP 只读秘钥仅允许 GET 读取允许名单内的接口' }
  }
  const values = (appIdValues || []).map(v => String(v ?? '').trim())
  if (values.length !== 1 || !values[0]) {
    return { ok: false, status: 403, error: 'MCP 只读秘钥查询必须带且只带一个 appId' }
  }
  if (!(appIds || []).map(v => String(v ?? '').trim()).includes(values[0])) {
    return { ok: false, status: 403, error: 'appId 不在该 MCP 秘钥绑定范围内' }
  }
  return { ok: true, appId: values[0] }
}

/**
 * 规范化创建秘钥入参。非法时抛带 statusCode 的 Error。
 * @returns {{name:string, appIds:string[], expiresInDays:number}}
 */
export function normalizeMcpKeyInput(input = {}) {
  const fail = (message) => { throw Object.assign(new Error(message), { statusCode: 400 }) }
  const name = String(input.name || '').trim().slice(0, 128)
  if (!name) fail('秘钥名称不能为空')
  const rawIds = Array.isArray(input.appIds) ? input.appIds : []
  const appIds = [...new Set(rawIds.map(v => String(v || '').trim().slice(0, 64)).filter(Boolean))]
  if (!appIds.length) fail('至少勾选一个应用')
  if (appIds.length > 50) fail('绑定应用数量不能超过 50 个')
  let expiresInDays = input.expiresInDays === undefined || input.expiresInDays === null
    ? 90
    : Number(input.expiresInDays)
  if (!Number.isFinite(expiresInDays) || expiresInDays < 1) fail('expiresInDays 必须为正整数')
  expiresInDays = Math.min(365, Math.floor(expiresInDays))
  return { name, appIds, expiresInDays }
}

/** last_used_at 每小时最多更新一次（省 D1 写入配额） */
export function shouldTouchLastUsed(lastUsedAt, now = Date.now()) {
  return !lastUsedAt || now - Number(lastUsedAt) >= 3600 * 1000
}

/** mcp_keys 行 → 管理接口视图（永不返回 key_hash/明文） */
export function publicMcpKey(row) {
  let appIds = []
  try { appIds = JSON.parse(row.app_ids_json || '[]') } catch { appIds = [] }
  return {
    id: row.id,
    name: row.name,
    teamId: row.team_id || null,
    appIds: Array.isArray(appIds) ? appIds : [],
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at)
  }
}

/**
 * 告警渠道对 MCP 秘钥的可见口径：
 * 只返回绑定当前应用的渠道与全局渠道；全局只给名称和类型；
 * 绑定渠道 config 去掉收件人/请求头/群组 ID 等地址与密钥类配置。
 * 输入为 publicChannel 形状（packages/alerting.js）。
 */
export function filterChannelsForMcp(items, appId) {
  const out = []
  for (const ch of items || []) {
    const appIds = Array.isArray(ch.appIds) ? ch.appIds.map(String) : []
    const isGlobal = appIds.length === 0
    if (!isGlobal && !appIds.includes(appId)) continue
    if (isGlobal) {
      out.push({ id: ch.id, name: ch.name, type: ch.type, enabled: ch.enabled, appIds: [], global: true })
      continue
    }
    const config = { ...(ch.config && typeof ch.config === 'object' ? ch.config : {}) }
    delete config.recipients
    delete config.headers
    delete config.chatId
    delete config.appId
    delete config.feishuDomain
    out.push({ ...ch, config })
  }
  return out
}
