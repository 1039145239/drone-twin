class AppError extends Error {
  constructor(message, statusCode = 400, { code, field, issues } = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.field = field;
    this.issues = issues;
  }
}

function errorResponse(error, requestId) {
  // Older domain modules already identify public business errors with statusCode.
  const status = error?.statusCode;
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return { status, body: { error: error.message, code: error.code, field: error.field, issues: error.issues } };
  }
  return {
    status: Number.isInteger(status) && status >= 500 && status <= 599 ? status : 500,
    body: { error: '服务器内部错误', code: 'INTERNAL_ERROR', requestId },
  };
}

module.exports = { AppError, errorResponse };
