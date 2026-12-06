import fs from 'node:fs';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as yaml from 'js-yaml';
import { expect, it, onTestFinished, vi } from 'vitest';
import { validateFilePath } from '../../../../src/commands/mcp/lib/security';
import { registerGenerateDatasetTool } from '../../../../src/commands/mcp/tools/generateDataset';
import { createTempDir, removeTempDir } from '../../../util/utils';

vi.mock('../../../../src/testCase/synthesis', () => ({
  synthesizeFromTestSuite: async () => [{ topic: 'gardening' }],
}));

function createShortDirectory() {
  const root = createTempDir();
  onTestFinished(() => removeTempDir(root));
  const longDir = path.join(root, 'dataset destination');
  const shortDir = path.join(root, 'DATASE~1');
  fs.mkdirSync(longDir);
  // Exercise native path resolution on volumes where 8.3 name creation is disabled, too.
  if (!fs.existsSync(shortDir)) {
    fs.symlinkSync(longDir, shortDir, 'junction');
  }
  return { root, longDir, shortDir };
}

it.runIf(process.platform === 'win32')(
  'saves a dataset through a Windows short directory name',
  async () => {
    const { longDir, shortDir } = createShortDirectory();
    const outputPath = path.join(shortDir, 'cases.yaml');
    const server = new McpServer({ name: 'server', version: '1' });
    registerGenerateDatasetTool(server);
    const client = new Client({ name: 'client', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    onTestFinished(async () => {
      await client.close();
      await server.close();
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({
      name: 'generate_dataset',
      arguments: { prompt: 'Discuss {{topic}}', outputPath },
    });
    expect(result).toMatchObject({ isError: false });
    const [content] = result.content as { text: string }[];
    expect(JSON.parse(content.text).data.summary.outputPath).toBe(outputPath);
    expect(yaml.load(fs.readFileSync(path.join(longDir, 'cases.yaml'), 'utf8'))).toEqual({
      tests: [{ vars: { topic: 'gardening' } }],
    });
  },
);

it.runIf(process.platform === 'win32')(
  'checks the base directory against the expanded dataset path',
  () => {
    const { root, longDir, shortDir } = createShortDirectory();
    const outputPath = path.join(shortDir, 'cases.yaml');
    fs.writeFileSync(outputPath, '');
    const otherDir = path.join(root, 'other');
    fs.mkdirSync(otherDir);
    expect(validateFilePath(outputPath, longDir)).toBe(fs.realpathSync.native(outputPath));
    expect(() => validateFilePath(outputPath, otherDir)).toThrow(
      'Path must be within base directory',
    );
  },
);

it.runIf(process.platform === 'win32').each(['new', 'existing'])(
  'rejects %s dataset output in a resolved system directory',
  (state) => {
    const { shortDir } = createShortDirectory();
    const outputPath = path.join(shortDir, 'cases.yaml');
    const protectedDir = 'C:\\ProgramData\\promptfoo';
    const existing = state === 'existing';
    if (existing) {
      fs.writeFileSync(outputPath, '');
    }
    // Keep the fixtures in the temp directory while exercising both resolution branches.
    const realpath = vi
      .spyOn(fs.realpathSync, 'native')
      .mockReturnValueOnce(existing ? path.join(protectedDir, 'cases.yaml') : protectedDir);
    onTestFinished(() => realpath.mockRestore());
    expect(() => validateFilePath(outputPath)).toThrow(
      'Access to system directories is not allowed',
    );
  },
);
