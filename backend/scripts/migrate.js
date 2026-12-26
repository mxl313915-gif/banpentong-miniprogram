// 执行数据库迁移（db/migrations/*.sql），按文件名顺序幂等应用。
// 用法：DATABASE_URL=postgres://... node scripts/migrate.js
const config = require('../src/config')
const { createPool, migrate } = require('../src/db')

;(async () => {
  const pool = createPool(config.databaseUrl)
  try {
    let count = 0
    await migrate(pool, (m) => { count += 1; console.log('[migrate]', m) })
    if (count === 0) console.log('[migrate] 所有迁移均为最新，无需执行')
  } finally {
    await pool.end()
  }
})().catch((e) => { console.error('[migrate] 失败：', e.message); process.exit(1) })
