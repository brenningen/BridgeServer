// src/middleware/response.js
// Attaches helper methods to res for sending consistent API envelopes.

let requestCounter = 0;

function generateRequestId() {
  requestCounter += 1;
  return `req_${requestCounter}`;
}

function responseMiddleware(req, res, next) {
  const requestId = generateRequestId();
  req.requestId = requestId;

  res.sendData = function sendData(data, statusCode = 200) {
    return res.status(statusCode).json({
      data,
      meta: { requestId }
    });
  };

  res.sendError = function sendError(code, message, details = undefined, statusCode = 400) {
    const error = { code, message };
    if (details !== undefined) error.details = details;
    return res.status(statusCode).json({
      error,
      meta: { requestId }
    });
  };

  next();
}

module.exports = responseMiddleware;
