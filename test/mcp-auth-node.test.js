import test from 'node:test'
import assert from 'node:assert/strict'
import { isPublicApiPath, isSdkIngestPath, requiresAuthPath } from '../packages/public-paths.js'

/**
 * MCP 鉴权改造（Node 端）单元测试：精确免登录名单 + identityMiddleware 严格门。
 * 不依赖 PostgreSQL：中间件在匿名/公开路径下不查库。
 */

test('阶段0：免登录名单精确匹配，collect 不再连带放行 collect-config', () => {
  assert.equal(isPublicApiPath('POST', '/api/collect'), true)
  assert.equal(isPublicApiPath('GET', '/api/collect.gif'), true)
  assert.equal(isPublicApiPath('GET', '/api/collect-config'), false)
  assert.equal(isPublicApiPath('PUT', '/api/collect-config'), false)
  assert.equal(isPublicApiPath('POST', '/api/collect-config/rollback'), false)
  assert.equal(isPublicApiPath('GET', '/api/brand'), true)
  assert.equal(isPublicApiPath('PUT', '/api/brand'), false)
  assert.equal(isPublicApiPath('POST', '/api/brand/reset'), false)
  assert.equal(isPublicApiPath('GET', '/api/dashboards/shared/abc123'), true)
  assert.equal(isPublicApiPath('GET', '/api/dashboards/shared/abc/extra'), false)
  assert.equal(isPublicApiPath('POST', '/api/auth/login'), true)
  assert.equal(isPublicApiPath('POST', '/api/auth/logout'), false)
  // SDK 上报类免登录（处理器校验采集秘钥），读聚合不在内
  assert.equal(isSdkIngestPath('POST', '/api/spans'), true)
  assert.equal(isSdkIngestPath('POST', '/api/monitoring/sdk'), true)
  assert.equal(isSdkIngestPath('GET', '/api/monitoring/sdk'), false)
  assert.equal(isSdkIngestPath('GET', '/api/diagnostics'), true)
  assert.equal(requiresAuthPath('PUT', '/api/collect-config'), true)
  assert.equal(requiresAuthPath('POST', '/api/spans'), false)
  assert.equal(requiresAuthPath('GET', '/api/events'), true)
  assert.equal(requiresAuthPath('GET', '/health'), false)
})

function mockReqRes(method, path, headers = {}) {
  const req = {
    method, path, query: {}, headers,
    get(name) { return headers[String(name).toLowerCase()] || '' }
  }
  const res = {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this }
  }
  return { req, res }
}

test('阶段0：Node 严格模式匿名 PUT collect-config 401，SDK 上报放行到处理器', async () => {
  const prev = { ...process.env }
  process.env.ACCOUNTS_ENABLED = '1'
  process.env.ACCOUNTS_ENFORCE = '1'
  process.env.ACCOUNTS_JWT_SECRET = 'test-secret'
  try {
    const { identityMiddleware } = await import('../apps/api/src/auth-middleware.js')
    const run = (method, path, headers) => new Promise((resolve) => {
      const { req, res } = mockReqRes(method, path, headers)
      identityMiddleware(req, res, () => resolve({ req, res, next: true }))
      // 401 分支不调 next，靠 res.json 收尾
      const origJson = res.json.bind(res)
      res.json = (body) => { origJson(body); resolve({ req, res, next: false }) }
    })
    assert.equal((await run('PUT', '/api/collect-config')).res.statusCode, 401)
    assert.equal((await run('GET', '/api/events')).res.statusCode, 401)
    assert.equal((await run('POST', '/api/spans')).next, true)
    assert.equal((await run('POST', '/api/monitoring/sdk')).next, true)
    assert.equal((await run('POST', '/api/collect')).next, true)
    assert.equal((await run('GET', '/api/diagnostics')).next, true)
    assert.equal((await run('GET', '/api/monitoring/sdk')).res.statusCode, 401)
  } finally {
    process.env = prev
  }
})

/** 假 DB：内存 applications/mcp_keys/audit，模拟 db.js all/first/run */
function fakeDeps() {
  const apps = [
    { app_id: 'shop-pc', name: 'PC', enabled: true, team_id: 'team-a' },
    { app_id: 'shop-h5', name: 'H5', enabled: true, team_id: 'team-a' },
    { app_id: 'other-app', name: 'Other', enabled: true, team_id: 'team-b' }
  ]
  const keys = []
  const audits = []
  return {
    apps, keys, audits,
    async all(sql, params = []) {
      if (sql.includes('from applications')) return apps.filter(a => params.includes(a.app_id))
      if (sql.includes('from mcp_keys where team_id')) return keys.filter(k => k.team_id === params[0])
      if (sql.includes('from mcp_keys')) return [...keys]
      return []
    },
    async first(sql, params = []) {
      if (sql.includes('from mcp_keys where key_hash')) return keys.find(k => k.key_hash === params[0]) || null
      if (sql.includes('from mcp_keys where id')) return keys.find(k => k.id === params[0]) || null
      return null
    },
    async run(sql, params = []) {
      if (sql.startsWith('insert into mcp_keys')) {
        keys.push({
          id: params[0], key_hash: params[1], name: params[2], team_id: params[3],
          app_ids_json: params[4], created_by: params[5], created_at: params[6],
          expires_at: params[7], revoked_at: null, last_used_at: null
        })
      } else if (sql.includes('set revoked_at')) {
        const k = keys.find(x => x.id === params[1]); if (k) k.revoked_at = params[0]
      } else if (sql.includes('set last_used_at')) {
        const k = keys.find(x => x.id === params[1]); if (k) k.last_used_at = params[0]
      }
      return {}
    },
    async writeTeamAudit(entry) { audits.push(entry) }
  }
}

test('阶段2：Node mcpk_ 创建/跨团队/吊销/鉴权（假 DB）', async () => {
  const { createMcpKey, listMcpKeys, revokeMcpKey, authenticateMcpKey, verifyMcpKeyApps } =
    await import('../apps/api/src/services/mcp-key-service.js')
  const deps = fakeDeps()
  const req = { get: () => '', headers: {} }
  const ownerA = { via: 'session', userId: 'u-a', email: 'a@x.com', teamId: 'team-a', role: 'owner', level: 'L4' }
  const memberA = { ...ownerA, userId: 'u-m', role: 'member' }
  // member 无权、跨团队 403
  await assert.rejects(() => createMcpKey(req, memberA, { name: 'x', appIds: ['shop-pc'] }, deps),
    (e) => e.statusCode === 403)
  await assert.rejects(() => createMcpKey(req, ownerA, { name: 'x', appIds: ['other-app'] }, deps),
    (e) => e.statusCode === 403)
  const created = await createMcpKey(req, ownerA, { name: 'workspace', appIds: ['shop-pc', 'shop-h5'] }, deps)
  assert.match(created.key, /^mcpk_/)
  assert.equal(created.expiresAt - created.createdAt, 90 * 86400000)
  assert.equal(deps.keys[0].key_hash.length, 64)
  assert.notEqual(deps.keys[0].key_hash, created.key)
  const listed = await listMcpKeys(req, ownerA, deps)
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].key, undefined)
  // 鉴权 + 应用列表
  const auth = await authenticateMcpKey(created.key, deps)
  assert.deepEqual(auth.appIds, ['shop-pc', 'shop-h5'])
  assert.deepEqual((await verifyMcpKeyApps(created.key, deps)).map(a => a.appId), ['shop-pc', 'shop-h5'])
  // 过期/吊销失效
  deps.keys[0].expires_at = Date.now() - 1
  assert.equal(await authenticateMcpKey(created.key, deps), null)
  deps.keys[0].expires_at = Date.now() + 86400000
  await revokeMcpKey(req, ownerA, created.id, deps)
  assert.equal(await authenticateMcpKey(created.key, deps), null)
  assert.deepEqual(deps.audits.map(a => a.action), ['mcp_key_create', 'mcp_key_revoke'])
})

test('阶段2：Node 中间件 x-mcp-key 范围/名单/双 appId 校验', async () => {
  const { createIdentityMiddleware } = await import('../apps/api/src/auth-middleware.js')
  const mw = createIdentityMiddleware({
    authenticateMcpKey: async (key) => key === 'mcpk_good'
      ? { id: 'k1', teamId: 'team-a', appIds: ['shop-pc', 'shop-h5'] }
      : null,
    findCollectApp: async () => null
  })
  const run = (method, path, query, headers) => new Promise((resolve) => {
    const { req, res } = mockReqRes(method, path, headers)
    req.query = query
    res.setHeader = () => {}
    const origJson = res.json.bind(res)
    res.json = (body) => { origJson(body); resolve({ req, res, next: false }) }
    mw(req, res, () => resolve({ req, res, next: true }))
  })
  const mk = { 'x-mcp-key': 'mcpk_good' }
  let r = await run('GET', '/api/events', { appId: 'shop-pc' }, mk)
  assert.equal(r.next, true)
  assert.equal(r.req.auth.via, 'mcp_key')
  assert.equal(r.req.auth.level, 'L2')
  assert.equal((await run('GET', '/api/events', { appId: 'other-app' }, mk)).res.statusCode, 403)
  assert.equal((await run('GET', '/api/events', {}, mk)).res.statusCode, 403)
  assert.equal((await run('GET', '/api/events', { appId: ['shop-pc', 'shop-h5'] }, mk)).res.statusCode, 403)
  assert.equal((await run('POST', '/api/events', { appId: 'shop-pc' }, mk)).res.statusCode, 403)
  assert.equal((await run('GET', '/api/settings', { appId: 'shop-pc' }, mk)).res.statusCode, 403)
  assert.equal((await run('GET', '/api/events', { appId: 'shop-pc' }, { 'x-mcp-key': 'mcpk_bad' })).res.statusCode, 401)
})
