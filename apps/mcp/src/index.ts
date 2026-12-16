import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { buildServer } from './server.js'
import { getConfig, scopedConfig, type McpEnv } from './lib/config.js'
import { isMcpKey, parseBearerToken, parseCollectKeys, type VerifiedApp } from './lib/auth.js'
import type { D1Database } from '@cloudflare/workers-types'

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, mcp-protocol-version, mcp-session-id',
  'access-control-max-age': '86400',
}

export default {
  async fetch(request: Request, env: McpEnv, _ctx: unknown): Promise<Response> {
    const cfg = getConfig(env)

    // 1) CORS 预检必须先于一切返回：浏览器类 MCP 客户端的 OPTIONS 预检不带 Authorization，
    //    若先鉴权会被 401 挡死，导致后续真实请求无法发出。
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }

    // 2) 先校验路径，仅 /mcp 为 MCP 端点；未知路径直接 404，
    //    避免把鉴权 gate 暴露在非端点路径上（也避免无 token 请求误报 401）。
    const url = new URL(request.url)
    if (url.pathname !== '/mcp') {
      return jsonError(404, 'Not Found. MCP endpoint is at /mcp')
    }

    // 3) 调用时秘钥鉴权：Bearer 携带采集秘钥（逗号拼接多个、最多 10 个，逐个校验）
    //    或 mcpk_ 只读秘钥（阶段2）。校验通过的应用列表锁定本次请求的数据范围；
    //    多应用时工具查询必须带 appId（见 lib/auth.ts resolveAppId）。
    const bearer = parseBearerToken(request.headers.get('authorization'))
    if (!bearer) {
      return jsonError(401, 'Unauthorized: missing bearer token (collect key or mcpk_ read-only key)')
    }
    if (!cfg.db) {
      return jsonError(503, 'Service Unavailable: MCP requires D1 binding to resolve app')
    }
    // mcpk_ 只读秘钥：查 mcp_keys 校验有效性，应用列表来自 app_ids_json；
    // 后端 REST 仍会用 x-mcp-key 二次校验范围（d1 直连模式靠此处 + 数据源路由）。
    if (isMcpKey(bearer)) {
      const keyHash = await sha256Hex(bearer)
      const row = await cfg.db
        .prepare('SELECT id, team_id, app_ids_json, expires_at, revoked_at, last_used_at FROM mcp_keys WHERE key_hash = ? LIMIT 1')
        .bind(keyHash)
        .first<{ id: string; team_id: string | null; app_ids_json: string; expires_at: number; revoked_at: number | null; last_used_at: number | null }>()
        .catch(() => null)
      const now = Date.now()
      if (!row || row.revoked_at || Number(row.expires_at) <= now) {
        return jsonError(401, 'Unauthorized: invalid, expired or revoked mcpk_ key')
      }
      let appIds: string[] = []
      try { appIds = JSON.parse(row.app_ids_json || '[]') } catch { appIds = [] }
      const apps: VerifiedApp[] = []
      for (const appId of appIds) {
        const app = await cfg.db
          .prepare('SELECT app_id, name, enabled FROM applications WHERE app_id = ? LIMIT 1')
          .bind(appId)
          .first<{ app_id: string; name: string; enabled: number }>()
        if (app) apps.push({ appId: app.app_id, name: app.name, enabled: !!app.enabled })
      }
      if (!apps.length) return jsonError(403, 'Forbidden: mcpk_ key has no accessible applications')
      const disabled = apps.find((a) => !a.enabled)
      if (disabled && apps.length === 1) return jsonError(403, `Forbidden: application ${disabled.appId} is disabled`)
      if (!row.last_used_at || now - Number(row.last_used_at) >= 3600 * 1000) {
        await cfg.db.prepare('UPDATE mcp_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)')
          .bind(now, row.id, now - 3600 * 1000).run().catch(() => {})
      }
      const scopedCfg = scopedConfig(cfg, { kind: 'mcpk', apps: apps.filter((a) => a.enabled), apiKey: bearer })
      return handleMcp(request, scopedCfg)
    }
    const keys = parseCollectKeys(bearer)
    if (!keys) {
      return jsonError(401, 'Unauthorized: too many collect keys (max 10)')
    }
    const apps: VerifiedApp[] = []
    const collectKeys: Record<string, string> = {}
    for (const key of keys) {
      const keyHash = await sha256Hex(key)
      const app = await cfg.db
        .prepare('SELECT app_id, name, enabled FROM applications WHERE collect_key_hash = ? LIMIT 1')
        .bind(keyHash)
        .first<{ app_id: string; name: string; enabled: number }>()
      if (!app) return jsonError(401, 'Unauthorized: invalid collect key')
      if (!app.enabled) return jsonError(403, `Forbidden: application ${app.app_id} is disabled`)
      if (!apps.some((a) => a.appId === app.app_id)) {
        apps.push({ appId: app.app_id, name: app.name, enabled: true })
        collectKeys[app.app_id] = key
      }
    }
    const scopedCfg = scopedConfig(cfg, { kind: 'collect', apps, collectKeys })
    return handleMcp(request, scopedCfg)
  },
}

async function handleMcp(request: Request, scopedCfg: ReturnType<typeof scopedConfig>): Promise<Response> {
    // 4) 无状态模式：每次请求新建 transport + server（契合 Workers 冷启动，无 session 状态）
    //    注意：无状态模式必须 enableJsonResponse: true，否则 transport 默认走 SSE 流，
    //    POST initialize 响应不会以 JSON 返回、连接一直挂起，客户端 streamableHttp 握手 60s 超时
    //    （表现为 "transport handshake hung"）。此处的语义是「简单请求/响应」，无需服务端推送流。
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    const server = buildServer(scopedCfg)
    await server.connect(transport)

    let response: Response
    try {
      response = await transport.handleRequest(request)
    } finally {
      // 请求结束即关闭 server，避免 Workers 实例资源泄漏
      await server.close().catch(() => {})
    }

    const headers = new Headers(response.headers)
    for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v)
    return new Response(response.body, { status: response.status, headers })
}

// sha256 十六进制摘要（与 cloudflare/worker.js 中采集秘钥的存储方式一致：
// applications.collect_key_hash = sha256(collectKey)）。
async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'content-type': 'application/json', ...CORS_HEADERS },
  })
}
