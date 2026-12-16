import type { D1Database, Fetcher } from '@cloudflare/workers-types'
import type { DataSource, ListParams, PagedResult } from './datasource.js'
import { RestDataSource } from './rest.js'
import { D1DataSource } from './d1.js'
import type { McpAuthKind, VerifiedApp } from '../lib/auth.js'

export type { DataSource, ListParams, PagedResult }

// 扩展点：未来新增 'postgres' 直连实现时，在这里加 case 即可。
export type DataSourceKind = 'rest' | 'd1' // | 'postgres' (future)

export interface DataSourceOptions {
  kind: DataSourceKind
  baseUrl?: string
  apiKey?: string
  collectKeys?: Record<string, string>
  authKind?: McpAuthKind
  db?: D1Database
  backendFetcher?: Fetcher
  apps?: VerifiedApp[]
  defaultAppId?: string
}

export function createDataSource(opts: DataSourceOptions): DataSource {
  const apps = opts.apps?.length
    ? opts.apps
    : opts.defaultAppId
      ? [{ appId: opts.defaultAppId, enabled: true }]
      : []
  switch (opts.kind) {
    case 'd1':
      if (!opts.db) throw new Error('D1DataSource requires a D1 binding (env.DB)')
      return new D1DataSource(opts.db, apps)
    case 'rest':
    default:
      if (!opts.baseUrl) throw new Error('RestDataSource requires BACKEND_BASE_URL')
      return new RestDataSource(opts.baseUrl, {
        apiKey: opts.apiKey || '',
        collectKeys: opts.collectKeys || {},
        authKind: opts.authKind || 'collect',
        apps,
        fetcher: opts.backendFetcher,
      })
  }
}
