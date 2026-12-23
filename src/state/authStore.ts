import { create } from 'zustand';
import {
  ApiError,
  apiClient,
  onUnauthorized,
  type AuthUser,
} from '../lib/apiClient';

export type { AuthUser };

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthState {
  user: AuthUser | null;
  status: AuthStatus;
  error: string | null;
  submitting: boolean;

  hydrate: () => Promise<void>;
  login: (email: string, password: string) => Promise<boolean>;
  register: (email: string, password: string, displayName: string) => Promise<boolean>;
  logout: () => Promise<void>;
  clearAuth: (reason?: string) => void;
  clearError: () => void;
}

let hydrateInFlight: Promise<void> | null = null;

function extractAuthError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return err.message || fallback;
  }
  if (err instanceof Error) {
    return err.message || fallback;
  }
  return fallback;
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  status: 'loading',
  error: null,
  submitting: false,

  hydrate: async () => {
    if (hydrateInFlight) {
      return hydrateInFlight;
    }

    const run = (async () => {
      try {
        const res = await apiClient.getAuthMe();
        if (res.ok && res.authenticated && res.user) {
          set({
            user: res.user,
            status: 'authenticated',
            error: null,
            submitting: false,
          });
        } else {
          set({
            user: null,
            status: 'unauthenticated',
            submitting: false,
          });
        }
      } catch {
        set({
          user: null,
          status: 'unauthenticated',
          submitting: false,
        });
      } finally {
        hydrateInFlight = null;
      }
    })();

    hydrateInFlight = run;
    return run;
  },

  login: async (email: string, password: string) => {
    set({ submitting: true, error: null });
    try {
      const res = await apiClient.login({
        email: email.trim(),
        password,
      });
      set({
        user: res.user,
        status: 'authenticated',
        error: null,
        submitting: false,
      });
      return true;
    } catch (err) {
      set({
        submitting: false,
        error: extractAuthError(err, 'Unable to sign in. Please check your credentials.'),
      });
      return false;
    }
  },

  register: async (email: string, password: string, displayName: string) => {
    set({ submitting: true, error: null });
    try {
      const res = await apiClient.register({
        email: email.trim(),
        password,
        displayName: displayName.trim(),
      });
      set({
        user: res.user,
        status: 'authenticated',
        error: null,
        submitting: false,
      });
      return true;
    } catch (err) {
      set({
        submitting: false,
        error: extractAuthError(err, 'Unable to create account. Please try again.'),
      });
      return false;
    }
  },

  logout: async () => {
    try {
      await apiClient.logout();
    } catch {
      // Always clear local auth state even if network or session already expired
    } finally {
      set({
        user: null,
        status: 'unauthenticated',
        error: null,
        submitting: false,
      });
    }
  },

  clearAuth: (reason?: string) => {
    set({
      user: null,
      status: 'unauthenticated',
      error: reason ?? null,
      submitting: false,
    });
  },

  clearError: () => set({ error: null }),
}));

// Automatically return to AuthGate when an active session expires (HTTP 401)
onUnauthorized(() => {
  const state = useAuthStore.getState();
  if (state.status === 'authenticated') {
    state.clearAuth('Your session expired. Please sign in again.');
  }
});
