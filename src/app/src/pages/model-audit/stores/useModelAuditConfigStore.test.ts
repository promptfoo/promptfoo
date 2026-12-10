import { beforeEach, expect, it } from 'vitest';
import { useModelAuditConfigStore } from './useModelAuditConfigStore';

const state = useModelAuditConfigStore.getState;
const pickle = { path: '/models/a.pkl', type: 'file', name: 'a.pkl' } as const;
const folder = { path: '/archives/a.pkl', type: 'directory', name: 'a.pkl' } as const;

beforeEach(() => {
  useModelAuditConfigStore.setState(useModelAuditConfigStore.getInitialState());
});

it('keeps the ten most recent scans with the newest first', () => {
  for (let i = 0; i <= 10; i++) {
    state().addRecentScan([{ ...pickle, path: `/run-${i}/a.pkl` }], `Run ${i}`);
  }
  const { recentScans } = state();
  expect(recentScans).toHaveLength(10);
  expect(recentScans[0]).toMatchObject({
    label: 'Run 10',
    paths: [{ ...pickle, path: '/run-10/a.pkl' }],
  });
  expect(recentScans[9].label).toBe('Run 1');
  state().clearRecentScans();
  expect(state().recentScans).toEqual([]);
});

it('removes paths only from the selected recent scan and drops that scan when empty', () => {
  const older = { id: 'older', timestamp: 1, paths: [pickle] };
  const newer = { id: 'newer', timestamp: 2, paths: [pickle, folder] };
  useModelAuditConfigStore.setState({ recentScans: [newer, older] });
  state().removeRecentPath('newer', pickle.path);
  expect(state().recentScans).toEqual([{ ...newer, paths: [folder] }, older]);
  state().removeRecentPath('newer', folder.path);
  expect(state().recentScans).toEqual([older]);
});

it('keeps scan preferences and recent paths when clearing the working draft', async () => {
  const result = { path: pickle.path, success: true, issues: [] };
  const scanOptions = { blacklist: ['*.txt'], timeout: 7200, verbose: true };
  state().setPaths([pickle]);
  state().setScanOptions(scanOptions);
  const stale = state().beginScan();
  state().failScan(stale, 'old error');
  const run = state().beginScan();
  expect(state().completeScan(stale, result)).toBe(false);
  expect(state().scan.phase).toBe('running');
  expect(state().completeScan(run, result)).toBe(true);
  expect(state().scan).toEqual({ phase: 'complete', results: result });
  state().addRecentScan([pickle]);
  state().failScan(state().beginScan(), 'interrupted');
  expect(state().scan).toEqual({ phase: 'failed', results: result, error: 'interrupted' });
  const expected = {
    paths: [],
    scan: { phase: 'idle', results: null },
    scanOptions,
    recentScans: [{ paths: [pickle] }],
  };
  const saved = localStorage.getItem('model-audit-config-store')!;
  state().startNewScan();
  expect(state()).toMatchObject(expected);

  useModelAuditConfigStore.setState(useModelAuditConfigStore.getInitialState());
  localStorage.setItem('model-audit-config-store', saved);
  await useModelAuditConfigStore.persist.rehydrate();
  expect(state()).toMatchObject(expected);
});
