import type { DataSource, ListParams, PagedResult } from './datasource.js'
import { filterChannelsForApp, resolveAppId, type McpAuthKind, type VerifiedApp } from '../lib/auth.js'

// query 参数名需与 cloudflare/worker.js 的 filters()/issueFilters()/replayFilters() 对应：
// appId -> app_id, release -> release_name, userId -> user_id, sessionId -> session_id 等。
const QUERY_MAP: Array<[keyof ListParams, string]> = [
  ['release', 'release'],
  ['type', 'type'],
  ['name', 'name'],
  ['userId', 'userId'],
  ['sessionId', 'sessionId'],
  ['traceId', 'traceId'],
  ['path', 'path'],
  ['keyword', 'keyword'],
  ['status', 'status'],
  ['startTime', 'startTime'],
  ['endTime', 'endTime'],
  ['page', 'page'],
  ['pageSize', 'pageSize'],
]

export interface RestAuthOptions {
  fetcher?: { fetch: typeof fetch }
  apiKey: string
  collectKeys: Record<string, string>
  authKind: McpAuthKind
  apps: VerifiedApp[]
}

export class RestDataSource implements DataSource {
  readonly kind = 'rest'

  constructor(
    private readonly baseUrl: string,
    private readonly auth: RestAuthOptions,
  ) {}

  private buildQuery(params: ListParams, appId: string): string {
    const q = new URLSearchParams()
    q.set('appId', appId)
    for (const [key, name] of QUERY_MAP) {
      const v = params[key]
      if (v !== undefined && v !== null && v !== '') q.set(name, String(v))
    }
    return q.toString()
  }

  private async get<T>(path: string, params: ListParams): Promise<T> {
    // 多应用必须带 appId 且在授权范围内；单应用可省略（旧行为不变）
    const appId = resolveAppId(this.auth.apps, params.appId)
    const qs = this.buildQuery(params, appId)
    const url = `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`
    // mcpk_ 只读秘钥走 x-mcp-key（后端校验应用范围）；采集秘钥走 x-app-key（过渡期）
    const headers: Record<string, string> = { accept: 'application/json' }
    if (this.auth.authKind === 'mcpk') headers['x-mcp-key'] = this.auth.apiKey
    else headers['x-app-key'] = this.auth.collectKeys[appId] || this.auth.apiKey || ''
    const res = this.auth.fetcher
      ? await this.auth.fetcher.fetch(url, { method: 'GET', headers })
      : await fetch(url, { method: 'GET', headers })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`backend ${path} returned ${res.status}: ${body.slice(0, 300)}`)
    }
    return (await res.json()) as T
  }

  listEvents(p: ListParams) { return this.get<PagedResult>('/api/events', p) }
  listLogs(p: ListParams) { return this.get<PagedResult>('/api/logs', p) }
  getSummary(p: ListParams) { return this.get<unknown>('/api/summary', p) }
  listIssues(p: ListParams) { return this.get<PagedResult>('/api/issues', p) }
  listReplays(p: ListParams) { return this.get<PagedResult>('/api/replays', p) }
  listAlerts(p: ListParams) { return this.get<PagedResult>('/api/alerts', p) }
  listTraces(p: ListParams) { return this.get<unknown>('/api/traces', p) }
  getAnalyticsSessions(p: ListParams) { return this.get<unknown>('/api/analytics/sessions', p) }
  getAnalyticsPaths(p: ListParams) { return this.get<unknown>('/api/analytics/paths', p) }
  getAnalyticsClickPaths(p: ListParams) { return this.get<unknown>('/api/analytics/click-paths', p) }
  getAnalyticsHeatmap(p: ListParams) { return this.get<unknown>('/api/analytics/heatmap', p) }
  getAnalyticsLive(p: ListParams) { return this.get<unknown>('/api/analytics/live', p) }
  async listAlertChannels(p: ListParams): Promise<unknown> {
    const appId = resolveAppId(this.auth.apps, p.appId)
    const data = await this.get<{ items?: Array<Record<string, unknown>>; total?: number; page?: number; pageSize?: number }>('/api/alert-channels', p)
    // 后端已按应用过滤；这里再过滤一次作纵深防御（旧后端不按应用过滤时也不泄漏其他应用渠道）
    if (data && Array.isArray(data.items)) {
      const items = filterChannelsForApp(data.items, appId)
      return { ...data, items, total: items.length }
    }
    return data
  }
}
