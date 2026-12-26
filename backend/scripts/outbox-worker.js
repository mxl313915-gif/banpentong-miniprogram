#!/usr/bin/env node
// 独立 Outbox 异步消费者进程：npm.cmd run worker:outbox [--once]
const config = require('../src/config')
const { createPool } = require('../src/db')
const { processOutboxBatch } = require('../src/workers/outboxWorker')

const once = process.argv.includes('--once')
const db = createPool(config.databaseUrl)
let stopping = false

async function run() {
  console.log(`[outbox-worker] started (once=${once}, interval=${config.outbox.pollIntervalMs}ms, webhook=${config.outbox.webhookUrl ? 'configured' : 'local-sink'})`)
  do {
    try {
      const stats = await processOutboxBatch(db)
      if (stats.claimed > 0 || once) {
        console.log(`[outbox-worker] batch:`, JSON.stringify(stats))
      }
    } catch (err) {
      console.error('[outbox-worker] error:', err.message)
    }
    if (once || stopping) break
    await new Promise((r) => setTimeout(r, config.outbox.pollIntervalMs))
  } while (!stopping)
  await db.end()
}

process.on('SIGINT', () => { stopping = true })
process.on('SIGTERM', () => { stopping = true })

run().catch((e) => { console.error(e); process.exit(1) })
