// 导入开发/测试种子数据（db/seed/dev_seed.sql，可重复执行）。
// 禁止在生产环境运行！
const config = require('../src/config')
const { createPool, seedDev } = require('../src/db')

if (config.isProd && process.env.ALLOW_PROD_SEED !== 'YES') {
  console.error('[seed] 拒绝在生产环境写入开发种子数据。')
  process.exit(1)
}

;(async () => {
  const pool = createPool(config.databaseUrl)
  try {
    await seedDev(pool)
    console.log('[seed] 开发种子数据已写入（或已存在）')
  } finally {
    await pool.end()
  }
})().catch((e) => { console.error('[seed] 失败：', e.message); process.exit(1) })
