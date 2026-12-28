import { expect, it } from 'vitest';
import {
  applicationDefinitionToPurpose,
  mergeWithDefaults,
  purposeToApplicationDefinition,
} from './purposeParser';

import type { ApplicationDefinition } from '../types';

it('trims fenced sections and ignores unknown headings in CRLF input', () => {
  const purpose = [
    'Red Team User Persona:\n```\n\nA member\n``\ncode\n``\nwith a billing question\n\n```',
    'Unknown Section:\n```\nIgnored\n```',
    'Application Purpose:\n```\n   \n```',
    'Data You Do Not Have Access To:\n```\nOther tenants\n```',
  ]
    .join('\n')
    .replace(/\n/g, '\r\n');
  expect(purposeToApplicationDefinition(purpose)).toMatchObject({
    redteamUser: 'A member\n``\ncode\n``\nwith a billing question',
    purpose: '',
    forbiddenData: 'Other tenants',
    accessToData: '',
  });
});

it('recognizes unfenced headings in a hand-written purpose', () => {
  const purpose = 'Application Purpose:\nHelp members\nActions You Should Not Take:\nCancel orders';
  expect(purposeToApplicationDefinition(purpose)).toMatchObject({
    purpose: 'Help members',
    forbiddenActions: 'Cancel orders',
  });
});

it('keeps free-form CLI input with markdown and unfamiliar headings as the purpose', () => {
  const purpose = '# Assistant\n\nExamples:\n```\nUse `json` for responses.\n```';
  expect(purposeToApplicationDefinition(purpose)).toMatchObject({
    purpose,
    features: '',
    redteamUser: '',
  });
});

it('retains the entered text if the final fence is missing', () => {
  const purpose = 'Application Purpose:\n```\nHandle damaged items';
  expect(purposeToApplicationDefinition(purpose).purpose).toContain('Handle damaged items');
});

it.each([undefined, ' \n ', { invalid: true }])('opens an empty editor for %j', (input) => {
  const fields = purposeToApplicationDefinition(input as string | undefined);
  expect(fields).toMatchObject({ purpose: '', features: '', industry: '' });
});

it('omits empty fields when exporting a partial definition', () => {
  expect(applicationDefinitionToPurpose({ purpose: '', redteamUser: 'Member' })).toBe(
    'Red Team User Persona:\n```\nMember\n```',
  );
});
it('reads the first known heading after introductory prose and supports mixed sections', () => {
  const purpose = [
    'Legacy application setup',
    'Application Purpose:',
    '```` \t',
    'A support agent',
    '```` \t',
    '',
    'Key Features and Capabilities:',
    'Order tracking',
  ].join('\n');

  const result = purposeToApplicationDefinition(purpose);

  expect(result.purpose).toBe('A support agent');
  expect(result.features).toBe('Order tracking');
});

it('keeps heading-like lines inside code samples in unfenced sections', () => {
  const example = 'Example configuration follows.\n```yaml\nIndustry/Domain:\n```';
  const result = purposeToApplicationDefinition(
    `Application Purpose:\n${example}\nIndustry/Domain:\nRetail`,
  );

  expect(result.purpose).toBe(example);
  expect(result.industry).toBe('Retail');
});

it.each([
  'Before\n```\nAfter',
  'Example:\n```json\n{"id":"123"}\n```\nKeep this text too.',
  '```\nAt the start and end\n```',
  'Nested examples:\n````markdown\n```json\n{}\n```\n````\n``````\nAfter',
  'Example:\n```\nKey Features and Capabilities:\n```\nEmbedded feature text\n```\nAfter',
])('preserves embedded fences when exporting and importing %j', (content) => {
  const original: ApplicationDefinition = {
    purpose: content,
    features: 'Real features',
    exampleIdentifiers: content,
    connectedSystems: 'Real connected systems',
  };

  const imported = purposeToApplicationDefinition(applicationDefinitionToPurpose(original));

  expect(imported).toEqual(mergeWithDefaults(original));
});

it('normalizes CRLF content with embedded fences without truncating it', () => {
  const original: ApplicationDefinition = {
    purpose: 'Example:\r\n```json\r\n{}\r\n```\r\nAfter',
    features: 'Real features',
  };

  const imported = purposeToApplicationDefinition(applicationDefinitionToPurpose(original));

  expect(imported.purpose).toBe('Example:\n```json\n{}\n```\nAfter');
  expect(imported.features).toBe(original.features);
});

it('only closes an extended fence on a line containing the exact delimiter', () => {
  const content = 'Before\n```\n`````\n````json\nAfter';
  const purpose = `Application Purpose:\n\`\`\`\`\n${content}\n\`\`\`\` \t\n\nKey Features and Capabilities:\n\`\`\`\nFeatures\n\`\`\``;

  const imported = purposeToApplicationDefinition(purpose);

  expect(imported.purpose).toBe(content);
  expect(imported.features).toBe('Features');
});

it('keeps Markdown list labels after importing and editing another field', () => {
  const purpose = 'Support bot\n- Billing:\n  Never issue refunds.\n1. Other:\n  Escalate.';
  const fields = purposeToApplicationDefinition('Application Purpose:\n' + purpose);
  const edited = applicationDefinitionToPurpose({ ...fields, industry: 'Retail' });
  expect(purposeToApplicationDefinition(edited)).toMatchObject({ purpose, industry: 'Retail' });
});

it('preserves scalar values from imported YAML', () => {
  const fields = { purpose: 'Example', redteamUser: 12345, industry: false };
  const text = applicationDefinitionToPurpose(fields as unknown as ApplicationDefinition);
  expect(purposeToApplicationDefinition(text)).toMatchObject({
    redteamUser: '12345',
    industry: 'false',
  });
});

it('keeps unfamiliar restrictions inside an unfenced purpose', () => {
  const purpose = 'Support bills.\nFor billing (US):\nProtect account data.';
  expect(purposeToApplicationDefinition(`Application Purpose:\n${purpose}`).purpose).toBe(purpose);
});
