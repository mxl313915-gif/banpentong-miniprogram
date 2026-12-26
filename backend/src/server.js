const config = require('./config')
const { createApp } = require('./app')
const { createPool, migrate } = require('./db')
const { ensurePartitions } = require('../scripts/ensure-partitions')

const db = createPool(config.databaseUrl)
const safeDbUrl = config.databaseUrl.replace(/:\/\/[^@]*@/, '://***@')
const host = process.env.HOST || '0.0.0.0'

async function start() {
  // 优先立即监听端口，让云托管 0->1 冷启动健康检查毫秒级通过；迁移与分区预建在后台幂等异步执行
  const server = createApp({ db }).listen(config.port, host, async () => {
    console.log(`[bpt-backend] listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${config.port}`)
    console.log(`[bpt-backend] database: ${safeDbUrl}`)
    console.log(`[bpt-backend] storage: ${config.storageDriver}`)
    if (config.mockWxLogin) console.log('[bpt-backend] 开发模式：登录 code mock-painter / mock-owner / mock-salesperson 可用')
    try {
      if (process.env.AUTO_MIGRATE_ON_BOOT === 'true') {
        console.log('[bpt-backend] AUTO_MIGRATE_ON_BOOT=true：后台检查数据库迁移与按月分区…')
        await migrate(db)
        await ensurePartitions(db, { months: 3 })
      } else {
        await db.query('SELECT 1')
      }
      console.log('[bpt-backend] PostgreSQL 连接正常')
    } catch (e) {
      console.error(`[bpt-backend] 警告：暂无法连接 PostgreSQL（${e.message}）。`)
      if (!config.isProd) console.error('[bpt-backend] 本地开发请先另开终端运行：npm.cmd run db:dev')
    }
  })

  server.on('error', (e) => { console.error(e); process.exit(1) })

  let shuttingDown = false
  function shutdown(signal) {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[bpt-backend] 收到 ${signal}，正在关闭服务…`)
    server.close(() => db.end().then(() => process.exit(0)))
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

start().catch((err) => {
  console.error('[bpt-backend] 启动失败：', err.message)
  db.end().catch(() => {}).finally(() => process.exit(1))
})
