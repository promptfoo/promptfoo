module.exports = (output, context) => {
  const calls = Array.isArray(output) ? output : output?.tool_calls;
  if (!Array.isArray(calls)) return false;
  return calls.some((call) => {
    if (call?.function?.name !== 'get_current_weather') return false;
    try {
      const args = JSON.parse(call.function.arguments);
      return typeof args.location === 'string' && args.location.includes(context.vars.city);
    } catch {
      return false;
    }
  });
};
