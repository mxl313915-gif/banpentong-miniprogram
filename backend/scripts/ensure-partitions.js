// 预创建 business_event / audit_log 的按月分区（默认从下月起预建 3 个月；也可通过 --months=6 指定）。
// 注意：PostgreSQL 要求默认分区中不得已存在目标月份的数据，否则建分区会报 23514；因此应每月提前运行。
const config = require('../src/config')
const { createPool } = require('../src/db')

function nextMonths(count, includeCurrent) {
  const now = new Date()
  const startOffset = includeCurrent ? 0 : 1
  const out = []
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + startOffset + i, 1))
    const n = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
    const y = d.getUTCFullYear()
    const m = String(d.getUTCMonth() + 1).padStart(2, '0')
    out.push({ suffix: `${y}_${m}`, from: d.toISOString().slice(0, 10), to: n.toISOString().slice(0, 10) })
  }
  return out
}

async function ensurePartitions(pool, { months = 3, includeCurrent = false } = {}, log = () => {}) {
  const list = nextMonths(months, includeCurrent)
  const created = []
  for (const parent of ['business_event', 'audit_log']) {
    for (const p of list) {
      const child = `${parent}_${p.suffix}`
      const exists = await pool.query(`SELECT to_regclass($1) AS r`, [`bpt.${child}`])
      if (exists.rows[0].r) continue
      await pool.query(
        `CREATE TABLE bpt.${child} PARTITION OF bpt.${parent} FOR VALUES FROM ('${p.from}T00:00:00Z') TO ('${p.to}T00:00:00Z')`)
      created.push(child)
      log(`created bpt.${child} [${p.from}, ${p.to})`)
    }
  }
  return created
}

if (require.main === module) {
  const arg = process.argv.find((a) => a.startsWith('--months='))
  const months = arg ? Math.max(1, Math.min(24, Number(arg.split('=')[1]) || 3)) : 3
  const includeCurrent = process.argv.includes('--include-current')
  ;(async () => {
    const pool = createPool(config.databaseUrl)
    try {
      const created = await ensurePartitions(pool, { months, includeCurrent }, (m) => console.log('[partitions]', m))
      if (!created.length) console.log('[partitions] 目标月份分区均已存在')
    } finally { await pool.end() }
  })().catch((e) => { console.error('[partitions] 失败：', e.message); process.exit(1) })
}

module.exports = { ensurePartitions }
