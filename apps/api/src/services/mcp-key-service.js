/**
 * @file MCP 只读秘钥（mcpk_）服务（Node 版，与 Worker 同语义）
 * - 创建/列表/吊销：团队 owner/管理员，或账号体系关闭时的 ADMIN_API_KEY。
 * - 鉴权：x-mcp-key 查 hash，未过期未吊销才有效；应用范围在后端校验。
 * - 明文只在创建时返回一次，库里只存 sha256；创建/吊销写团队审计。
 * deps 可注入（测试用假 DB），默认走 db.js + auth-service 审计。
 */
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import { all, first, run } from '../db.js'
import { writeTeamAudit, isAccountsEnabled } from './auth-service.js'
import { hasPermission } from '../../../../packages/rbac.js'
import {
  normalizeMcpKeyInput, publicMcpKey, shouldTouchLastUsed
} from '../../../../packages/mcp-keys.js'

const defaultDeps = { all, first, run, writeTeamAudit }
const sha256 = (v) => createHash('sha256').update(String(v)).digest('hex')
const httpError = (status, message) => Object.assign(new Error(message), { statusCode: status })

/**
 * 管理权限判定。auth 为 identityMiddleware 解析结果（可为 null）。
 * 返回 { teamId|null, actorUserId, actorEmail }；无权限抛带 statusCode 的错误。
 */
export function mcpKeyActor(req, auth) {
  if (auth?.via === 'api_key') return { teamId: null, actorUserId: 'system', actorEmail: null }
  if (auth?.via === 'session') {
    if (!auth.teamId) throw httpError(403, '当前账号未加入团队，无法管理 MCP 秘钥')
    if (!hasPermission(auth.role, 'manageMcpKeys')) throw httpError(403, '仅团队 owner/管理员可管理 MCP 秘钥')
    return { teamId: auth.teamId, actorUserId: auth.userId, actorEmail: auth.email }
  }
  if (!isAccountsEnabled()) {
    const adminKey = req?.get?.('x-api-key') || req?.headers?.['x-api-key'] || ''
    const expected = process.env.ADMIN_API_KEY || ''
    if (expected && adminKey && process.env.ALLOW_ADMIN_API_KEY !== 'false' &&
        timingSafeEqual(Buffer.from(sha256(adminKey)), Buffer.from(sha256(expected)))) {
      return { teamId: null, actorUserId: 'system', actorEmail: null }
    }
    throw httpError(401, '账号体系未开启时，MCP 秘钥管理只接受 ADMIN_API_KEY')
  }
  throw httpError(401, '未登录或会话已失效')
}

export async function createMcpKey(req, auth, input, deps = defaultDeps) {
  const actor = mcpKeyActor(req, auth)
  const { name, appIds, expiresInDays } = normalizeMcpKeyInput(input)
  const placeholders = appIds.map(() => '?').join(',')
  const apps = await deps.all(`select app_id, team_id from applications where app_id in (${placeholders})`, appIds)
  if (apps.length !== appIds.length) {
    const found = new Set(apps.map(a => a.app_id))
    throw httpError(400, `应用不存在：${appIds.filter(id => !found.has(id)).join(', ')}`)
  }
  let teamId = actor.teamId
  if (actor.teamId) {
    if (apps.some(a => a.team_id && a.team_id !== actor.teamId)) {
      throw httpError(403, '不能为其他团队的应用创建 MCP 秘钥')
    }
    const unclaimed = apps.filter(a => !a.team_id).map(a => a.app_id)
    if (unclaimed.length) {
      await deps.run(
        `update applications set team_id=?, updated_at=? where team_id is null and app_id in (${unclaimed.map(() => '?').join(',')})`,
        [actor.teamId, Date.now(), ...unclaimed])
    }
  } else {
    const teams = [...new Set(apps.map(a => a.team_id).filter(Boolean))]
    teamId = teams.length === 1 ? teams[0] : null
  }
  const now = Date.now()
  const id = randomBytes(16).toString('base64url')
  const plain = `mcpk_${randomBytes(32).toString('base64url')}`
  const expiresAt = now + expiresInDays * 86400000
  await deps.run(
    `insert into mcp_keys(id,key_hash,name,team_id,app_ids_json,created_by,created_at,expires_at,revoked_at,last_used_at)
     values(?,?,?,?,?,?,?,?,null,null)`,
    [id, sha256(plain), name, teamId, JSON.stringify(appIds), actor.actorUserId, now, expiresAt])
  await deps.writeTeamAudit({
    teamId, actorUserId: actor.actorUserId, actorEmail: actor.actorEmail,
    action: 'mcp_key_create', targetType: 'mcp_key', targetId: id,
    detail: { name, appIds, expiresInDays },
    ip: req?.ip || '', userAgent: req?.get?.('user-agent') || ''
  })
  return { id, name, teamId, appIds, createdAt: now, expiresAt, key: plain }
}

export async function listMcpKeys(req, auth, deps = defaultDeps) {
  const actor = mcpKeyActor(req, auth)
  const rows = actor.teamId
    ? await deps.all('select * from mcp_keys where team_id=? order by created_at desc limit 200', [actor.teamId])
    : await deps.all('select * from mcp_keys order by created_at desc limit 200')
  return { items: rows.map(publicMcpKey) }
}

export async function revokeMcpKey(req, auth, id, deps = defaultDeps) {
  const actor = mcpKeyActor(req, auth)
  const row = await deps.first('select * from mcp_keys where id=?', [String(id).slice(0, 64)])
  if (!row) throw httpError(404, 'MCP 秘钥不存在')
  if (actor.teamId && row.team_id !== actor.teamId) throw httpError(403, '不能吊销其他团队的 MCP 秘钥')
  if (!row.revoked_at) {
    await deps.run('update mcp_keys set revoked_at=? where id=?', [Date.now(), row.id])
    await deps.writeTeamAudit({
      teamId: row.team_id, actorUserId: actor.actorUserId, actorEmail: actor.actorEmail,
      action: 'mcp_key_revoke', targetType: 'mcp_key', targetId: row.id,
      detail: { name: row.name },
      ip: req?.ip || '', userAgent: req?.get?.('user-agent') || ''
    })
  }
  return { ok: true, id: row.id }
}

/**
 * 校验 mcpk_ 明文：返回 { id, teamId, appIds } 或 null（不存在/过期/吊销）。
 * 顺带按小时节流更新 last_used_at。
 */
export async function authenticateMcpKey(presented, deps = defaultDeps) {
  if (!presented) return null
  const row = await deps.first('select * from mcp_keys where key_hash=?', [sha256(presented)]).catch(() => null)
  const now = Date.now()
  if (!row || row.revoked_at || Number(row.expires_at) <= now) return null
  let appIds = []
  try { appIds = JSON.parse(row.app_ids_json || '[]') } catch { appIds = [] }
  if (shouldTouchLastUsed(row.last_used_at, now)) {
    await deps.run('update mcp_keys set last_used_at=? where id=? and (last_used_at is null or last_used_at<?)',
      [now, row.id, now - 3600 * 1000]).catch(() => {})
  }
  return { id: row.id, teamId: row.team_id || null, appIds: Array.isArray(appIds) ? appIds : [] }
}

/** MCP 入口用：mcpk_ → VerifiedApp 列表（应用名/启用状态实时查） */
export async function verifyMcpKeyApps(presented, deps = defaultDeps) {
  const key = await authenticateMcpKey(presented, deps)
  if (!key?.appIds.length) return null
  const placeholders = key.appIds.map(() => '?').join(',')
  const rows = await deps.all(
    `select app_id, name, enabled from applications where app_id in (${placeholders})`, key.appIds)
  const byId = new Map(rows.map(r => [r.app_id, r]))
  const apps = key.appIds
    .filter(id => byId.has(id))
    .map(id => ({ appId: id, name: byId.get(id).name, enabled: byId.get(id).enabled !== false && byId.get(id).enabled !== 0 }))
  return apps.length ? apps : null
}
