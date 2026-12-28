module.exports = (_output, context) => {
  const items = context.providerResponse?.raw?.output;
  const calls = Array.isArray(items) ? items.filter((item) => item?.type === 'mcp_call') : [];
  return (
    calls.length > 0 &&
    calls.every(
      (call) =>
        call.name === 'ask_wiki_question' &&
        typeof call.output === 'string' &&
        call.error == null &&
        (call.status == null || call.status === 'completed'),
    )
  );
};
