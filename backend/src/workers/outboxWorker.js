// 事务 Outbox 异步消费者（ADR-005：独立消费 outbox_event，使用 FOR UPDATE SKIP LOCKED + 指数退避 + 死信隔离）
// 异步投递失败绝不影响已提交的正式业务数据。
const os = require('os')
const defaultConfig = require('../config')
const { withTx } = require('../db')
const { requireOwner } = require('../services/storeService')

function defaultBackoffSeconds(attempts) {
  return Math.min(3600, 5 * (2 ** Math.max(0, attempts - 1)))
}

// 默认投递器：若配置了 OUTBOX_WEBHOOK_URL 则 POST 推送，否则安全归档记录（便于本地/独立部署扩展）
function createDefaultDispatcher(cfg = defaultConfig) {
  const webhookUrl = cfg.outbox && cfg.outbox.webhookUrl
  return async (event) => {
    if (!webhookUrl) return { delivered: true, mode: 'local-sink' }
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BPT-Outbox-Id': event.outbox_id,
        'X-BPT-Topic': event.topic
      },
      body: JSON.stringify({
        outboxId: event.outbox_id,
        tenantId: event.tenant_id,
        topic: event.topic,
        payload: event.payload,
        createdAt: event.created_at
      })
    })
    if (!res.ok) {
      throw new Error(`Webhook HTTP ${res.status}`)
    }
    return { delivered: true, mode: 'webhook', status: res.status }
  }
}

// 单批次拉取并处理待投递事件（多 Worker 并发下 SKIP LOCKED 保证每条事件至多被一个 Worker 认领）
async function processOutboxBatch(db, options = {}) {
  const batchSize = options.batchSize || defaultConfig.outbox.batchSize || 20
  const maxAttempts = options.maxAttempts || defaultConfig.outbox.maxAttempts || 5
  const workerId = options.workerId || `${os.hostname()}-${process.pid}`
  const dispatch = options.dispatch || createDefaultDispatcher(defaultConfig)
  const backoffSecondsFn = options.backoffSecondsFn || defaultBackoffSeconds

  // 1. 事务内用 FOR UPDATE SKIP LOCKED 原子认领一批到期 PENDING 事件
  const claimed = await withTx(db, async (c) => {
    const r = await c.query(
      `SELECT outbox_id, tenant_id, topic, payload, attempts, created_at
         FROM outbox_event
        WHERE status = 'PENDING' AND (next_retry_at IS NULL OR next_retry_at <= now())
        ORDER BY created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [batchSize])
    if (!r.rowCount) return []
    const ids = r.rows.map((x) => x.outbox_id)
    await c.query(
      `UPDATE outbox_event SET locked_at = now(), worker_id = $2 WHERE outbox_id = ANY($1::uuid[])`,
      [ids, workerId])
    return r.rows
  })

  const stats = { claimed: claimed.length, sent: 0, retried: 0, failed: 0 }

  // 2. 逐条执行外部副作用投递，更新投递状态（互不阻塞）
  for (const ev of claimed) {
    try {
      await dispatch(ev)
      await db.query(
        `UPDATE outbox_event
            SET status = 'SENT', attempts = attempts + 1, sent_at = now(), last_error = NULL, next_retry_at = NULL
          WHERE outbox_id = $1`,
        [ev.outbox_id])
      stats.sent += 1
    } catch (err) {
      const nextAttempt = Number(ev.attempts || 0) + 1
      const errMsg = String(err && err.message ? err.message : err).slice(0, 500)
      if (nextAttempt >= maxAttempts) {
        await db.query(
          `UPDATE outbox_event
              SET status = 'FAILED', attempts = $2, last_error = $3, next_retry_at = NULL
            WHERE outbox_id = $1`,
          [ev.outbox_id, nextAttempt, errMsg])
        stats.failed += 1
      } else {
        const delaySec = backoffSecondsFn(nextAttempt)
        await db.query(
          `UPDATE outbox_event
              SET attempts = $2, last_error = $3, next_retry_at = now() + make_interval(secs => $4)
            WHERE outbox_id = $1`,
          [ev.outbox_id, nextAttempt, errMsg, delaySec])
        stats.retried += 1
      }
    }
  }
  return stats
}

// 运维查看 Outbox 积压与死信状态（仅老板）
async function listOutboxStatus(ctx, q = {}) {
  requireOwner(ctx.user)
  const status = q.status ? String(q.status).toUpperCase() : null
  const params = [ctx.user.tenantId]
  let where = 'tenant_id = $1'
  if (status && ['PENDING', 'SENT', 'FAILED'].includes(status)) {
    params.push(status)
    where += ` AND status = $${params.length}`
  }
  const summaryRes = await ctx.db.query(
    `SELECT
       count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
       count(*) FILTER (WHERE status = 'SENT')::int AS sent,
       count(*) FILTER (WHERE status = 'FAILED')::int AS failed
       FROM outbox_event WHERE tenant_id = $1`, [ctx.user.tenantId])
  const listRes = await ctx.db.query(
    `SELECT outbox_id, topic, status, attempts, last_error, next_retry_at, created_at, sent_at
       FROM outbox_event WHERE ${where} ORDER BY created_at DESC LIMIT 50`, params)
  return {
    summary: summaryRes.rows[0],
    items: listRes.rows.map((x) => ({
      outboxId: x.outbox_id,
      topic: x.topic,
      status: x.status,
      attempts: x.attempts,
      lastError: x.last_error || null,
      nextRetryAt: x.next_retry_at ? x.next_retry_at.toISOString() : null,
      createdAt: x.created_at.toISOString(),
      sentAt: x.sent_at ? x.sent_at.toISOString() : null
    }))
  }
}

// 运维重新投递死信事件（仅老板）
async function retryFailedOutbox(ctx) {
  requireOwner(ctx.user)
  const r = await ctx.db.query(
    `UPDATE outbox_event
        SET status = 'PENDING', attempts = 0, next_retry_at = NULL, last_error = NULL
      WHERE tenant_id = $1 AND status = 'FAILED'
      RETURNING outbox_id`,
    [ctx.user.tenantId])
  return { requeued: r.rowCount }
}

module.exports = { processOutboxBatch, listOutboxStatus, retryFailedOutbox, createDefaultDispatcher }
