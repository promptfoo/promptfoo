import { ClientSecretCredential, DefaultAzureCredential } from '@azure/identity';
import { BlobClient, StorageSharedKeyCredential } from '@azure/storage-blob';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { parseAzureBlobUri, readAzureBlobText } from '../../src/util/azureBlob';
import { readStandaloneTestsFile } from '../../src/util/testCaseReader';

vi.mock('../../src/telemetry');
const uri = 'az://account/container/tests.json';
const sas = '?sp=r&sig=test-token';
const connection =
  'DefaultEndpointsProtocol=https;AccountName=account;AccountKey=a2V5;EndpointSuffix=core.windows.net';
const clients: BlobClient[] = [];
beforeEach(() => {
  clients.length = 0;
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', undefined);
  vi.stubEnv('AZURE_TOKEN_CREDENTIALS', undefined);
  vi.spyOn(BlobClient.prototype, 'downloadToBuffer').mockImplementation(async function (
    this: BlobClient,
  ) {
    clients.push(this);
    return Buffer.from('[{"vars":{"name":"José"}}]');
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('loads a UTF-8 test set using URI credentials ahead of a conflicting connection string', async () => {
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', connection.replace('Name=account', 'Name=other'));
  const rows = await readStandaloneTestsFile(
    'az://account/container//folder//test%20set.json' + sas,
  );
  expect(rows).toMatchObject([{ vars: { name: 'José' } }]);
  const url = new URL(clients[0].url);
  expect(url.origin).toBe('https://account.blob.core.windows.net');
  expect(url.pathname).toBe('/container//folder//test%20set.json');
  expect(url.searchParams.get('sig')).toBe('test-token');
  expect(url.searchParams.get('sp')).toBe('r');
});

it('passes a file-scoped service principal to Blob Storage', async () => {
  await cliState.withEnvFileOverrides(
    { AZURE_CLIENT_ID: 'client', AZURE_TENANT_ID: 'tenant', AZURE_CLIENT_SECRET: 'test' },
    () => readAzureBlobText(uri),
  );
  expect(clients[0].credential).toBeInstanceOf(ClientSecretCredential);
});

it('chooses a matching connection string before the default identity', async () => {
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', connection);
  await readAzureBlobText(uri);
  expect(clients[0].credential).toBeInstanceOf(StorageSharedKeyCredential);
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', undefined);
  await readAzureBlobText(uri);
  expect(clients[1].credential).toBeInstanceOf(DefaultAzureCredential);
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', 'UseDevelopmentStorage=true');
  await readAzureBlobText('az://devstoreaccount1/container/tests.json');
  expect(clients[2].url).toBe('http://127.0.0.1:10000/devstoreaccount1/container/tests.json');
});

it('refuses a conflicting account or unsigned query before download', async () => {
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', connection.replace('Name=account', 'Name=other'));
  await expect(readAzureBlobText(uri)).rejects.toThrow(/account "other".*targets "account"/);
  await expect(readAzureBlobText(uri + '?snapshot=2026')).rejects.toThrow(/sig parameter/);
  expect(clients).toHaveLength(0);
});

it.each([
  ['az://account/container', 'blob path is missing'],
  ['az://account//file', 'container name is missing'],
  ['az:///container/file', 'account is missing'],
  ['https://account/container/file', 'az:// scheme'],
  ['az://account/container/%zz', 'percent-encoding'],
])('redacts malformed URI %s while retaining the fragment and cause', (path, cause) => {
  const input = path + sas + '#preview';
  expect(() => parseAzureBlobUri(input)).toThrow(path + '?<redacted>#preview');
  expect(() => parseAzureBlobUri(input)).toThrow(cause);
});

it('redacts the signature from both the input and echoed SDK URL', async () => {
  vi.mocked(BlobClient.prototype.downloadToBuffer).mockRejectedValueOnce(
    new Error(
      'download failed for https://account.blob.core.windows.net/container/tests.json' + sas,
    ),
  );
  const error = await readAzureBlobText(uri + sas).catch((e: Error) => e.message);
  expect(error).toContain(uri + '?<redacted>');
  expect(error).toContain(
    'download failed for https://account.blob.core.windows.net/container/tests.json?<redacted>',
  );
  expect(error).not.toContain('test-token');
});
