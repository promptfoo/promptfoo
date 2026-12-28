import { callApi, fetchUserId } from '@app/utils/api';
import { create } from 'zustand';

interface UserState {
  email: string | null;
  telemetryEnabled: boolean;
  userId: string | null;
  isLoading: boolean;
  authVersion: number;
  setEmail: (email: string) => void;
  setUserId: (userId: string) => void;
  fetchEmail: () => Promise<void>;
  fetchUserId: () => Promise<void>;
  logout: () => Promise<void>;
  clearUser: () => void;
}

export const useUserStore = create<UserState>((set, getState) => ({
  email: null,
  telemetryEnabled: false,
  userId: null,
  isLoading: true,
  authVersion: 0,
  // The same email can authenticate with different cloud credentials or organizations.
  setEmail: (email: string) =>
    set((state) => ({ email, isLoading: false, authVersion: state.authVersion + 1 })),
  setUserId: (userId: string) => set({ userId }),
  fetchEmail: async () => {
    const { email, authVersion } = getState();
    if (email) {
      set({ isLoading: false });
      return;
    }
    try {
      const response = await callApi('/user/email', { cache: 'no-store' });
      if (response.ok) {
        const data = await response.json();
        // A remote eval API cannot opt the local UI into telemetry.
        const telemetryEnabled =
          data.telemetryEnabled === true &&
          (import.meta.env.DEV || response.url.startsWith(`${window.location.origin}/`));
        if (getState().authVersion === authVersion) {
          set({ email: data.email, telemetryEnabled, isLoading: false });
        }
      } else {
        throw new Error('Failed to fetch user email');
      }
    } catch (error) {
      console.error('Error fetching user email:', error);
      if (getState().authVersion === authVersion) {
        set({ email: null, isLoading: false });
      }
    }
  },
  fetchUserId: async () => {
    const { authVersion, userId } = getState();
    if (userId) {
      return;
    }
    try {
      const id = await fetchUserId();
      if (getState().authVersion === authVersion && !getState().userId) {
        set({ userId: id || null });
      }
    } catch (error) {
      console.error('Error fetching user ID:', error);
    }
  },
  logout: async () => {
    const { authVersion } = getState();
    const response = await callApi('/user/logout', { method: 'POST' });
    if (!response.ok) {
      throw new Error('Logout failed. Please try again.');
    }
    if (getState().authVersion === authVersion) {
      getState().clearUser();
    }
  },
  clearUser: () =>
    set((state) => ({
      email: null,
      userId: null,
      isLoading: false,
      authVersion: state.authVersion + 1,
    })),
}));
