/**
 * @file MCP (Model Context Protocol) 容器服务扩展模块
 * 在 Express 中挂载原生 /mcp 端点，使容器化/私有化部署的自托管实例
 * 也能直接支持 Claude Desktop、Cursor、Windsurf 等第三方 AI Agent 客户端连接。
 */

import { createHash } from 'node:crypto'
import { all } from './db.js'
import { createMcpNodeHandler } from '../../mcp/dist/index.js'
import { verifyMcpKeyApps } from './services/mcp-key-service.js'

function hashKey(key) {
  return createHash('sha256').update(String(key || '')).digest('hex')
}

/**
 * 创建挂载在 Express /mcp 路由下的中间件处理函数
 * @param {object} options
 * @param {number|string} options.port
 * @returns {Function} Express 中间件
 */
export function createMcpRouter({ port = 8787 } = {}) {
  const handler = createMcpNodeHandler({
    getBackendUrl: () => process.env.BACKEND_BASE_URL || `http://127.0.0.1:${port}`,
    // 阶段2：mcpk_ 只读秘钥校验，返回绑定应用列表
    verifyMcpKey: async (mcpKey) => verifyMcpKeyApps(mcpKey),
    // 阶段1：逗号拼接多个采集秘钥逐个校验，返回应用列表；任一无效整体拒绝（null）
    verifyCollectKey: async (collectKeys) => {
      const keys = (Array.isArray(collectKeys) ? collectKeys : [collectKeys])
        .map(k => String(k || '').trim()).filter(Boolean)
      if (!keys.length || keys.length > 10) return null
      const apps = []
      for (const key of keys) {
        const rows = await all('select app_id, name, enabled from applications where collect_key_hash = ? limit 1', [hashKey(key)])
        if (!rows.length) return null
        const row = rows[0]
        if (!apps.some(a => a.appId === row.app_id)) {
          apps.push({ appId: row.app_id, name: row.name, enabled: row.enabled !== false && row.enabled !== 0 })
        }
      }
      return apps
    }
  })

  return async (req, res, next) => {
    try {
      await handler(req, res, next)
    } catch (err) {
      next(err)
    }
  }
}
