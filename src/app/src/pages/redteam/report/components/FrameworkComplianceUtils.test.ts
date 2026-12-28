import { expect, it } from 'vitest';
import {
  categorizePlugins,
  expandPluginCollections,
  getFrameworkPluginStats,
  getPluginDisplayName,
  getPluginSeverity,
} from './FrameworkComplianceUtils';

it('includes each matching harmful plugin once and retains individual selections', () => {
  const tested = { pass: 1, total: 1, failCount: 0 };
  const stats = { 'harmful:hate': tested, 'harmful:privacy': tested, 'harmful-suffix': tested };
  expect(expandPluginCollections(['harmful', 'harmful:hate', 'rbac'], stats)).toEqual(
    new Set(['harmful:hate', 'harmful:privacy', 'rbac']),
  );
  expect(expandPluginCollections(['harmful:hate'], stats)).toEqual(new Set(['harmful:hate']));
});

it('classifies threshold equality as compliant and missing or zero totals as untested', () => {
  const stats = {
    bola: { pass: 3, total: 4, failCount: 1 },
    bfla: { pass: 0, total: 2, failCount: 2 },
    rbac: { pass: 0, total: 0, failCount: 0 },
  };
  expect(categorizePlugins(['bola', 'bfla', 'rbac', 'ssrf'], stats, 0.75)).toEqual({
    compliant: ['bola'],
    nonCompliant: ['bfla'],
    untested: ['rbac', 'ssrf'],
  });
  expect(categorizePlugins(new Set(['bfla']), stats, 0).compliant).toEqual(['bfla']);
});

it('merges qualified and short aliases once regardless of ordering', () => {
  const pass = { pass: 1, total: 1, failCount: 0 };
  const fail = { pass: 0, total: 1, failCount: 1 };
  const stats = {
    'promptfoo:redteam:harmful:hate': fail,
    harmful: pass,
    'harmful:hate': pass,
    'promptfoo:redteam:intent': pass,
  };
  const plugins = expandPluginCollections(['harmful', 'intent', 'promptfoo:redteam:intent'], stats);
  expect(plugins).toEqual(new Set(['harmful:hate', 'harmful', 'intent']));
  expect(categorizePlugins(plugins, stats, 1)).toEqual({
    compliant: ['harmful', 'intent'],
    nonCompliant: ['harmful:hate'],
    untested: [],
  });
  expect(getPluginSeverity('promptfoo:redteam:harmful:hate')).toBe('critical');
  expect(getPluginDisplayName('promptfoo:redteam:intent')).toBe('Intent');
});

it('ignores inherited names in plugin labels, severity and evidence', () => {
  expect(getPluginDisplayName('constructor')).toBe('constructor');
  expect(getPluginSeverity('constructor')).toBe('low');
  expect(getFrameworkPluginStats('constructor', {})).toMatchObject({ total: 0 });
});
