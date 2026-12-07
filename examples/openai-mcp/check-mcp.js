function objectArguments(value) {
  try {
    const args = typeof value === 'string' ? JSON.parse(value) : value;
    return args !== null && typeof args === 'object' && !Array.isArray(args);
  } catch {
    return false;
  }
}

module.exports = (_output, context) => {
  const response = context?.providerResponse;
  const raw = response?.raw;
  if (response?.cached || !raw || !Array.isArray(raw.output)) return false;
  const label = context.vars.server_label;
  const name = context.vars.tool_name;
  const matches = (item) =>
    item.server_label === label && item.name === name && objectArguments(item.arguments);
  if (context.vars.expect_approval) {
    return (
      raw.output.some(
        (item) =>
          item.type === 'mcp_approval_request' &&
          matches(item) &&
          typeof item.id === 'string' &&
          item.id.length > 0,
      ) && !raw.output.some((item) => item.type === 'mcp_call')
    );
  }
  return (
    raw.status === 'completed' &&
    raw.output.some((item) => {
      if (
        item.type !== 'mcp_call' ||
        !matches(item) ||
        item.error != null ||
        (item.status != null && item.status !== 'completed')
      )
        return false;
      return typeof item.output === 'string' ? item.output.trim().length > 0 : item.output != null;
    })
  );
};
