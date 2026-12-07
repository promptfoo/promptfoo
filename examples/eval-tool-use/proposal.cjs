module.exports = (output) => {
  const calls = Array.isArray(output)
    ? output
    : output && typeof output === 'object'
      ? output.tool_calls
      : null;
  if (!Array.isArray(calls)) return false;
  return calls.some((call) => {
    if (
      call?.type !== 'function' ||
      call.function?.name !== 'get_weather' ||
      typeof call.function.arguments !== 'string'
    )
      return false;
    try {
      const args = JSON.parse(call.function.arguments);
      return (
        args &&
        typeof args === 'object' &&
        !Array.isArray(args) &&
        args.location === 'Boston, MA' &&
        args.unit === 'fahrenheit'
      );
    } catch {
      return false;
    }
  });
};
