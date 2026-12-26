const { AppError } = require('../errors')

function errorHandler(err, _req, res, _next) {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, code: 'BAD_JSON', message: '请求体不是合法 JSON' })
  }
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ success: false, code: 'PAYLOAD_TOO_LARGE', message: '文件过大' })
  }
  if (err instanceof AppError) {
    return res.status(err.status).json({ success: false, code: err.code, message: err.message, details: err.details })
  }
  console.error(err) // 不向客户端泄露内部细节（含 SQL 错误）
  res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: '服务器开小差了，请稍后重试' })
}

module.exports = { errorHandler }
