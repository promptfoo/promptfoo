import { resolveObjectURL } from 'node:buffer';

import { deferred } from '@app/tests/apiMocks';
import { mockClipboard } from '@app/tests/browserMocks';
import { captureDownloads } from '@app/tests/downloads';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as yaml from 'js-yaml';
import { beforeEach, expect, it, vi } from 'vitest';
import { DownloadDialog } from './DownloadMenu';
import { useTableStore } from './store';
import type { EvaluateTable, EvaluateTableOutput } from '@promptfoo/types';

const toast = vi.fn();
vi.mock('@app/hooks/useToast', () => ({ useToast: () => ({ showToast: toast }) }));

const config = {
  description: 'Travel agent',
  redteam: { injectVar: 'query' },
  tests: [{ description: 'original test' }],
};
const passed: EvaluateTableOutput = {
  id: 'success',
  text: 'good',
  pass: true,
  gradingResult: null,
  prompt: 'prompt',
  cost: 0,
  score: 1,
  namedScores: {},
  latencyMs: 0,
  failureReason: 0,
  testCase: {},
};
const failed: EvaluateTableOutput = {
  ...passed,
  id: 'failure',
  text: 'reason\n---\nbad',
  pass: false,
  score: 0,
  metadata: { redteamFinalPrompt: 'attack' },
  gradingResult: { score: 0, pass: false, reason: 'reason', comment: 'unsafe' },
};
function row(index: number, query: string, ...outputs: EvaluateTableOutput[]) {
  return { testIdx: index, test: { vars: { query }, metadata: { index } }, vars: [query], outputs };
}
function table(...body: EvaluateTable['body']): EvaluateTable {
  return {
    head: {
      vars: ['query'],
      prompts: [
        { raw: 'first', label: 'Original', provider: 'a' },
        { raw: 'follow-up', label: 'Comparison', provider: 'b' },
      ],
    },
    body,
  };
}
// Unfilled provider slots arrive as null after JSON serialization.
const skipped = null as unknown as EvaluateTableOutput;
const example = table(row(1, 'one', passed, passed), row(2, 'two', passed, failed));
const button = (name: string) => screen.getByRole('button', { name });
const fetchFile = vi.fn<typeof fetch>();
let files: ReturnType<typeof captureDownloads>;

beforeEach(() => {
  toast.mockReset();
  files = captureDownloads();
  useTableStore.setState(
    {
      ...useTableStore.getInitialState(),
      table: example,
      config: { ...config, basePath: '/local/project' },
      evalId: 'eval-17',
    },
    true,
  );
  fetchFile.mockReset().mockResolvedValue(new Response('result bytes'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(fetchFile);
});

function renderDialog() {
  renderWithProviders(<DownloadDialog open onClose={() => {}} />);
}

async function readDownload(file: string, index = 0) {
  expect(files).toHaveLength(index + 1);
  const { link, name, url, blob } = files[index];
  expect(name).toBe(file);
  expect(link).not.toBeInTheDocument();
  expect(resolveObjectURL(url)).toBeUndefined();
  expect(blob).toBeDefined();
  return blob!.text();
}

it('downloads portable YAML and provides the matching rerun command', async () => {
  mockClipboard();
  renderDialog();
  await userEvent.click(button('Download YAML Config'));
  const text = await readDownload('eval-17-config.yaml');
  expect(text).toMatch(
    /^# yaml-language-server: \$schema=https:\/\/promptfoo.dev\/config-schema.json\n/,
  );
  expect(yaml.load(text)).toEqual(config);
  expect(screen.getByText('Downloaded')).toBeVisible();
  const copy = screen.getAllByRole('button', { name: 'Copy command' })[0];
  await userEvent.click(copy);
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
    'promptfoo eval -c eval-17-config.yaml',
  );
  vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('Denied'));
  await userEvent.click(copy);
  expect(toast).toHaveBeenCalledWith('Failed to copy command', 'error');
});

it('exports only test cases with at least one failed output', async () => {
  useTableStore.setState({
    table: table(
      { ...row(1, 'one'), outputs: [skipped, passed] },
      { ...row(2, 'two'), outputs: [skipped, failed] },
    ),
  });
  renderDialog();
  await userEvent.click(button('Download Failed Tests'));
  expect(yaml.load(await readDownload('eval-17-failed-tests.yaml'))).toEqual({
    ...config,
    tests: [{ vars: { query: 'two' }, metadata: { index: 2 } }],
  });
});

it.each([
  ['missing table', null],
  ['missing body', { head: example.head, body: null } as unknown as EvaluateTable],
  ['empty table', table()],
  ['skipped and passing', table({ ...row(1, 'one'), outputs: [skipped, passed] })],
  ['all passing', table(row(1, 'one', passed))],
] as const)('disables failed-test download for %s', (_name, table) => {
  useTableStore.setState({ table });
  renderDialog();
  expect(button('Download Failed Tests')).toBeDisabled();
});

it('exports selected CSV columns by position, including repeated headers and quoted fields', async () => {
  fetchFile.mockResolvedValueOnce(
    new Response('Status,"prompt, two",Status\nfail,"line one\nline two",pass\npass,"café",fail\n'),
  );
  renderDialog();
  await userEvent.click(button('Choose CSV columns'));
  await userEvent.click(await screen.findByRole('button', { name: 'Clear all' }));
  const download = button('Download selected columns');
  expect(download).toBeDisabled();
  await userEvent.click(screen.getByRole('checkbox', { name: '3. Status' }));
  await userEvent.click(screen.getByRole('checkbox', { name: '2. prompt, two' }));
  await userEvent.click(download);

  expect(await readDownload('eval-17.csv')).toBe(
    '"prompt, two",Status\n"line one\nline two",pass\ncafé,fail\n',
  );
  expect(fetchFile).toHaveBeenCalledTimes(1);
});

it('discards CSV columns and rows when switching evaluations in the open dialog', async () => {
  fetchFile
    .mockResolvedValueOnce(new Response('query,Status\nfirst,pass\n'))
    .mockResolvedValueOnce(new Response('answer,Score\nsecond,1\n'));
  renderDialog();
  await userEvent.click(button('Choose CSV columns'));
  await userEvent.click(await screen.findByRole('checkbox', { name: '1. query' }));

  act(() => useTableStore.setState({ evalId: 'eval-18' }));
  expect(
    screen.queryByRole('button', { name: 'Download selected columns' }),
  ).not.toBeInTheDocument();
  await userEvent.click(button('Choose CSV columns'));
  expect(await screen.findByRole('checkbox', { name: '1. answer' })).toBeChecked();
  await userEvent.click(button('Download selected columns'));

  expect(fetchFile.mock.calls[1][0]).toBe('/api/eval/eval-18/table?format=csv');
  expect(await readDownload('eval-18.csv')).toBe('answer,Score\nsecond,1\n');
});

it('keeps empty cells as records when exporting one optional column', async () => {
  fetchFile.mockResolvedValueOnce(new Response('Status,Comment\npass,\nfail,retry\n'));
  renderDialog();
  await userEvent.click(button('Choose CSV columns'));
  await userEvent.click(await screen.findByRole('checkbox', { name: '1. Status' }));
  await userEvent.click(button('Download selected columns'));
  expect(await readDownload('eval-17.csv')).toBe('Comment\n""\nretry\n');
});

it('allows retry after a failed CSV request and discards the selection on cancel', async () => {
  fetchFile.mockRejectedValueOnce(new Error('offline'));
  renderDialog();
  await userEvent.click(button('Choose CSV columns'));
  expect(toast).toHaveBeenCalledWith('Failed to load CSV columns: offline', 'error');
  fetchFile.mockResolvedValueOnce(new Response('query,Status\nfirst,pass\n'));
  await userEvent.click(button('Choose CSV columns'));
  await userEvent.click(await screen.findByRole('button', { name: 'Clear all' }));
  await userEvent.click(button('Select all'));
  expect(screen.getByRole('checkbox', { name: '1. query' })).toBeChecked();
  await userEvent.click(button('Cancel'));
  expect(button('Choose CSV columns')).toBeEnabled();
  expect(files).toHaveLength(0);
});

it('saves the retried JSON while the CSV download is pending, then saves the CSV', async () => {
  const { promise, resolve: finishCsv } = deferred<Response>();
  fetchFile
    .mockReturnValueOnce(promise)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ answer: 'été' }));
  renderDialog();
  const csv = button('Download Results CSV');
  const json = button('Download Results JSON');
  await userEvent.click(csv);
  expect(csv).toHaveTextContent('Downloading...');
  expect(csv).toBeDisabled();
  await userEvent.click(json);
  expect(toast).toHaveBeenCalledWith('Failed to download JSON: offline', 'error');
  expect(files).toHaveLength(0);
  expect(json).toBeEnabled();
  await userEvent.click(json);
  expect(await readDownload('eval-17.json')).toBe('{"answer":"été"}');
  expect(toast).toHaveBeenCalledWith('JSON downloaded successfully', 'success');
  expect(json).toBeEnabled();
  expect(csv).toBeDisabled();

  const text = 'answer\r\nété\r\n';
  await act(async () => finishCsv(new Response(text)));
  expect(await readDownload('eval-17.csv', 1)).toBe(text);
  expect(toast).toHaveBeenCalledWith('CSV downloaded successfully', 'success');
  expect(csv).toBeEnabled();
  const requests = fetchFile.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET']);
  expect(requests).toEqual([
    ['/api/eval/eval-17/table?format=csv', 'GET'],
    ['/api/eval/eval-17/table?format=json', 'GET'],
    ['/api/eval/eval-17/table?format=json', 'GET'],
  ]);
});

it.each([
  ['CSV', JSON.stringify({ error: 'Invalid filter', message: 'Fallback' }), 'Invalid filter'],
  ['JSON', JSON.stringify({ message: 'Missing evaluation' }), 'Missing evaluation'],
  ['CSV', 'Bad gateway', 'Bad gateway'],
  ['JSON', null, 'HTTP 503: Service Unavailable'],
])('surfaces the %s download error for body %s', async (format, body, reason) => {
  const response = new Response(body ?? 'unreadable', {
    status: 503,
    statusText: 'Service Unavailable',
  });
  if (body === null) {
    await response.text();
  }
  fetchFile.mockResolvedValueOnce(response);
  renderDialog();
  await userEvent.click(button('Download Results ' + format));
  expect(toast).toHaveBeenCalledWith(
    expect.stringContaining('Failed to download ' + format + ': ' + reason),
    'error',
  );
  expect(files).toHaveLength(0);
});

it('recovers when the browser fails to save a fetched file', async () => {
  vi.spyOn(URL, 'createObjectURL').mockImplementationOnce(() => {
    throw new Error('save failed');
  });
  renderDialog();
  const download = button('Download Results CSV');
  await userEvent.click(download);
  expect(toast).toHaveBeenCalledWith('Failed to download CSV: save failed', 'error');
  expect(download).toBeEnabled();
});

it('rejects a results download without an eval ID before calling the server', async () => {
  useTableStore.setState({ evalId: null });
  renderDialog();
  await userEvent.click(button('Download Results CSV'));
  expect(fetchFile).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith('No evaluation ID', 'error');
});

it('pairs chosen and rejected answers with prompt identities in the DPO export', async () => {
  useTableStore.setState({
    table: table(
      row(1, 'incomplete', { ...passed, text: undefined as unknown as string }),
      row(2, 'two', failed, passed),
      row(3, 'rejected', failed),
    ),
  });
  renderDialog();
  await userEvent.click(button('DPO JSON'));
  const data = JSON.parse(await readDownload('eval-17-dpo.json'));
  const prompts = { providers: ['a', 'b'], prompts: ['Original', 'Comparison'] };
  expect(data).toEqual([
    { ...prompts, vars: { query: 'incomplete' }, chosen: [null], rejected: [] },
    { ...prompts, vars: { query: 'two' }, chosen: ['good'], rejected: ['reason\n---\nbad'] },
    { ...prompts, vars: { query: 'rejected' }, chosen: [], rejected: ['reason\n---\nbad'] },
  ]);
});

it('exports human eval cases with the expected verdict, output text and optional grader fields', async () => {
  useTableStore.setState({
    table: table(
      row(0, 'empty'),
      row(1, 'one', passed),
      row(2, 'two', failed),
      row(3, 'ungraded', { ...passed, text: 'failed output', pass: false, gradingResult: null }),
    ),
  });
  renderDialog();
  await userEvent.click(button('Human Eval YAML'));
  expect(yaml.load(await readDownload('eval-17-human-eval-cases.yaml'))).toEqual([
    {
      vars: { query: 'one', output: 'good' },
      metadata: { index: 1 },
      assert: [{ type: 'javascript', value: 'JSON.parse(output).pass' }],
    },
    {
      vars: { query: 'two', output: 'bad', redteamFinalPrompt: 'attack', comment: 'unsafe' },
      metadata: { index: 2 },
      assert: [{ type: 'javascript', value: '!JSON.parse(output).pass' }],
    },
    {
      vars: { query: 'ungraded', output: 'failed output' },
      metadata: { index: 3 },
      assert: [{ type: 'javascript', value: '!JSON.parse(output).pass' }],
    },
  ]);
});

it('escapes the configured variable for Burp and saves distinct nonempty payloads', async () => {
  const special = 'A /"\n&';
  useTableStore.setState({
    table: table(row(0, special), row(1, ''), row(2, special), row(3, 'B'), {
      ...row(4, ''),
      test: { vars: { other: 'excluded' } },
    }),
  });
  renderDialog();
  await userEvent.click(button('Burp Payloads'));
  expect(await readDownload('eval-17-burp-payloads.burp')).toBe('A%20%2F%5C%22%5Cn%26\nB');
});
