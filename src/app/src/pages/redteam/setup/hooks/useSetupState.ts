import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export const useSetupState = create(
  persist(() => ({ hasSeenSetup: false }), {
    name: 'setupState',
    storage: createJSONStorage(() => localStorage),
  }),
);

export function markSetupAsSeen() {
  useSetupState.setState({ hasSeenSetup: true });
}

if (typeof window !== 'undefined') {
  useSetupState.persist.rehydrate();
}
