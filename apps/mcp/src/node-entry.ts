import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { buildServer } from './server.js'
import { scopedConfig, type McpConfig } from './lib/config.js'
import { isMcpKey, parseBearerToken, parseCollectKeys, type VerifiedApp } from './lib/auth.js'

export { parseBearerToken }

export function createMcpNodeHandler(options: {
  getBackendUrl: () => string
  verifyCollectKey: (collectKeys: string[]) => Promise<VerifiedApp[] | null>
  verifyMcpKey?: (mcpKey: string) => Promise<VerifiedApp[] | null>
}) {
  return async function mcpExpressMiddleware(req: any, res: any, next: any) {
    // 1) CORS 预检处理
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-origin', '*')
      res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
      res.setHeader('access-control-allow-headers', 'content-type, authorization, mcp-protocol-version, mcp-session-id')
      res.setHeader('access-control-max-age', '86400')
      return res.status(204).end()
    }

    // 2) 解析 Bearer 秘钥（采集秘钥逗号拼接多个，或 mcpk_ 只读秘钥）
    const bearer = parseBearerToken(req.headers.authorization)
    if (!bearer) {
      return res.status(401).json({ error: 'Unauthorized: missing bearer token (collect key or mcpk_ read-only key)' })
    }
    // mcpk_ 只读秘钥：宿主校验后返回绑定应用列表，REST 回环改发 x-mcp-key
    if (isMcpKey(bearer)) {
      if (!options.verifyMcpKey) {
        return res.status(401).json({ error: 'Unauthorized: mcpk_ keys not supported by this host' })
      }
      let mcpApps: VerifiedApp[] | null = null
      try {
        mcpApps = await options.verifyMcpKey(bearer)
      } catch (err: any) {
        return res.status(500).json({ error: `Verification error: ${err?.message || err}` })
      }
      if (!mcpApps?.length) {
        return res.status(401).json({ error: 'Unauthorized: invalid, expired or revoked mcpk_ key' })
      }
      const enabledApps = mcpApps.filter((a) => a.enabled)
      if (!enabledApps.length) {
        return res.status(403).json({ error: 'Forbidden: mcpk_ key has no enabled applications' })
      }
      const cfg = scopedConfig(
        {
          backendBaseUrl: options.getBackendUrl(),
          apiKey: '', collectKeys: {}, apps: [], authKind: 'mcpk', defaultAppId: '', dataSourceKind: 'rest',
        },
        { kind: 'mcpk', apps: enabledApps, apiKey: bearer },
      )
      return serveMcp(req, res, cfg)
    }
    const keys = parseCollectKeys(bearer)
    if (!keys) {
      return res.status(401).json({ error: 'Unauthorized: too many collect keys (max 10)' })
    }

    // 3) 校验采集秘钥并解析应用列表（逐个校验，任一无效整体拒绝）
    let apps: VerifiedApp[] | null = null
    try {
      apps = await options.verifyCollectKey(keys)
    } catch (err: any) {
      return res.status(500).json({ error: `Verification error: ${err?.message || err}` })
    }
    if (!apps?.length) {
      return res.status(401).json({ error: 'Unauthorized: invalid collect key' })
    }
    const disabled = apps.find((a) => !a.enabled)
    if (disabled) {
      return res.status(403).json({ error: `Forbidden: application ${disabled.appId} is disabled` })
    }
    const collectKeys: Record<string, string> = {}
    apps.forEach((app, i) => { if (keys[i]) collectKeys[app.appId] = keys[i] })

    // 4) 构造 MCP 配置（指向同源 REST 后端 API）
    const cfg: McpConfig = scopedConfig(
      {
        backendBaseUrl: options.getBackendUrl(),
        apiKey: '',
        collectKeys: {},
        apps: [],
        authKind: 'collect',
        defaultAppId: '',
        dataSourceKind: 'rest',
      },
      { kind: 'collect', apps, collectKeys },
    )
    return serveMcp(req, res, cfg)
  }
}

async function serveMcp(req: any, res: any, cfg: McpConfig) {
    // Express req 转化为 Web Standard Request
    const protocol = req.protocol || 'http'
    const host = req.get('host') || '127.0.0.1:8787'
    const fullUrl = new URL(req.originalUrl || req.url, `${protocol}://${host}`)

    const reqHeaders = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (v) {
        if (Array.isArray(v)) v.forEach((item) => reqHeaders.append(k, item))
        else reqHeaders.set(k, String(v))
      }
    }

    let requestBody: any = undefined
    if (!['GET', 'HEAD'].includes(req.method)) {
      requestBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {})
    }

    const webRequest = new Request(fullUrl.toString(), {
      method: req.method,
      headers: reqHeaders,
      body: requestBody,
    })

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })

    const server = buildServer(cfg)
    await server.connect(transport)

    try {
      const response = await transport.handleRequest(webRequest)
      res.status(response.status)
      response.headers.forEach((value, key) => {
        res.setHeader(key, value)
      })
      res.setHeader('access-control-allow-origin', '*')

      if (response.body) {
        const reader = response.body.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          res.write(value)
        }
        res.end()
      } else {
        res.end()
      }
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({ error: err?.message || 'MCP Error' })
      }
    } finally {
      await server.close().catch(() => {})
    }
}
