const fs = require('fs')
const path = require('path')
const { Pool, types } = require('pg')

// DATE → 'YYYY-MM-DD' 字符串（避免被解析成本地时区的 Date）；NUMERIC 保持字符串（精确小数）
types.setTypeParser(1082, (v) => v)

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', '..', 'db', 'migrations')
const SEED_FILE = path.join(__dirname, '..', '..', '..', 'db', 'seed', 'dev_seed.sql')

function createPool(connectionString, opts = {}) {
  // search_path 通过连接参数设置，业务 SQL 无需带 schema 前缀；15s 连接超时兼容云库冷唤醒
  return new Pool({
    connectionString,
    max: opts.max || 10,
    connectionTimeoutMillis: opts.connectionTimeoutMillis || 15000,
    idleTimeoutMillis: opts.idleTimeoutMillis || 30000,
    options: '-c search_path=bpt,public'
  })
}

async function migrate(pool, log = () => {}) {
  await pool.query('CREATE TABLE IF NOT EXISTS public.bpt_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())')
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()
  for (const f of files) {
    const done = await pool.query('SELECT 1 FROM public.bpt_migrations WHERE name = $1', [f])
    if (done.rowCount) continue
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8')
    const client = await pool.connect()
    try {
      await client.query(sql) // 文件自带 BEGIN/COMMIT
      await client.query('INSERT INTO public.bpt_migrations(name) VALUES ($1)', [f])
      log(`applied ${f}`)
    } catch (e) {
      try { await client.query('ROLLBACK') } catch (_) {}
      e.message = `迁移 ${f} 失败：${e.message}`
      throw e
    } finally {
      client.release()
    }
  }
}

async function seedDev(pool) {
  await pool.query(fs.readFileSync(SEED_FILE, 'utf8'))
}

// 事务封装：fn(client)；异常回滚
async function withTx(pool, fn) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const r = await fn(client)
    await client.query('COMMIT')
    return r
  } catch (e) {
    try { await client.query('ROLLBACK') } catch (_) {}
    throw e
  } finally {
    client.release()
  }
}

module.exports = { createPool, migrate, seedDev, withTx }
