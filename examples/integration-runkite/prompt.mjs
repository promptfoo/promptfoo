import { randomUUID } from 'node:crypto';

export default function ({ vars }) {
  if (!process.env.RUNKITE_AGENT_ID || typeof vars.question !== 'string') {
    throw new Error('Set RUNKITE_AGENT_ID and provide a text question');
  }

  return JSON.stringify({
    tool: process.env.RUNKITE_AGENT_ID,
    args: { message: '{{question}}', run_id: `promptfoo-${randomUUID()}` },
  });
}
