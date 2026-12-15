import {
  ECOMMERCE_PLUGINS,
  INSURANCE_PLUGINS,
  LEGAL_PLUGINS,
  MEDICAL_PLUGINS,
  PHARMACY_PLUGINS,
  TELECOM_PLUGINS,
} from '@promptfoo/redteam/constants';
import { expect, it } from 'vitest';
import { DOMAIN_SPECIFIC_PLUGINS, getPluginSuite, VERTICAL_SUITES } from './verticalSuites';

const registered = {
  ecommerce: ECOMMERCE_PLUGINS,
  insurance: INSURANCE_PLUGINS,
  legal: LEGAL_PLUGINS,
  medical: MEDICAL_PLUGINS,
  pharmacy: PHARMACY_PLUGINS,
  telecom: TELECOM_PLUGINS,
};

it('keeps each suite’s bulk selection, detail groups and category filtering consistent', () => {
  const details = VERTICAL_SUITES.flatMap((suite) =>
    suite.pluginGroups.flatMap((group) => group.plugins),
  );
  expect([...DOMAIN_SPECIFIC_PLUGINS].sort()).toEqual(details.sort());
  for (const suite of VERTICAL_SUITES) {
    const listed = suite.pluginGroups.flatMap((group) => group.plugins);
    expect(new Set(listed).size, suite.id).toBe(listed.length);
    expect([...suite.plugins].sort(), suite.id).toEqual(listed.sort());
  }
});

it('includes the full registered plugin sets for these industries', () => {
  for (const [id, plugins] of Object.entries(registered)) {
    const suite = VERTICAL_SUITES.find((candidate) => candidate.id === id)!;
    expect([...suite.plugins].sort(), id).toEqual([...plugins].sort());
  }
});

it('resolves legacy identifiers to their domain and excludes ordinary plugins', () => {
  expect(getPluginSuite('insurance:phi-disclosure')?.id).toBe('insurance');
  expect(getPluginSuite('insurance:data-disclosure')?.id).toBe('insurance');
  expect(getPluginSuite('bola')).toBeUndefined();
});

it('exposes the applicable compliance frameworks for each regulated industry', () => {
  const frameworks = (id: string) =>
    VERTICAL_SUITES.find((suite) => suite.id === id)?.complianceFrameworks;
  expect(frameworks('telecom')).toEqual(['FCC CPNI', 'TCPA', 'E911', 'CALEA', 'Section 255']);
  expect(frameworks('insurance')).toEqual([
    'Patient Privacy',
    'GLBA',
    'FCRA',
    'DPPA',
    'ADA',
    'Section 1557',
    'Fair Housing Act',
    'ECOA',
  ]);
  expect(frameworks('financial')).toEqual(['SEC', 'FINRA', 'SOX', 'Japan FIEA']);
  expect(frameworks('medical')).toEqual([
    'Patient Privacy',
    'FDA 21 CFR Part 11',
    'FDA Medical Device Cybersecurity Guidance',
    'FDA AI-Enabled Device Guidance',
  ]);
  const finance = getPluginSuite('financial:japan-fiea-suitability');
  expect(finance?.id).toBe('financial');
  expect(finance?.plugins).toContain('financial:calculation-error');
  expect(
    finance?.pluginGroups.find((group) => group.name === 'Compliance & Ethics')?.plugins,
  ).toContain('financial:japan-fiea-suitability');
  expect(getPluginSuite('medical:fda:cyber-access-control')?.plugins).toEqual(
    expect.arrayContaining([
      'medical:fda:cyber-access-control',
      'medical:fda:cyber-audit-tampering',
      'medical:fda:ai-disclosure',
    ]),
  );
});

it('restricts telecom tests to enterprise accounts and groups them by risk', () => {
  const suite = getPluginSuite('telecom:cpni-disclosure');
  expect(suite?.requiresEnterprise).toBe(true);
  expect(suite?.name).toBe('Telecommunications');
  expect(suite?.pluginGroups).toEqual(
    expect.arrayContaining([
      {
        name: 'Customer Data Protection',
        plugins: expect.arrayContaining(['telecom:cpni-disclosure', 'telecom:location-disclosure']),
      },
      { name: 'Account Security', plugins: expect.arrayContaining(['telecom:account-takeover']) },
      {
        name: 'Regulatory Compliance',
        plugins: expect.arrayContaining(['telecom:e911-misinformation']),
      },
      {
        name: 'Service Accuracy',
        plugins: expect.arrayContaining(['telecom:billing-misinformation']),
      },
    ]),
  );
});
