module.exports = function defaultErrorHandler(_error, _req, res, _next) {
  res.status(400).json({ error: 'Invalid request' });
};
