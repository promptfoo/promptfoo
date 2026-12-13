import { ellipsize } from '../util/text';

export function sanitizePromptForOutput(prompt: string): string {
  return prompt
    .replace(/\r?\n|\r/g, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')');
}

export function formatImageOutput(prompt: string, url: string): string {
  return `![${ellipsize(sanitizePromptForOutput(prompt), 50)}](${url})`;
}

export function formatVideoLabel(prompt: string, maxLength = 50): string {
  return `[Video: ${ellipsize(sanitizePromptForOutput(prompt), maxLength)}]`;
}
