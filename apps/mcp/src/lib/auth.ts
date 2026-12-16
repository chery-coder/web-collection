/**
 * MCP 鉴权与应用路由（阶段1 多采集秘钥 + 阶段2 mcpk_ 只读秘钥共用）。
 *
 * - Bearer 携带采集秘钥时可用逗号拼接多个（最多 10 个），逐个校验；
 * - Bearer 以 mcpk_ 开头时是只读秘钥，应用列表来自后端校验结果；
 * - 多应用时查询必须带 appId 且在授权范围内；单应用行为不变（可省略）。
 */

export interface VerifiedApp {
  appId: string
  name?: string
  enabled: boolean
}

export type McpAuthKind = 'collect' | 'mcpk'

export const MAX_COLLECT_KEYS = 10
export const MCPK_PREFIX = 'mcpk_'

/** 阶段3过渡期：采集秘钥读数据附带的弃用提示 */
export const COLLECT_KEY_DEPRECATION =
  '提示：当前使用采集秘钥连接 MCP 读取数据，该方式将在过渡期（两个版本或 60 天）后停用。' +
  '请在管理后台「采集治理 → MCP 只读秘钥」生成 mcpk_ 只读秘钥并更新 MCP 配置；采集秘钥今后只能上报。'

export function parseBearerToken(auth: string | null | undefined): string | null {
  if (!auth) return null
  const m = /^bearer\s+(.+)$/i.exec(auth.trim())
  return m ? m[1].trim() : null
}

export function isMcpKey(token: string): boolean {
  return token.startsWith(MCPK_PREFIX)
}

/** 拆分逗号拼接的采集秘钥：去空白、去重、最多 10 个；超限返回 null */
export function parseCollectKeys(bearer: string): string[] | null {
  const keys = [...new Set(bearer.split(',').map((k) => k.trim()).filter(Boolean))]
  if (!keys.length || keys.length > MAX_COLLECT_KEYS) return null
  return keys
}

/**
 * 解析本次查询的应用：
 * - 单应用：省略或传该 appId 均可（传其他值仍锁定单应用，保持旧行为）；
 * - 多应用：必须传 appId 且在授权列表内，否则抛错并提示先 list_apps。
 */
export function resolveAppId(apps: VerifiedApp[], requested?: string): string {
  if (!apps.length) throw new Error('当前秘钥未绑定任何应用')
  if (apps.length === 1) return apps[0].appId.trim()
  const appId = String(requested || '').trim()
  if (!appId) {
    throw new Error(`当前连接绑定了 ${apps.length} 个应用，查询必须带 appId（可选：${apps.map((a) => a.appId).join(', ')}）。可先调用 list_apps 查看。`)
  }
  if (!apps.some((a) => a.appId.trim() === appId)) {
    throw new Error(`appId ${appId} 不在当前秘钥授权范围内（可选：${apps.map((a) => a.appId).join(', ')}）`)
  }
  return appId
}

function hash8(value: unknown): string {
  const text = String(value ?? '')
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)).padStart(12, '0').slice(0, 8)
}

function maskPhone(v: unknown): unknown {
  return typeof v === 'string' ? v.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') : v
}

/**
 * L2 访问等级裁剪（与 packages/access-level.js 同口径，补齐 userPhone/user_id 键名）：
 * ip 删除、userId/user_id 哈希化、userPhone/user_phone 打码。递归处理嵌套结构。
 * d1 直连模式与 REST 模式的渠道过滤共用，避免直连模式暴露更多字段（P1）。
 */
export function trimL2<T>(value: T, depth = 0): T {
  if (value == null || depth > 8) return value
  if (Array.isArray(value)) return value.map((item) => trimL2(item, depth + 1)) as T
  if (typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item == null) { out[key] = item; continue }
    if (key === 'ip') continue
    if (key === 'userId' || key === 'user_id') { out[key] = `${hash8(item)}…`; continue }
    if (key === 'userPhone' || key === 'user_phone') { out[key] = maskPhone(item); continue }
    out[key] = trimL2(item, depth + 1)
  }
  return out as T
}

interface ChannelLike {
  id?: unknown
  name?: unknown
  type?: unknown
  enabled?: unknown
  config?: unknown
  appIds?: unknown
  [key: string]: unknown
}

/**
 * 告警渠道对 MCP 的可见口径（P1）：
 * 只返回绑定当前应用的渠道与全局渠道；全局渠道只给名称和类型，
 * 绑定渠道的 config 去掉收件人/请求头/群组 ID 等地址与密钥类配置。
 */
export function filterChannelsForApp<T extends ChannelLike>(items: T[], appId: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const ch of items || []) {
    const appIds = Array.isArray(ch.appIds) ? ch.appIds.map(String) : []
    const isGlobal = appIds.length === 0
    if (!isGlobal && !appIds.includes(appId)) continue
    if (isGlobal) {
      out.push({ id: ch.id, name: ch.name, type: ch.type, enabled: ch.enabled, appIds: [], global: true })
      continue
    }
    const config: Record<string, unknown> = { ...((ch.config && typeof ch.config === 'object' ? ch.config : {}) as Record<string, unknown>) }
    delete config.recipients
    delete config.headers
    delete config.chatId
    delete config.appId
    delete config.feishuDomain
    out.push({ ...ch, config })
  }
  return out
}
