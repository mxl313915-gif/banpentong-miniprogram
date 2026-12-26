const crypto = require('crypto')
const express = require('express')
const multer = require('multer')
const config = require('./config')
const { E, AppError } = require('./errors')
const { errorHandler } = require('./middleware/auth')
const { createObjectStorage } = require('./storage/objectStorage')
const authService = require('./services/authService')
const storeService = require('./services/storeService')
const staffService = require('./services/staffService')
const contractRuleService = require('./services/contractRuleService')
const dashboardService = require('./services/dashboardService')
const reworkService = require('./services/reworkService')
const manifestService = require('./services/manifestService')
const settlementService = require('./services/settlementService')
const reconciliationService = require('./services/reconciliationService')
const exportService = require('./services/exportService')
const platformService = require('./services/platformService')
const outboxWorker = require('./workers/outboxWorker')
const wr = require('./services/workRecordService')
const { uuidv7, isUuid } = require('./util/ids')
const { verifyPhotoSig } = require('./util/signUrl')

const ok = (res, data, status = 200) => res.status(status).json({ success: true, data })
const wrap = (fn) => (req, res, next) => { Promise.resolve(fn(req, res)).catch(next) }

function createApp({ db, now, storage = createObjectStorage(config) }) {
  const app = express()
  app.disable('x-powered-by')

  // 微信云托管 callContainer 兼容：客户端可将 PATCH/PUT/DELETE 走 POST + X-HTTP-Method-Override
  app.use((req, _res, next) => {
    const ov = req.headers['x-http-method-override']
    if (req.method === 'POST' && ov && /^(PATCH|PUT|DELETE)$/i.test(String(ov).trim())) {
      req.method = String(ov).trim().toUpperCase()
    }
    next()
  })

  // 普通接口限 256kb；照片上传路由跳过全局 256kb 限制，交由路由级 15mb 解析器处理（避免大 Base64 被提前 413 拦截）
  const defaultJson = express.json({ limit: '256kb' })
  const uploadJson = express.json({ limit: '15mb' })
  app.use((req, res, next) => {
    if (req.method === 'POST' && /\/v1\/stores\/[^/]+\/evidence-photos$/.test(req.path)) {
      return next()
    }
    return defaultJson(req, res, next)
  })
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxPhotoBytes, files: 1 } })
  // 云托管分片上传暂存（适配 callContainer 单次请求体限制；5 分钟自动过期清理）
  const chunkUploads = new Map()
  const CHUNK_TTL_MS = 5 * 60 * 1000
  const pruneChunks = () => {
    const cutoff = Date.now() - CHUNK_TTL_MS
    for (const [k, v] of chunkUploads.entries()) {
      if (v.updatedAt < cutoff) chunkUploads.delete(k)
    }
  }

  const auth = (req, _res, next) => {
    Promise.resolve().then(async () => {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')
      if (!m) throw E.unauthorized()
      req.user = await authService.verifyAccessToken(db, m[1])
    }).then(() => next(), next)
  }
  const ctxOf = (req) => ({ db, now, storage, user: req.user })

  app.get('/healthz', wrap(async (_req, res) => {
    await db.query('SELECT 1')
    res.json({ ok: true, db: true, storageDriver: storage.driver })
  }))

  // ---- Auth ----
  app.post('/v1/auth/wx-login', wrap(async (req, res) => {
    const b = req.body || {}
    ok(res, await authService.login(db, b.code, b.inviteCode, req.headers))
  }))
  app.post('/v1/auth/wx-phone', auth, wrap(async (req, res) => {
    ok(res, await authService.bindWeChatPhone(db, req.user, req.body))
  }))
  app.post('/v1/auth/refresh', wrap(async (req, res) => ok(res, await authService.refresh(db, (req.body || {}).refreshToken))))
  app.post('/v1/auth/logout', wrap(async (req, res) => { await authService.logout(db, (req.body || {}).refreshToken); ok(res, {}) }))

  app.get('/v1/me', auth, wrap(async (req, res) => {
    const u = req.user
    ok(res, {
      userId: u.userId,
      tenantId: u.tenantId,
      tenantName: u.tenantName || '',
      name: u.name,
      phoneMasked: u.phoneMasked,
      accountKey: u.accountKey || null,
      isPlatformAdmin: Boolean(u.isPlatformAdmin),
      roles: u.roles,
      stores: u.stores
    })
  }))

  // ---- Dashboard & Messages ----
  app.get('/v1/dashboard', auth, wrap(async (req, res) => ok(res, await dashboardService.getDashboard(ctxOf(req), req.query))))
  app.get('/v1/messages', auth, wrap(async (req, res) => ok(res, await dashboardService.listMessages(ctxOf(req), req.query))))

  // ---- Staff & Permissions（PRD §4）----
  app.get('/v1/staff', auth, wrap(async (req, res) => ok(res, await staffService.listStaff(ctxOf(req)))))
  app.post('/v1/staff/invitations', auth, wrap(async (req, res) => ok(res, await staffService.createInvitation(ctxOf(req), req.body), 201)))
  app.post('/v1/staff/invitations/:id/revoke', auth, wrap(async (req, res) => ok(res, await staffService.revokeInvitation(ctxOf(req), req.params.id))))
  app.put('/v1/staff/:userId/stores', auth, wrap(async (req, res) => ok(res, await staffService.updateMemberStores(ctxOf(req), req.params.userId, req.body))))
  app.patch('/v1/staff/:userId/status', auth, wrap(async (req, res) => ok(res, await staffService.updateMemberStatus(ctxOf(req), req.params.userId, req.body))))

  // ---- Store & Contract Rules ----
  app.get('/v1/stores', auth, wrap(async (req, res) => ok(res, { items: await storeService.listStores(ctxOf(req)) })))
  app.post('/v1/stores', auth, wrap(async (req, res) => ok(res, await storeService.createStore(ctxOf(req), req.body), 201)))
  app.patch('/v1/stores/:storeId', auth, wrap(async (req, res) => ok(res, await storeService.updateStore(ctxOf(req), req.params.storeId, req.body))))

  app.get('/v1/parts', auth, wrap(async (req, res) => ok(res, { items: await contractRuleService.listCatalogParts(ctxOf(req), req.query) })))
  app.post('/v1/parts', auth, wrap(async (req, res) => ok(res, await contractRuleService.createCustomPart(ctxOf(req), req.body), 201)))
  app.patch('/v1/parts/:partId', auth, wrap(async (req, res) => ok(res, await contractRuleService.updateCustomPart(ctxOf(req), req.params.partId, req.body))))
  app.get('/v1/stores/:storeId/contract-rules', auth, wrap(async (req, res) => ok(res, await contractRuleService.listStoreRules(ctxOf(req), req.params.storeId))))
  app.post('/v1/stores/:storeId/contract-rules', auth, wrap(async (req, res) => ok(res, await contractRuleService.publishRuleVersion(ctxOf(req), req.params.storeId, req.body), 201)))
  app.get('/v1/stores/:storeId/work-record/parts', auth, wrap(async (req, res) => {
    ok(res, { items: await wr.listParts(ctxOf(req), req.params.storeId, req.query.effectiveDate) })
  }))

  // ---- Evidence（上传至 local/s3 私有对象存储；同时支持 multipart、云托管整包 JSON base64 与分片 base64）----
  const handlePhotoUpload = (req, res, next) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase()
    if (ct.includes('application/json')) return uploadJson(req, res, next)
    return upload.single('file')(req, res, next)
  }

  app.post('/v1/stores/:storeId/evidence-photos', auth, handlePhotoUpload, wrap(async (req, res) => {
    const ctx = ctxOf(req)
    await wr.assertStoreAccess(ctx, db, req.params.storeId)

    let buffer
    let mimetype
    if (req.file) {
      buffer = req.file.buffer
      mimetype = req.file.mimetype
    } else if (req.body && typeof req.body.uploadId === 'string' && Number(req.body.totalChunks) > 1) {
      pruneChunks()
      const uploadId = String(req.body.uploadId).trim()
      const totalChunks = Number(req.body.totalChunks)
      const chunkIndex = Number(req.body.chunkIndex)
      const chunkBase64 = typeof req.body.chunkBase64 === 'string' ? req.body.chunkBase64.trim() : ''
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(uploadId)) throw E.validation('uploadId 非法')
      if (!Number.isInteger(totalChunks) || totalChunks < 2 || totalChunks > 250) throw E.validation('totalChunks 非法')
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) throw E.validation('chunkIndex 非法')
      if (!chunkBase64) throw E.validation('缺少 chunkBase64')

      const key = `${req.user.tenantId}:${req.user.userId}:${req.params.storeId}:${uploadId}`
      let entry = chunkUploads.get(key)
      if (!entry) {
        entry = {
          totalChunks,
          mimeType: String(req.body.mimeType || 'image/jpeg').toLowerCase(),
          chunks: new Array(totalChunks).fill(null),
          received: 0,
          totalChars: 0,
          updatedAt: Date.now()
        }
        chunkUploads.set(key, entry)
      }
      if (entry.totalChunks !== totalChunks) throw E.validation('分片总数不一致')
      if (entry.chunks[chunkIndex] === null) {
        entry.received += 1
        entry.totalChars += chunkBase64.length
      } else {
        entry.totalChars = entry.totalChars - entry.chunks[chunkIndex].length + chunkBase64.length
      }
      // Base64 长度约 4/3 倍字节数，提前拦截超 10MB 照片
      if (entry.totalChars > Math.ceil(config.maxPhotoBytes * 1.4)) {
        chunkUploads.delete(key)
        throw new AppError(413, 'FILE_TOO_LARGE', '单张照片不能超过 10MB')
      }
      entry.chunks[chunkIndex] = chunkBase64
      entry.updatedAt = Date.now()

      if (entry.received < totalChunks) {
        return ok(res, { uploadId, chunkIndex, received: entry.received, totalChunks, complete: false })
      }
      const joined = entry.chunks.join('')
      chunkUploads.delete(key)
      buffer = Buffer.from(joined, 'base64')
      if (!buffer.length) throw E.validation('分片合并解码为空')
      if (buffer.length > config.maxPhotoBytes) {
        throw new AppError(413, 'FILE_TOO_LARGE', '单张照片不能超过 10MB')
      }
      mimetype = entry.mimeType
    } else if (req.body && typeof req.body.fileBase64 === 'string') {
      const rawB64 = req.body.fileBase64.replace(/^data:[^;]+;base64,/, '').trim()
      if (!rawB64) throw E.validation('缺少 fileBase64')
      buffer = Buffer.from(rawB64, 'base64')
      if (!buffer.length) throw E.validation('fileBase64 解码为空')
      if (buffer.length > config.maxPhotoBytes) {
        throw new AppError(413, 'FILE_TOO_LARGE', '单张照片不能超过 10MB')
      }
      mimetype = String(req.body.mimeType || 'image/jpeg').toLowerCase()
    } else {
      throw E.validation('缺少 file 或 fileBase64')
    }

    if (!/^image\/(jpeg|png|webp|heic)$/.test(mimetype)) {
      throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '仅支持 JPEG/PNG/WebP/HEIC 图片')
    }
    const attachmentId = uuidv7()
    const sha = crypto.createHash('sha256').update(buffer).digest()
    const objectKey = `${req.user.tenantId}/${attachmentId}`
    await storage.putObject(objectKey, buffer, mimetype)
    let r
    try {
      r = await db.query(
        `INSERT INTO evidence_attachment (attachment_id, tenant_id, store_id, object_key, content_sha256, byte_length, media_type, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING uploaded_at`,
        [attachmentId, req.user.tenantId, req.params.storeId, objectKey, sha, buffer.length, mimetype, req.user.userId])
    } catch (e) {
      await storage.deleteObject(objectKey)
      throw e
    }
    ok(res, { photoId: attachmentId, uploadedAt: r.rows[0].uploaded_at.toISOString(), capturedAt: null, sha256: sha.toString('hex') })
  }))

  app.get('/v1/evidence-photos/:photoId', wrap(async (req, res) => {
    const { photoId } = req.params
    if (!isUuid(photoId)) throw E.notFound('照片')
    const r = await db.query('SELECT tenant_id, object_key, media_type FROM evidence_attachment WHERE attachment_id = $1', [photoId])
    if (!r.rowCount) throw E.notFound('照片')
    const row = r.rows[0]
    if (!verifyPhotoSig(photoId, row.tenant_id, req.query.exp, req.query.sig)) {
      throw E.forbidden('照片签名无效或已过期')
    }
    if (storage.driver === 's3') {
      const signed = storage.getSignedReadUrl(photoId, row.tenant_id, row.object_key)
      res.set('Cache-Control', 'private, no-store')
      if (req.query.format === 'base64') {
        return ok(res, { mediaType: row.media_type, signedUrl: signed })
      }
      return res.redirect(302, signed)
    }
    const stream = storage.createReadStream(row.object_key)
    if (!stream) throw E.notFound('照片文件')
    if (req.query.format === 'base64') {
      const chunks = []
      await new Promise((resolve, reject) => {
        stream.on('data', (c) => chunks.push(c))
        stream.on('end', resolve)
        stream.on('error', reject)
      })
      const buf = Buffer.concat(chunks)
      res.set('Cache-Control', 'private, max-age=300')
      return ok(res, { mediaType: row.media_type, base64: buf.toString('base64') })
    }
    res.set('Content-Type', row.media_type)
    res.set('Cache-Control', 'private, max-age=300')
    stream.pipe(res)
  }))

  // ---- WorkRecord & Approvals ----
  app.post('/v1/work-records', auth, wrap(async (req, res) => {
    const r = await wr.createWorkRecord(ctxOf(req), req.body)
    if (r.replayed) res.set('Idempotent-Replayed', 'true')
    res.status(r.status).json(r.body)
  }))
  app.get('/v1/work-records', auth, wrap(async (req, res) => ok(res, await wr.listWorkRecords(ctxOf(req), req.query))))
  app.get('/v1/work-records/:id', auth, wrap(async (req, res) => ok(res, await wr.getWorkRecord(ctxOf(req), req.params.id))))
  app.post('/v1/work-records/:id/recalculate-pending', auth, wrap(async (req, res) => {
    ok(res, await wr.recalculatePending(ctxOf(req), req.params.id, req.body))
  }))
  app.post('/v1/work-records/:id/corrections', auth, wrap(async (req, res) => {
    ok(res, await wr.createCorrectionRequest(ctxOf(req), req.params.id, req.body), 201)
  }))
  app.post('/v1/work-records/:id/reworks', auth, wrap(async (req, res) => {
    ok(res, await reworkService.createRework(ctxOf(req), req.params.id, req.body), 201)
  }))

  app.get('/v1/reworks', auth, wrap(async (req, res) => ok(res, await reworkService.listReworks(ctxOf(req), req.query))))
  app.post('/v1/reworks/:reworkId/verify', auth, wrap(async (req, res) => ok(res, await reworkService.verifyRework(ctxOf(req), req.params.reworkId, req.body))))

  // ---- Monthly Manifest & 4S Settlement（PRD 第10–12章）----
  app.get('/v1/stores/:storeId/manifests', auth, wrap(async (req, res) => ok(res, await manifestService.listManifests(ctxOf(req), req.params.storeId))))
  app.get('/v1/stores/:storeId/manifests/:workMonth/preview', auth, wrap(async (req, res) => ok(res, await manifestService.previewManifest(ctxOf(req), req.params.storeId, req.params.workMonth))))
  app.get('/v1/stores/:storeId/manifests/:workMonth', auth, wrap(async (req, res) => ok(res, await manifestService.getManifest(ctxOf(req), req.params.storeId, req.params.workMonth))))
  app.post('/v1/stores/:storeId/manifests/:workMonth/publish', auth, wrap(async (req, res) => ok(res, await manifestService.publishManifest(ctxOf(req), req.params.storeId, req.params.workMonth, req.body), 201)))
  app.post('/v1/stores/:storeId/manifests/:workMonth/close', auth, wrap(async (req, res) => ok(res, await manifestService.closeManifest(ctxOf(req), req.params.storeId, req.params.workMonth, req.body))))
  app.post('/v1/stores/:storeId/manifests/:workMonth/reopen', auth, wrap(async (req, res) => ok(res, await manifestService.reopenManifest(ctxOf(req), req.params.storeId, req.params.workMonth, req.body))))

  app.get('/v1/stores/:storeId/settlements', auth, wrap(async (req, res) => ok(res, await settlementService.listSettlements(ctxOf(req), req.params.storeId, req.query))))
  app.post('/v1/stores/:storeId/settlements', auth, wrap(async (req, res) => ok(res, await settlementService.createSettlement(ctxOf(req), req.params.storeId, req.body), 201)))

  // ---- Reconciliation Engine & G6 Snapshots（PRD 第13–15章 + G5/G6）----
  app.get('/v1/stores/:storeId/reconciliations', auth, wrap(async (req, res) => ok(res, await reconciliationService.listScopes(ctxOf(req), req.params.storeId))))
  app.post('/v1/stores/:storeId/reconciliations', auth, wrap(async (req, res) => ok(res, await reconciliationService.createScope(ctxOf(req), req.params.storeId, req.body), 201)))
  app.post('/v1/stores/:storeId/reconciliations/convert-to-interval', auth, wrap(async (req, res) => ok(res, await reconciliationService.convertMonthsToInterval(ctxOf(req), req.params.storeId, req.body), 201)))
  app.get('/v1/stores/:storeId/reconciliations/:scopeId', auth, wrap(async (req, res) => ok(res, await reconciliationService.getScope(ctxOf(req), req.params.storeId, req.params.scopeId))))
  app.post('/v1/stores/:storeId/reconciliations/:scopeId/discrepancies', auth, wrap(async (req, res) => ok(res, await reconciliationService.addDiscrepancyLeaf(ctxOf(req), req.params.storeId, req.params.scopeId, req.body), 201)))
  app.post('/v1/stores/:storeId/reconciliations/:scopeId/publish', auth, wrap(async (req, res) => ok(res, await reconciliationService.publishSnapshot(ctxOf(req), req.params.storeId, req.params.scopeId, req.body), 201)))
  app.get('/v1/stores/:storeId/reconciliations/:scopeId/verify-chain', auth, wrap(async (req, res) => ok(res, await reconciliationService.verifySnapshotChain(ctxOf(req), req.params.storeId, req.params.scopeId))))
  app.post('/v1/stores/:storeId/reconciliations/:scopeId/split', auth, wrap(async (req, res) => ok(res, await reconciliationService.splitIntervalToMonths(ctxOf(req), req.params.storeId, req.params.scopeId, req.body), 201)))
  app.post('/v1/stores/:storeId/reconciliations/:scopeId/pools/migrate', auth, wrap(async (req, res) => ok(res, await reconciliationService.migrateBalancePool(ctxOf(req), req.params.storeId, req.params.scopeId, req.body), 201)))

  // ---- Stage 4: Auditable PII-Masked Exports & Outbox Ops ----
  app.get('/v1/stores/:storeId/exports', auth, wrap(async (req, res) => ok(res, await exportService.listExports(ctxOf(req), req.params.storeId))))
  app.post('/v1/stores/:storeId/exports', auth, wrap(async (req, res) => ok(res, await exportService.createExport(ctxOf(req), req.params.storeId, req.body), 201)))
  app.get('/v1/ops/outbox', auth, wrap(async (req, res) => ok(res, await outboxWorker.listOutboxStatus(ctxOf(req), req.query))))
  app.post('/v1/ops/outbox/retry-failed', auth, wrap(async (req, res) => ok(res, await outboxWorker.retryFailedOutbox(ctxOf(req)))))
  app.get('/v1/platform/usage', auth, wrap(async (req, res) => ok(res, await platformService.getPlatformUsage(ctxOf(req)))))
  app.get('/v1/platform/onboarding-codes', auth, wrap(async (req, res) => ok(res, await platformService.listOnboardingCodes(ctxOf(req)))))
  app.post('/v1/platform/onboarding-codes', auth, wrap(async (req, res) => ok(res, await platformService.createOnboardingCode(ctxOf(req), req.body), 201)))
  app.post('/v1/platform/onboarding-codes/:onboardingId/revoke', auth, wrap(async (req, res) => ok(res, await platformService.revokeOnboardingCode(ctxOf(req), req.params.onboardingId))))

  app.get('/v1/approvals', auth, wrap(async (req, res) => ok(res, await wr.listApprovals(ctxOf(req), req.query))))
  app.post('/v1/approvals/:approvalId/decide', auth, wrap(async (req, res) => {
    ok(res, await wr.decideApproval(ctxOf(req), req.params.approvalId, req.body))
  }))

  app.use((_req, _res, next) => next(E.notFound('接口')))
  app.use(errorHandler)
  return app
}

module.exports = { createApp }
