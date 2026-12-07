module.exports = function responseMessage(response) {
  const text = response?.output_text;
  if (typeof text !== 'string') {
    throw new TypeError('Missing response text');
  }
  return { type: 'message', message: text };
};
