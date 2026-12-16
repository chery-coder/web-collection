/**
 * @file D2 身份中间件（PRD 09 附录 A 授权判定落地）
 * 在 masking / access-level 中间件之前解析 req.auth = { userId, email, teamId, role, level, via, sessionId }。
 * - via='session'：Bearer JWT（≤2h，含 sid）→ 校验服务端会话未撤销（登出即刻生效，D8）
 * - via='api_key'：x-api-key 匹配 ADMIN_API_KEY → 虚拟主体 system（owner/L4），操作均写审计
 * - accounts=false（默认）：no-op，req.auth=null，存量行为零变化
 * teamId 来自请求头 x-team-id（UI 下拉切换团队无需重发令牌），缺省取用户首个团队。
 */
import { first } from './db.js'
import { verifyJwt, sha256Hex } from '../../../packages/auth-crypto.js'
import { timingSafeEqual } from 'node:crypto'
import { isAccountsEnabled, isAccountsEnforced } from './services/auth-service.js'
import { getActiveSession } from './services/session-service.js'
import { normalizeLevel } from '../../../packages/access-level.js'
import { requiresAuthPath } from '../../../packages/public-paths.js'
import { MCP_READ_PATHS, validateMcpReadRequest } from '../../../packages/mcp-keys.js'
import { authenticateMcpKey } from './services/mcp-key-service.js'


/**
 * 身份解析中间件工厂（deps 可注入便于测试）：
 * 1. x-mcp-key：MCP 只读秘钥，后端校验有效性/方法/名单/appId 范围，等级固定 L2；
 * 2. 登录会话 / ADMIN_API_KEY（resolveAuth）；
 * 3. x-app-key 过渡期采集秘钥读（单应用、只读名单、L2，响应带弃用头）；
 * 4. 严格模式匿名受控接口 401。
 */
export function createIdentityMiddleware(deps = {}) {
  const authMcpKey = deps.authenticateMcpKey || authenticateMcpKey
  const findCollectApp = deps.findCollectApp || (async (keyHash) =>
    first('select app_id, name, enabled, team_id from applications where collect_key_hash = ?', [keyHash]).catch(() => null))
  return function identityMiddleware(req, res, next) {
    ;(async () => {
      const mcpKey = req.get('x-mcp-key') || ''
      if (mcpKey) {
        const key = await authMcpKey(mcpKey)
        if (!key) return res.status(401).json({ error: 'MCP 秘钥无效、已过期或已吊销' })
        const verdict = validateMcpReadRequest({
          method: req.method, path: req.path, appIdValues: appIdValuesOf(req), appIds: key.appIds
        })
        if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error })
        req.auth = {
          userId: `mcpk:${key.id}`, email: null, teamId: key.teamId, role: null,
          level: 'L2', via: 'mcp_key', sessionId: null, appIds: key.appIds
        }
        return next()
      }
      const auth = await resolveAuth(req)
      req.auth = auth
      if (!auth) {
        const collectKey = req.get('x-app-key') || ''
        if (collectKey && !req.get('authorization') &&
            req.method === 'GET' && MCP_READ_PATHS.includes(req.path)) {
          const app = await findCollectApp(sha256Hex(collectKey))
          if (app) {
            if (app.enabled === false || app.enabled === 0) return res.status(403).json({ error: '应用已停用' })
            const verdict = validateMcpReadRequest({
              method: req.method, path: req.path, appIdValues: appIdValuesOf(req), appIds: [app.app_id]
            })
            if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error })
            req.auth = {
              userId: `collect:${app.app_id}`, email: null, teamId: app.team_id || null,
              role: null, level: 'L2', via: 'collect_key', sessionId: null, appIds: [app.app_id]
            }
            res.setHeader?.('x-mcp-deprecation', 'collect-key-read; migrate to mcpk_ read-only key')
            return next()
          }
        }
      }
      // 严格模式：accounts 开启后，受控管理接口未登录 → 401
      if (!req.auth && isAccountsEnabled() && isAccountsEnforced() && requiresAuthPath(req.method, req.path)) {
        return res.status(401).json({ error: '未登录或会话已失效' })
      }
      next()
    })().catch(err => {
      if (err && err.code === 'ACCOUNTS_JWT_SECRET_MISSING') return res.status(503).json({ error: err.message })
      next(err)
    })
  }
}

/** query 中 appId/app_id 的全部出现值（双参数也算两次，防绕过） */
function appIdValuesOf(req) {
  const values = []
  for (const name of ['appId', 'app_id']) {
    const v = req.query?.[name]
    if (Array.isArray(v)) values.push(...v)
    else if (v !== undefined) values.push(v)
  }
  return values
}

/** 身份解析中间件：恒挂载（accounts=false 时除秘钥读外为透传） */
export const identityMiddleware = createIdentityMiddleware()


/** 解析请求身份；无凭据/未开启返回 null（不抛错，配置缺失除外） */
export async function resolveAuth(req) {
  if (!isAccountsEnabled()) return null
  const bearer = readBearer(req)
  if (bearer) {
    const payload = verifyJwt(bearer, jwtSecretValue())
    if (payload?.sub && payload.sid) {
      const session = await getActiveSession(payload.sid)
      if (session && session.user_id === payload.sub) {
        const user = await first('select id, email, status from users where id = ? and status = ?', [payload.sub, 'active'])
        if (user) return buildContext(req, { userId: user.id, email: user.email, sessionId: session.id, via: 'session' })
      }
    }
    return null
  }
  // 兼容期：ADMIN_API_KEY → 虚拟主体 system（owner/L4），M-b 默认关闭（PRD D2）
  const adminKey = req.get('x-api-key') || ''
  const expected = process.env.ADMIN_API_KEY || ''
  if (expected && adminKey && safeEqual(sha256Hex(adminKey), sha256Hex(expected)) && process.env.ALLOW_ADMIN_API_KEY !== 'false') {
    return { userId: 'system', email: null, teamId: null, role: 'owner', level: 'L4', via: 'api_key', sessionId: null }
  }
  return null
}

/** 组装上下文：按 (userId, teamId) 实时查角色/等级（团队切换无需重发令牌） */
async function buildContext(req, base) {
  const requestedTeamId = String(req.get('x-team-id') || '').slice(0, 32) || null
  let teamId = requestedTeamId
  let membership = null
  if (teamId) {
    membership = await first(`select m.role, m.access_level from team_members m
      where m.team_id = ? and m.user_id = ? and m.status = 'active'`, [teamId, base.userId])
  }
  if (!membership) {
    membership = await first(`select m.team_id, m.role, m.access_level from team_members m
      where m.user_id = ? and m.status = 'active' order by m.created_at limit 1`, [base.userId])
    teamId = membership?.team_id || null
  }
  const role = membership?.role || null
  const level = membership ? normalizeLevel(membership.access_level) : null
  return { ...base, teamId, role, level, via: base.via }
}

function readBearer(req) {
  const header = req.get('authorization') || ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : null
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

function jwtSecretValue() {
  const secret = String(process.env.ACCOUNTS_JWT_SECRET || '').trim()
  if (secret) return secret
  const err = new Error('ACCOUNTS_JWT_SECRET 未配置，账号体系无法校验访问令牌')
  err.code = 'ACCOUNTS_JWT_SECRET_MISSING'
  throw err
}

// re-export 供 index.js 组装 capabilities 使用
export { isAccountsEnabled, isAccountsEnforced, requiresAuthPath }
