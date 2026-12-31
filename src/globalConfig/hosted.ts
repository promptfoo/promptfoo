// Only this origin supports browser handoff. Never derive it from eval or provider settings.
export const HOSTED_ORIGIN = 'https://promptfoo.openai.com';

export function isHostedOrigin(url: string) {
  return URL.parse(url)?.origin === HOSTED_ORIGIN;
}
