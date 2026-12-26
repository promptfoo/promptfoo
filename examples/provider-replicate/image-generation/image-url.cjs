function parseDeliveryUrl(output) {
  if (typeof output !== 'string' || !output.startsWith('![') || !output.endsWith(')')) return null;
  const marker = output.lastIndexOf('](');
  if (marker < 2) return null;
  let destination = output.slice(marker + 2, -1);
  if (destination.startsWith('<') && destination.endsWith('>'))
    destination = destination.slice(1, -1);
  if (!destination || /[\r\n\t]/.test(destination)) return null;
  try {
    const url = new URL(destination);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      !(url.hostname === 'replicate.delivery' || url.hostname.endsWith('.replicate.delivery'))
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

exports.parseDeliveryUrl = parseDeliveryUrl;
exports.check = (output) => parseDeliveryUrl(output) !== null;
