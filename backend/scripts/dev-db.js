// 开发数据库：启动持久化的内嵌 PostgreSQL 16（端口 54329），迁移并写入种子数据，然后保持运行。
// 用法：npm run db:dev    （另开窗口再 npm start）
const { startEmbedded, asciiDir } = require('../src/db/embedded')
const { createPool, migrate, seedDev } = require('../src/db')

;(async () => {
  const db = await startEmbedded({
    dataDir: asciiDir('bpt-pgdata'), port: 54329, database: 'bpt', persistent: true
  })
  const pool = createPool(db.url)
  await migrate(pool, (m) => console.log('[db]', m))
  await seedDev(pool)
  await pool.end()
  console.log(`[db] PostgreSQL 就绪：${db.url}`)
  console.log('[db] 保持此窗口运行；Ctrl+C 退出')
  const bye = async () => { await db.stop(); process.exit(0) }
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)
  setInterval(() => {}, 1 << 30) // 保持进程存活（否则脚本结束后无人负责停库）
})().catch((e) => { console.error(e); process.exit(1) })
