export default function parseFixtureResponse(result, content) {
  const structured = result?.structuredContent;
  if (structured && typeof structured === 'object') {
    return JSON.stringify(structured);
  }
  return content;
}
