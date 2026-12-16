import type { D1Database, Fetcher } from '@cloudflare/workers-types'
import type { McpAuthKind, VerifiedApp } from './auth.js'

export type { McpAuthKind, VerifiedApp }

export interface McpEnv {
  BACKEND_BASE_URL?: string
  // 仅当鉴权解析失败时的兜底默认应用（正常流程由秘钥解析出应用列表覆盖）
  MCP_APP_ID?: string
  // 数据源类型："rest"（默认，包装现有 /api/*）或 "d1"（直连本 worker 的 DB 绑定）
  MCP_DATASOURCE_KIND?: string
  DB?: D1Database
  // 服务绑定直连后端 Worker：同 zone 域名 fetch 不会触发 route（走 SaaS 源站 403），必须走绑定
  BACKEND?: Fetcher
}

export interface McpConfig {
  backendBaseUrl: string
  // 请求级注入：mcpk_ 只读秘钥（authKind='mcpk' 时透传为后端 x-mcp-key 头）。
  apiKey: string
  // 请求级注入：采集秘钥按应用映射（authKind='collect' 时按查询应用透传 x-app-key）。
  collectKeys: Record<string, string>
  // 请求级注入：秘钥校验通过的应用列表。数据源只允许访问列表内应用。
  apps: VerifiedApp[]
  authKind: McpAuthKind
  // 兼容旧字段：单应用时的默认 appId（多应用为空，查询必须显式带 appId）
  defaultAppId: string
  dataSourceKind: 'rest' | 'd1'
  db?: D1Database
  backendFetcher?: Fetcher
}

export function getConfig(env: McpEnv): McpConfig {
  const backendBaseUrl = (env.BACKEND_BASE_URL || 'https://web-collection.jingguohua.cc.cd').replace(/\/+$/, '')
  const fallbackApp = env.MCP_APP_ID || ''
  return {
    backendBaseUrl,
    // apiKey/apps 由入口在鉴权后按请求注入，这里给空兜底值
    apiKey: '',
    collectKeys: {},
    apps: fallbackApp ? [{ appId: fallbackApp, enabled: true }] : [],
    authKind: 'collect',
    defaultAppId: fallbackApp,
    dataSourceKind: env.MCP_DATASOURCE_KIND === 'd1' ? 'd1' : 'rest',
    db: env.DB,
    backendFetcher: env.BACKEND,
  }
}

/** 由鉴权结果组装请求级配置 */
export function scopedConfig(
  base: McpConfig,
  auth: { kind: McpAuthKind; apps: VerifiedApp[]; apiKey?: string; collectKeys?: Record<string, string> },
): McpConfig {
  return {
    ...base,
    authKind: auth.kind,
    apps: auth.apps,
    apiKey: auth.apiKey || '',
    collectKeys: auth.collectKeys || {},
    defaultAppId: auth.apps.length === 1 ? auth.apps[0].appId : '',
  }
}
