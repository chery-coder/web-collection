import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveAppId, trimL2, filterChannelsForApp, type VerifiedApp } from '../src/lib/auth.js'
import { RestDataSource } from '../src/datasource/rest.js'

const apps: VerifiedApp[] = [
  { appId: 'shop-pc', name: 'PC', enabled: true },
  { appId: 'shop-h5', name: 'H5', enabled: true },
]

test('resolveAppId：单应用可省略，多应用必须带且在范围内', () => {
  assert.equal(resolveAppId([apps[0]]), 'shop-pc')
  assert.equal(resolveAppId([apps[0]], 'whatever'), 'shop-pc')
  assert.equal(resolveAppId(apps, 'shop-h5'), 'shop-h5')
  assert.throws(() => resolveAppId(apps), /必须带 appId/)
  assert.throws(() => resolveAppId(apps, 'other'), /不在当前秘钥授权范围内/)
})

test('RestDataSource：多应用查询按 appId 限定范围', async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url: String(url), headers: init.headers })
    return { ok: true, json: async () => ({ items: [], total: 0 }) }
  }) as typeof fetch
  try {
    const ds = new RestDataSource('http://backend', {
      apiKey: 'mcpk_test', apps,
    })
    await ds.listEvents({ appId: 'shop-h5' })
    assert.match(calls[0].url, /appId=shop-h5/)
    assert.equal(calls[0].headers['x-mcp-key'], 'mcpk_test')
    await assert.rejects(() => ds.listEvents({}), /必须带 appId/)
    await assert.rejects(() => ds.listEvents({ appId: 'other' }), /不在当前秘钥授权范围内/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('RestDataSource：mcpk_ 改发 x-mcp-key；渠道按应用过滤', async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url: String(url), headers: init.headers })
    return {
      ok: true,
      json: async () => ({
        items: [
          { id: 1, name: 'pc', type: 'feishu', enabled: true, appIds: ['shop-pc'], config: { recipients: 'a@x.com', method: 'POST' } },
          { id: 2, name: 'other', type: 'feishu', enabled: true, appIds: ['other-app'], config: { recipients: 'b@x.com' } },
          { id: 3, name: 'global', type: 'email', enabled: true, appIds: [], config: { recipients: 'ops@x.com' } },
        ],
        total: 3, page: 1, pageSize: 10,
      }),
    }
  }) as typeof fetch
  try {
    const ds = new RestDataSource('http://backend', {
      apiKey: 'mcpk_test', apps,
    })
    const data = await ds.listAlertChannels({ appId: 'shop-pc' }) as { items: Array<Record<string, unknown>> }
    assert.equal(calls[0].headers['x-mcp-key'], 'mcpk_test')
    assert.equal(calls[0].headers['x-app-key'], undefined)
    assert.deepEqual(data.items.map((i) => i.name), ['pc', 'global'])
    const global = data.items[1]
    assert.equal(global.config, undefined)
    const bound = data.items[0] as { config: Record<string, unknown> }
    assert.equal(bound.config.recipients, undefined)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('trimL2：ip 删除、userId 哈希、userPhone 打码（含蛇形键）', () => {
  const out = trimL2({
    ip: '1.2.3.4', userId: 'user-123', user_id: 'user-123',
    userPhone: '13812345678', user_phone: '13812345678',
    nested: [{ ip: '5.6.7.8', userId: 'u2' }],
  }) as Record<string, unknown>
  assert.equal(out.ip, undefined)
  assert.match(String(out.userId), /^[0-9a-f]{8}…$/)
  assert.equal(out.userId, out.user_id)
  assert.equal(out.userPhone, '138****5678')
  assert.equal(out.user_phone, '138****5678')
  assert.deepEqual(out.nested, [{ userId: (out.nested as Array<Record<string, unknown>>)[0].userId }])
})

test('filterChannelsForApp：全局只给名称和类型', () => {
  const out = filterChannelsForApp([
    { id: 1, name: 'g', type: 'email', enabled: true, appIds: [], config: { recipients: 'ops@x.com' } },
  ], 'shop-pc')
  assert.deepEqual(out, [{ id: 1, name: 'g', type: 'email', enabled: true, appIds: [], global: true }])
})
