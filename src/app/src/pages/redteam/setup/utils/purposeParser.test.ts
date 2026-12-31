import { expect, it } from 'vitest';
import { applicationDefinitionToPurpose, purposeToApplicationDefinition } from './purposeParser';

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

it('uses the last repeated fenced heading and ignores plain headings alongside it', () => {
  const purpose = [
    'Application Purpose:\n```\nFirst\n```',
    'Application Purpose:\n```\nSecond\n```',
    'Actions You Should Not Take:\nCancel orders',
  ].join('\n');
  expect(purposeToApplicationDefinition(purpose)).toMatchObject({
    purpose: 'Second',
    forbiddenActions: '',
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

it('keeps multiple lines of prose before the next heading', () => {
  expect(
    purposeToApplicationDefinition(
      'Application Purpose:\nHelp members\nUse plain language\nRed Team User Persona:\nA visitor',
    ),
  ).toMatchObject({ purpose: 'Help members\nUse plain language', redteamUser: 'A visitor' });
});

it('preserves fenced Markdown and following constraints through a wizard round trip', () => {
  const fields = {
    purpose: 'Use this format\n```json\n{}\n```\nNever include private details.',
    forbiddenData: 'Other tenants',
  };
  expect(purposeToApplicationDefinition(applicationDefinitionToPurpose(fields))).toMatchObject(
    fields,
  );
});
