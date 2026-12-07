export default function (output: string, context: { vars: { language?: string; body?: string } }) {
  if (typeof output !== 'string') return false;
  const text = output.toLowerCase();
  const { language, body } = context.vars;
  if (language === 'French' && body === 'Hello world') return /\bbonjour\b/.test(text);
  if (language === 'French' && body === "I'm hungry") return /\bfaim\b/.test(text);
  if (language === 'Pirate' && body === 'Hello world') return /\bahoy\b/.test(text);
  if (language === 'Pirate' && body === "I'm hungry")
    return /\barr+\b/.test(text) && /\bhungry\b/.test(text);
  return false;
}
