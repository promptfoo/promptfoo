export default function hasOutput(output) {
  return typeof output === 'string' && output.trim().length > 0;
}
