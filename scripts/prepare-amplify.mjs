/**
 * @file 构建 AWS Amplify Hosting (WEB_COMPUTE) 标准产物目录 `.amplify-hosting/`
 * 输出结构遵循 AWS Amplify Deployment Specification v1：
 * - `.amplify-hosting/deploy-manifest.json`
 * - `.amplify-hosting/static/`（前端 Vite 产物 + SDK 产物，走 CloudFront 边缘缓存）
 * - `.amplify-hosting/compute/default/`（自包含 Express 5 + PostgreSQL 服务端，监听 3000 端口）
 */

import { execSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outRoot = join(root, '.amplify-hosting')
const staticDir = join(outRoot, 'static')
const computeDir = join(outRoot, 'compute', 'default')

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
mkdirSync(computeDir, { recursive: true })

// 1. 静态资源（CloudFront 边缘直接分发）
cpSync(webDist, staticDir, { recursive: true })
cpSync(sdkDist, join(staticDir, 'sdk'), { recursive: true })

// 2. Compute 服务端代码与共享包（保留相对路径结构以匹配 apps/api/src 的 ../../../packages/* 引用）
cpSync(join(root, 'apps', 'api', 'src'), join(computeDir, 'apps', 'api', 'src'), { recursive: true })
cpSync(join(root, 'apps', 'api', 'package.json'), join(computeDir, 'apps', 'api', 'package.json'))
cpSync(mcpDist, join(computeDir, 'apps', 'mcp', 'dist'), { recursive: true })
cpSync(webDist, join(computeDir, 'apps', 'web', 'dist'), { recursive: true })
cpSync(sdkDist, join(computeDir, 'packages', 'sdk', 'dist'), { recursive: true })

const packagesRoot = join(root, 'packages')
for (const entry of readdirSync(packagesRoot)) {
  const full = join(packagesRoot, entry)
  const st = statSync(full)
  if (st.isFile() && /\.(m?js|cjs|json)$/.test(entry)) {
    cpSync(full, join(computeDir, 'packages', entry))
  } else if (st.isDirectory() && entry === 'ai') {
    cpSync(full, join(computeDir, 'packages', 'ai'), {
      recursive: true,
      filter: src => !src.includes('node_modules')
    })
  }
}

// 3. 生成自包含生产 package.json 并安装纯生产依赖（无悬空 pnpm 软链）
const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const apiPkg = JSON.parse(readFileSync(join(root, 'apps', 'api', 'package.json'), 'utf8'))
const mcpPkg = JSON.parse(readFileSync(join(root, 'apps', 'mcp', 'package.json'), 'utf8'))
const computeDeps = {
  ...apiPkg.dependencies,
  ...mcpPkg.dependencies,
  '@upstash/qstash': rootPkg.dependencies?.['@upstash/qstash'] || '^2.8.4'
}
writeFileSync(
  join(computeDir, 'package.json'),
  JSON.stringify(
    {
      name: 'web-collection-amplify-compute',
      version: rootPkg.version || '0.8.8',
      private: true,
      type: 'module',
      dependencies: computeDeps
    },
    null,
    2
  ) + '\n'
)

// 4. Compute 入口：默认绑定 Amplify 规定的 3000 端口，开启 AMPLIFY_MODE 与无后台轮询模式
writeFileSync(
  join(computeDir, 'index.js'),
  `import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const baseDir = dirname(fileURLToPath(import.meta.url))
process.env.NODE_ENV = process.env.NODE_ENV || 'production'
process.env.HOST = process.env.HOST || '0.0.0.0'
process.env.PORT = process.env.PORT || '3000'
process.env.AMPLIFY_MODE = process.env.AMPLIFY_MODE || '1'
process.env.DISABLE_BACKGROUND_SCHEDULERS = process.env.DISABLE_BACKGROUND_SCHEDULERS || '1'
process.env.WEB_DIST = process.env.WEB_DIST || join(baseDir, 'apps', 'web', 'dist')
process.env.SDK_DIST = process.env.SDK_DIST || join(baseDir, 'packages', 'sdk', 'dist')

await import('./apps/api/src/index.js')
`
)

console.log('[prepare-amplify] Installing self-contained production dependencies...')
execSync('npm install --omit=dev --no-audit --no-fund', {
  cwd: computeDir,
  stdio: 'inherit'
})

// 5. 写入 AWS Amplify Deployment Specification v1 清单
const expressVersion = String(apiPkg.dependencies?.express || '5.2.1').replace(/^[^\d]*/, '')
const manifest = {
  version: 1,
  framework: {
    name: 'express',
    version: expressVersion
  },
  routes: [
    {
      path: '/assets/*',
      target: {
        kind: 'Static',
        cacheControl: 'public, max-age=31536000, immutable'
      }
    },
    {
      path: '/sdk/*',
      target: {
        kind: 'Static',
        cacheControl: 'public, max-age=300'
      },
      fallback: {
        kind: 'Compute',
        src: 'default'
      }
    },
    {
      path: '/api/*',
      target: {
        kind: 'Compute',
        src: 'default'
      }
    },
    {
      path: '/mcp',
      target: {
        kind: 'Compute',
        src: 'default'
      }
    },
    {
      path: '/mcp/*',
      target: {
        kind: 'Compute',
        src: 'default'
      }
    },
    {
      path: '/health',
      target: {
        kind: 'Compute',
        src: 'default'
      }
    },
    {
      path: '/sdk-config',
      target: {
        kind: 'Compute',
        src: 'default'
      }
    },
    {
      path: '/brand.js',
      target: {
        kind: 'Compute',
        src: 'default'
      }
    },
    {
      path: '/*.*',
      target: {
        kind: 'Static',
        cacheControl: 'public, max-age=60'
      },
      fallback: {
        kind: 'Compute',
        src: 'default'
      }
    },
    {
      path: '/*',
      target: {
        kind: 'Compute',
        src: 'default'
      }
    }
  ],
  computeResources: [
    {
      name: 'default',
      runtime: 'nodejs22.x',
      entrypoint: 'index.js'
    }
  ]
}
writeFileSync(join(outRoot, 'deploy-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log('[prepare-amplify] Bundle ready at .amplify-hosting/')
