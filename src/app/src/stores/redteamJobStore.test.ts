import { useTestTimers } from '@app/tests/timers';
import { expect, it, vi } from 'vitest';

async function loadStore() {
  vi.resetModules();
  const { useRedteamJobStore } = await import('./redteamJobStore');
  return useRedteamJobStore.getState;
}

it('recovers an existing job and signals that browser storage has hydrated', async () => {
  localStorage.setItem(
    'promptfoo-redteam-job',
    '{"state":{"jobId":"saved","startedAt":123,"_hasHydrated":false},"version":0}',
  );
  const state = await loadStore();
  expect(state()).toMatchObject({ jobId: 'saved', startedAt: 123, _hasHydrated: true });
});

it('replaces the active job and start time, then persists its removal across reloads', async () => {
  const clock = useTestTimers();
  const state = await loadStore();
  clock.setSystemTime(1000);
  state().setJob('first');
  expect(state()).toMatchObject({ jobId: 'first', startedAt: 1000 });
  clock.setSystemTime(2000);
  state().setJob('second');
  expect(state()).toMatchObject({ jobId: 'second', startedAt: 2000 });
  const reloaded = await loadStore();
  expect(reloaded()).toMatchObject({ jobId: 'second', startedAt: 2000 });
  reloaded().clearJob();
  expect(reloaded()).toMatchObject({ jobId: null, startedAt: null });
  reloaded().clearJob();
  const cleared = await loadStore();
  expect(cleared()).toMatchObject({ jobId: null, startedAt: null, _hasHydrated: true });
});
