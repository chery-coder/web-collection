/**
 * @file 构建 AWS Amplify Gen 3 标准产物目录 `.amplify/`
 * 使用官方 `@aws-amplifygen3/adapter-nodejs` + `@aws-amplifygen3/deployment-manifest`：
 * - `.amplify/deployment-manifest.json`（由官方 validator 校验）
 * - `.amplify/static/`（前端 Vite 产物 + SDK 产物，走边缘静态分发，SPA 路由回退 `/index.html`）
 * - `.amplify/compute/api/`（NodeJs-24.x Compute，运行 Express 5 + Amplify Gen 3 PostgreSQL）
 */

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contributeServer } from '@aws-amplifygen3/adapter-nodejs'
import { validateHostingManifest } from '@aws-amplifygen3/deployment-manifest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outRoot = join(root, '.amplify')
const staticDir = join(outRoot, 'static')

const webDist = join(root, 'apps', 'web', 'dist')
const sdkDist = join(root, 'packages', 'sdk', 'dist')
const mcpDist = join(root, 'apps', 'mcp', 'dist')
if (!existsSync(webDist)) {
  throw new Error(`Missing web build output: ${webDist}. Run @web-collection/web build first.`)
}
if (!existsSync(sdkDist)) {
  throw new Error(`Missing SDK build output: ${sdkDist}. Run @web-collection/sdk build first.`)
}
if (!existsSync(mcpDist)) {
  throw new Error(`Missing MCP build output: ${mcpDist}. Run @web-collection/mcp build first.`)
}

rmSync(outRoot, { recursive: true, force: true })
mkdirSync(staticDir, { recursive: true })

// 1. 静态资源：前端 SPA + /sdk/* + 根路径兼容 SDK 入口
cpSync(webDist, staticDir, { recursive: true })
cpSync(sdkDist, join(staticDir, 'sdk'), { recursive: true })
for (const file of ['web-collection-sdk.es.js', 'web-collection-sdk.iife.js', 'web-collection-sdk.platform.js', 'web-collection-sdk.platform.cjs']) {
  const src = join(sdkDist, file)
  if (existsSync(src)) cpSync(src, join(staticDir, file))
}

// 2. 通过官方 Amplify Gen 3 Node.js 适配器打包 Express 5 Compute（依赖追踪自工作区根）
console.log('[prepare-amplify] Packaging Node.js compute with @aws-amplifygen3/adapter-nodejs...')
const contribution = await contributeServer({
  projectRoot: root,
  outputDir: outRoot,
  hasStaticOrigin: true,
  servers: {
    api: {
      entrypoint: 'apps/api/src/index.js',
      routes: ['/api', '/health', '/mcp', '/sdk-config', '/brand.js']
    }
  }
})

// 3. 组合并校验 Amplify Gen 3 deployment-manifest.json（Compute 路由优先，静态资源 + SPA 回退兜底）
const manifest = {
  version: 1,
  compute: contribution.compute,
  routes: [
    ...contribution.routes,
    {
      source: '^/.*$',
      target: { kind: 'static' },
      fallback: { kind: 'rewrite', targetUri: '/index.html' }
    }
  ],
  staticAssets: 'static'
}

validateHostingManifest(manifest)
writeFileSync(join(outRoot, 'deployment-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log('[prepare-amplify] Validated Amplify Gen 3 bundle ready at .amplify/')
