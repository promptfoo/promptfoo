import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { feedbackCommand } from '../src/commands/feedback';
import { gatherFeedback } from '../src/feedback';
import { setUserEmail } from '../src/globalConfig/accounts';
import { writeGlobalConfig } from '../src/globalConfig/globalConfig';
import { setLogCallback } from '../src/logger';
import * as http from '../src/util/fetch/index';
import * as cli from '../src/util/readline';

const originalExitCode = process.exitCode;
const messages: string[] = [];
beforeEach(() => {
  writeGlobalConfig({ id: 'local' });
  messages.length = 0;
  setLogCallback((message) => messages.push(message));
  vi.spyOn(http, 'fetchWithProxy').mockResolvedValue(new Response());
  vi.spyOn(cli, 'promptUser').mockRejectedValue(new Error('unexpected prompt'));
});
afterEach(() => {
  process.exitCode = originalExitCode;
  setLogCallback(null);
  vi.restoreAllMocks();
});

function sent() {
  return vi.mocked(http.fetchWithProxy).mock.calls.map(([url, options]) => {
    expect(url).toBe('https://api.promptfoo.dev/api/feedback');
    expect(options?.method).toBe('POST');
    expect(new Headers(options?.headers).get('content-type')).toBe('application/json');
    return JSON.parse(String(options?.body));
  });
}

it('sends a direct message without attaching a saved email or prompting', async () => {
  setUserEmail('private@example.org');
  await gatherFeedback('direct');
  expect(sent()).toEqual([{ message: 'direct' }]);
  expect(cli.promptUser).not.toHaveBeenCalled();
  expect(messages.join()).toContain('Feedback sent');
});

it('attaches the saved email only during interactive feedback', async () => {
  setUserEmail('stored@example.org');
  vi.mocked(cli.promptUser).mockResolvedValueOnce('interactive');
  await gatherFeedback();
  expect(sent()).toEqual([{ message: 'interactive\n\nContact: stored@example.org' }]);
});

it.each([
  ['  contact@example.org ', 'feedback\n\nContact: contact@example.org'],
  ['  ', 'feedback'],
])('trims optional contact information %j', async (address, message) => {
  vi.mocked(cli.promptUser).mockResolvedValueOnce('feedback').mockResolvedValueOnce(address);
  await gatherFeedback();
  expect(sent()).toEqual([{ message }]);
});

it('sends nothing for blank input or a failed prompt', async () => {
  await gatherFeedback('   ');
  vi.mocked(cli.promptUser).mockResolvedValueOnce('   ');
  await gatherFeedback();
  await gatherFeedback();
  expect(messages.join()).toContain('Error gathering feedback');
  expect(sent()).toEqual([]);
});

it('reports rejected and unreachable submissions without a success notice', async () => {
  vi.mocked(http.fetchWithProxy)
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockRejectedValueOnce(new Error('offline'));
  await gatherFeedback('first');
  expect(messages.join()).toContain('Failed to send');
  await gatherFeedback('second');
  expect(messages.join()).toContain('Network error');
  expect(messages.join()).not.toContain('Feedback sent');
});

it('reports prompt failure before the feedback command finishes without sending', async () => {
  process.exitCode = 0;
  const program = new Command();
  feedbackCommand(program);
  program.hook('postAction', () => {
    expect(messages.join()).toContain('Error gathering feedback');
  });
  await program.parseAsync(['feedback'], { from: 'user' });
  expect(process.exitCode).toBe(1);
  expect(sent()).toEqual([]);
});
