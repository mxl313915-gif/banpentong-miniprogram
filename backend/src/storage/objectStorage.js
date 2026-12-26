// 私有对象存储适配器（架构文档 §5：支持 local 开发落盘 与 s3 生产私有桶 [兼容腾讯云 COS / 阿里云 OSS / MinIO / AWS S3]）
// 零第三方 SDK 依赖，纯 Node.js crypto 实现标准 AWS Signature Version 4（PUT / DELETE / Query-String Presigned GET）。
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const defaultConfig = require('../config')
const { signPhotoUrl } = require('../util/signUrl')

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data, 'utf8').digest()

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

function encodeObjectPath(key) {
  return String(key).split('/').map(encodeRfc3986).join('/')
}

function formatAmzDate(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return { amzDate: iso, dateStamp: iso.slice(0, 8) }
}

function signingKey(secretAccessKey, dateStamp, region, service = 's3') {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, service)
  return hmac(kService, 'aws4_request')
}

function resolveS3Target(s3Cfg, objectKey) {
  const base = new URL(s3Cfg.endpoint)
  const encodedKey = encodeObjectPath(objectKey)
  if (s3Cfg.pathStyle) {
    const basePath = base.pathname.replace(/\/+$/, '')
    const canonicalUri = `${basePath}/${encodeRfc3986(s3Cfg.bucket)}/${encodedKey}`
    return { host: base.host, url: `${base.origin}${canonicalUri}`, canonicalUri }
  }
  const host = `${s3Cfg.bucket}.${base.host}`
  const canonicalUri = `/${encodedKey}`
  return { host, url: `${base.protocol}//${host}${canonicalUri}`, canonicalUri }
}

function buildSigV4Headers(s3Cfg, method, objectKey, payloadHash, contentType, now = new Date()) {
  const { host, url, canonicalUri } = resolveS3Target(s3Cfg, objectKey)
  const { amzDate, dateStamp } = formatAmzDate(now)
  const headers = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  }
  if (contentType) headers['content-type'] = contentType

  const sortedKeys = Object.keys(headers).sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join('')
  const signedHeaders = sortedKeys.join(';')
  const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${dateStamp}/${s3Cfg.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const signature = crypto.createHmac('sha256', signingKey(s3Cfg.secretAccessKey, dateStamp, s3Cfg.region)).update(stringToSign, 'utf8').digest('hex')

  const reqHeaders = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${s3Cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  }
  if (contentType) reqHeaders['content-type'] = contentType
  return { url, headers: reqHeaders }
}

function buildPresignedGetUrl(s3Cfg, objectKey, ttlSeconds = 900, now = new Date()) {
  const { host, url, canonicalUri } = resolveS3Target(s3Cfg, objectKey)
  const { amzDate, dateStamp } = formatAmzDate(now)
  const scope = `${dateStamp}/${s3Cfg.region}/s3/aws4_request`
  const expires = Math.max(60, Math.min(3600, Math.floor(Number(ttlSeconds) || s3Cfg.signedUrlTtlSeconds || 900)))
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${s3Cfg.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host'
  }
  const canonicalQuery = Object.keys(params).sort().map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(params[k])}`).join('&')
  const canonicalRequest = ['GET', canonicalUri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const signature = crypto.createHmac('sha256', signingKey(s3Cfg.secretAccessKey, dateStamp, s3Cfg.region)).update(stringToSign, 'utf8').digest('hex')
  return `${url}?${canonicalQuery}&X-Amz-Signature=${signature}`
}

function createObjectStorage(cfg = defaultConfig) {
  const driver = cfg.storageDriver || 'local'

  if (driver === 's3') {
    const s3 = cfg.s3
    return {
      driver: 's3',
      async putObject(objectKey, buffer, contentType) {
        const payloadHash = sha256Hex(buffer)
        const { url, headers } = buildSigV4Headers(s3, 'PUT', objectKey, payloadHash, contentType)
        const res = await fetch(url, { method: 'PUT', headers, body: buffer })
        if (!res.ok) {
          const txt = await res.text().catch(() => '')
          throw new Error(`对象存储上传失败 HTTP ${res.status}: ${txt.slice(0, 200)}`)
        }
        return { etag: res.headers.get('etag') || null, sha256: payloadHash }
      },
      async deleteObject(objectKey) {
        const { url, headers } = buildSigV4Headers(s3, 'DELETE', objectKey, sha256Hex(''))
        await fetch(url, { method: 'DELETE', headers }).catch(() => {})
      },
      getSignedReadUrl(_photoId, _tenantId, objectKey, ttlSeconds) {
        return buildPresignedGetUrl(s3, objectKey, ttlSeconds || s3.signedUrlTtlSeconds)
      },
      createReadStream() {
        return null // S3 模式直接发放短时预签名直链，不经应用服务器代理大流量
      }
    }
  }

  const uploadDir = cfg.uploadDir
  return {
    driver: 'local',
    async putObject(objectKey, buffer) {
      const file = path.join(uploadDir, objectKey)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, buffer)
      return { etag: null, sha256: sha256Hex(buffer) }
    },
    async deleteObject(objectKey) {
      fs.rmSync(path.join(uploadDir, objectKey), { force: true })
    },
    getSignedReadUrl(photoId, tenantId, _objectKey, ttlSeconds = 900) {
      return signPhotoUrl(photoId, tenantId, ttlSeconds)
    },
    createReadStream(objectKey) {
      const file = path.join(uploadDir, objectKey)
      if (!fs.existsSync(file)) return null
      return fs.createReadStream(file)
    }
  }
}

module.exports = {
  createObjectStorage,
  buildSigV4Headers,
  buildPresignedGetUrl
}
