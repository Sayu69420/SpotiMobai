import { create } from 'zustand';
import type {
  CloudAccountStatus,
  CloudAuthLinkMode,
  CloudSyncOptions,
  DesktopPreferences,
  Profile,
} from '@kaijin-re-zero/shared';
import { useConnectionStore } from './useConnectionStore';
import { useLibraryStore } from './useLibraryStore';
import { usePlayerStore } from './usePlayerStore';
import { useProfileStore } from './useProfileStore';
import { useUiStore } from './useUiStore';

export type AuthModalTab = 'signin' | 'signup' | 'reset';

const DEFAULT_STATUS: CloudAccountStatus = {
  configured: false,
  googleOAuthConfigured: false,
  signedIn: false,
  profileId: null,
  uid: null,
  email: null,
  displayName: null,
  emailVerified: false,
  provider: null,
  syncEnabled: false,
  syncState: 'unconfigured',
  pendingChanges: 0,
  lastSyncedAt: null,
  lastError: null,
  syncOptions: {
    playlists: true,
    favorites: true,
    history: true,
    preferences: true,
    session: true,
  },
  oauthPending: false,
};

interface CloudStoreState {
  status: CloudAccountStatus;
  initialized: boolean;
  authModalOpen: boolean;
  authModalTab: AuthModalTab;
  busy: boolean;
  error: string | null;

  initialize: () => () => void;
  refreshStatus: () => Promise<void>;
  openAuthModal: (tab?: AuthModalTab) => void;
  closeAuthModal: () => void;
  setAuthModalTab: (tab: AuthModalTab) => void;

  registerEmail: (
    email: string,
    password: string,
    displayName: string,
    linkMode: CloudAuthLinkMode,
  ) => Promise<boolean>;
  loginEmail: (
    email: string,
    password: string,
    linkMode: CloudAuthLinkMode,
  ) => Promise<boolean>;
  loginGoogle: (linkMode: CloudAuthLinkMode) => Promise<boolean>;
  cancelOAuth: () => Promise<void>;
  sendPasswordReset: (email: string) => Promise<boolean>;
  sendVerification: () => Promise<boolean>;
  logout: () => Promise<boolean>;
  deleteAccount: () => Promise<boolean>;
  syncNow: () => Promise<void>;
  setSyncOptions: (options: CloudSyncOptions) => Promise<void>;
}

function applyAuthResult(res: {
  status: CloudAccountStatus;
  activeProfileId: string;
  profiles: Profile[];
  preferences: DesktopPreferences;
}): void {
  useProfileStore.setState({
    profiles: res.profiles,
    activeProfileId: res.activeProfileId,
    pickerOpen: false,
    pickerDismissible: true,
  });
  useConnectionStore.getState().hydrateActiveProfilePreferences(res.preferences);
  useLibraryStore.getState().resetForProfile(res.activeProfileId);
  void Promise.allSettled([
    usePlayerStore.getState().fetchEqPresets(),
    useLibraryStore.getState().fetchAll(),
  ]);
}

export const useCloudStore = create<CloudStoreState>((set, get) => ({
  status: DEFAULT_STATUS,
  initialized: false,
  authModalOpen: false,
  authModalTab: 'signin',
  busy: false,
  error: null,

  initialize: () => {
    const cloud = window.reZero?.cloud;
    if (!cloud) {
      set({ initialized: true });
      return () => undefined;
    }
    void get().refreshStatus();
    const unsubStatus = cloud.onStatusChange((status) => {
      set({ status, initialized: true });
    });
    const unsubPulled = cloud.onPulled((kinds) => {
      void useProfileStore.getState().refreshProfiles();
      if (
        kinds.includes('all') ||
        kinds.includes('playlists') ||
        kinds.includes('favorites') ||
        kinds.includes('history')
      ) {
        void useLibraryStore.getState().fetchAll();
      }
      if (kinds.includes('all') || kinds.includes('preferences')) {
        void window.reZero?.preferences
          ?.get()
          .then((p) => useConnectionStore.getState().hydrateActiveProfilePreferences(p))
          .catch(() => undefined);
      }
    });
    return () => {
      unsubStatus();
      unsubPulled();
    };
  },

  refreshStatus: async () => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return;
    try {
      const status = await cloud.getStatus();
      set({ status, initialized: true });
    } catch {
      set({ initialized: true });
    }
  },

  openAuthModal: (tab = 'signin') =>
    set({ authModalOpen: true, authModalTab: tab, error: null }),

  closeAuthModal: () => {
    if (get().status.oauthPending) {
      void window.reZero?.cloud?.cancelOAuth().catch(() => undefined);
    }
    set({ authModalOpen: false, error: null });
  },

  setAuthModalTab: (authModalTab) => set({ authModalTab, error: null }),

  registerEmail: async (email, password, displayName, linkMode) => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return false;
    set({ busy: true, error: null });
    try {
      const res = await cloud.registerEmail(email, password, displayName, linkMode);
      applyAuthResult(res);
      set({ status: res.status, authModalOpen: false, error: null });
      useUiStore.getState().pushToast('success', 'Account created! Verification email sent.');
      return true;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  loginEmail: async (email, password, linkMode) => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return false;
    set({ busy: true, error: null });
    try {
      const res = await cloud.loginEmail(email, password, linkMode);
      applyAuthResult(res);
      set({ status: res.status, authModalOpen: false, error: null });
      useUiStore.getState().pushToast('success', 'Signed in and syncing your library');
      return true;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  loginGoogle: async (linkMode) => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return false;
    set({ busy: true, error: null });
    try {
      const res = await cloud.loginGoogle(linkMode);
      applyAuthResult(res);
      set({ status: res.status, authModalOpen: false, error: null });
      useUiStore.getState().pushToast('success', 'Signed in with Google');
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('canceled')) {
        set({ error: msg });
      }
      return false;
    } finally {
      set({ busy: false });
    }
  },

  cancelOAuth: async () => {
    await window.reZero?.cloud?.cancelOAuth().catch(() => undefined);
    set({ busy: false });
  },

  sendPasswordReset: async (email) => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return false;
    set({ busy: true, error: null });
    try {
      await cloud.sendPasswordReset(email);
      useUiStore.getState().pushToast('success', 'Password reset email sent');
      return true;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  sendVerification: async () => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return false;
    try {
      await cloud.sendVerification();
      useUiStore.getState().pushToast('success', 'Verification email sent');
      return true;
    } catch (err) {
      useUiStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
      return false;
    }
  },

  logout: async () => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return false;
    set({ busy: true });
    try {
      const res = await cloud.logout();
      set({ status: res.status });
      useProfileStore.setState({ profiles: res.profiles, activeProfileId: res.activeProfileId });
      useUiStore.getState().pushToast('info', 'Signed out. Your local library remains intact.');
      return true;
    } catch (err) {
      useUiStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      set({ busy: false });
    }
  },

  deleteAccount: async () => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return false;
    set({ busy: true });
    try {
      const res = await cloud.deleteAccount();
      set({ status: res.status });
      useProfileStore.setState({ profiles: res.profiles, activeProfileId: res.activeProfileId });
      useUiStore.getState().pushToast('success', 'Cloud account deleted');
      return true;
    } catch (err) {
      useUiStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      set({ busy: false });
    }
  },

  syncNow: async () => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return;
    try {
      const status = await cloud.syncNow();
      set({ status });
      useUiStore.getState().pushToast('success', 'Cloud sync completed');
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('warning', err instanceof Error ? err.message : 'Cloud sync unavailable');
    }
  },

  setSyncOptions: async (options) => {
    const cloud = window.reZero?.cloud;
    if (!cloud) return;
    try {
      const status = await cloud.setSyncOptions(options);
      set({ status });
    } catch (err) {
      useUiStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
    }
  },
}));
