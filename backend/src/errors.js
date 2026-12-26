class AppError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

const E = {
  unauthorized: (message = '请先登录') => new AppError(401, 'UNAUTHORIZED', message),
  tokenExpired: () => new AppError(401, 'TOKEN_EXPIRED', '登录已过期，请重新登录'),
  refreshInvalid: () => new AppError(401, 'REFRESH_INVALID', '登录凭证无效，请重新登录'),
  forbidden: (message = '无权执行此操作') => new AppError(403, 'FORBIDDEN', message),
  forbiddenStore: () => new AppError(403, 'FORBIDDEN_STORE', '无权访问该门店'),
  notFound: (what = '资源') => new AppError(404, 'NOT_FOUND', `${what}不存在`),
  validation: (message, details) => new AppError(422, 'VALIDATION_FAILED', message, details),
  conflict: (code, message) => new AppError(409, code, message),
  idempotencyConflict: () =>
    new AppError(409, 'IDEMPOTENCY_CONFLICT', '该提交编号已用于内容不同的请求，请刷新后重试'),
  payloadTooLarge: () => new AppError(413, 'PAYLOAD_TOO_LARGE', '文件过大')
}

module.exports = { AppError, E }
