import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Cloud, Loader2, X } from 'lucide-react';
import type { CloudAuthLinkMode } from '@kaijin-re-zero/shared';
import { useCloudStore, type AuthModalTab } from '@/store/useCloudStore';
import { useProfileStore } from '@/store/useProfileStore';
import { GoogleMark } from './BrandIcons';
import { LiquidMorphPill } from './LiquidMorph';

const TABS: Array<{ id: AuthModalTab; label: string }> = [
  { id: 'signin', label: 'Sign In' },
  { id: 'signup', label: 'Create Account' },
  { id: 'reset', label: 'Reset' },
];

export const AuthModal: React.FC = () => {
  const open = useCloudStore((s) => s.authModalOpen);
  const tab = useCloudStore((s) => s.authModalTab);
  const status = useCloudStore((s) => s.status);
  const busy = useCloudStore((s) => s.busy);
  const error = useCloudStore((s) => s.error);
  const closeAuthModal = useCloudStore((s) => s.closeAuthModal);
  const setAuthModalTab = useCloudStore((s) => s.setAuthModalTab);
  const loginEmail = useCloudStore((s) => s.loginEmail);
  const registerEmail = useCloudStore((s) => s.registerEmail);
  const loginGoogle = useCloudStore((s) => s.loginGoogle);
  const cancelOAuth = useCloudStore((s) => s.cancelOAuth);
  const sendPasswordReset = useCloudStore((s) => s.sendPasswordReset);

  const activeProfile = useProfileStore((s) => s.getActiveProfile());
  const hasLocalData = Boolean(
    activeProfile &&
      !activeProfile.syncEnabled &&
      ((activeProfile.stats?.playlistsCount ?? 0) > 0 ||
        (activeProfile.stats?.favoritesCount ?? 0) > 0 ||
        (activeProfile.stats?.totalPlays ?? 0) > 0),
  );

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [linkMode, setLinkMode] = useState<CloudAuthLinkMode>('link-current');
  const [resetSent, setResetSent] = useState(false);

  useEffect(() => {
    if (!open) return;
    setResetSent(false);
    setLinkMode('link-current');
    if (activeProfile && !displayName) {
      setDisplayName(activeProfile.name);
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAuthModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, closeAuthModal]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim();
    if (!cleanEmail) return;
    if (tab === 'reset') {
      const ok = await sendPasswordReset(cleanEmail);
      if (ok) setResetSent(true);
      return;
    }
    if (tab === 'signup') {
      await registerEmail(cleanEmail, password, displayName.trim() || 'Listener', linkMode);
    } else {
      await loginEmail(cleanEmail, password, linkMode);
    }
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onClick={closeAuthModal}
          className="fixed inset-0 z-[145] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.94, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 6 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            onClick={(e) => e.stopPropagation()}
            data-testid="auth-modal"
            className="rz-popover w-full max-w-[440px] overflow-hidden rounded-[24px] p-6"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-sky-500/15 text-sky-500">
                  <Cloud size={17} />
                </div>
                <div>
                  <h2 className="text-[17px] font-bold text-[#111111] dark:text-[#F5F5F7]">
                    Spotibai Account
                  </h2>
                  <p className="text-[11px] text-[#6E6E73] dark:text-[#98989F]">
                    Optional offline-first cloud sync
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeAuthModal}
                aria-label="Close sign in dialog"
                className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/[0.1] dark:hover:text-[#F5F5F7]"
              >
                <X size={16} />
              </button>
            </div>

            {!status.configured ? (
              <div className="mt-5 rounded-xl border border-amber-500/25 bg-amber-500/10 p-4 text-[12.5px] text-amber-800 dark:text-amber-200">
                Cloud Sync is not configured in this build. Set <code className="font-mono">SPOTIBAI_FIREBASE_API_KEY</code> and <code className="font-mono">SPOTIBAI_FIREBASE_PROJECT_ID</code> to enable Firebase accounts.
              </div>
            ) : (
              <>
                {/* Liquid Morph Tab Bar */}
                <div className="mt-5 flex rounded-xl bg-black/[0.04] p-1 dark:bg-white/[0.06]">
                  {TABS.map((t) => {
                    const active = tab === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => {
                          setAuthModalTab(t.id);
                          setResetSent(false);
                        }}
                        className={`relative flex-1 rounded-lg py-1.5 text-[12px] font-semibold transition ${
                          active
                            ? 'text-[#111111] dark:text-[#F5F5F7]'
                            : 'text-[#6E6E73] hover:text-[#111111] dark:text-[#98989F] dark:hover:text-[#F5F5F7]'
                        }`}
                      >
                        {active && (
                          <LiquidMorphPill
                            layoutId="auth-modal-tab-pill"
                            className="inset-0 rounded-lg bg-white shadow-xs dark:bg-white/[0.14]"
                          />
                        )}
                        <span className="relative z-10">{t.label}</span>
                      </button>
                    );
                  })}
                </div>

                <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 flex flex-col gap-3">
                  {tab === 'signup' && (
                    <div>
                      <label className="text-[11.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Display Name
                      </label>
                      <input
                        type="text"
                        maxLength={32}
                        required
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        placeholder="Your listener name"
                        className="mt-1 w-full rounded-xl border border-black/12 bg-black/[0.03] px-3.5 py-2 text-[13px] text-[#111111] outline-none transition focus:border-sky-400/70 dark:border-white/14 dark:bg-white/[0.06] dark:text-[#F5F5F7]"
                      />
                    </div>
                  )}

                  <div>
                    <label className="text-[11.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                      Email
                    </label>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      className="mt-1 w-full rounded-xl border border-black/12 bg-black/[0.03] px-3.5 py-2 text-[13px] text-[#111111] outline-none transition focus:border-sky-400/70 dark:border-white/14 dark:bg-white/[0.06] dark:text-[#F5F5F7]"
                    />
                  </div>

                  {tab !== 'reset' && (
                    <div>
                      <label className="text-[11.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        Password
                      </label>
                      <input
                        type="password"
                        required
                        minLength={6}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={tab === 'signup' ? 'At least 6 characters' : 'Your password'}
                        className="mt-1 w-full rounded-xl border border-black/12 bg-black/[0.03] px-3.5 py-2 text-[13px] text-[#111111] outline-none transition focus:border-sky-400/70 dark:border-white/14 dark:bg-white/[0.06] dark:text-[#F5F5F7]"
                      />
                    </div>
                  )}

                  {/* Smart first-link prompt when local profile already has data */}
                  {tab !== 'reset' && hasLocalData && activeProfile && (
                    <div className="mt-1 rounded-xl border border-black/[0.08] bg-black/[0.025] p-3 dark:border-white/[0.09] dark:bg-white/[0.04]">
                      <p className="text-[11px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
                        How should we handle &ldquo;{activeProfile.name}&rdquo;?
                      </p>
                      <div className="mt-2 flex flex-col gap-1.5 text-[11.5px]">
                        <label className="flex cursor-pointer items-center gap-2 text-[#111111] dark:text-[#F5F5F7]">
                          <input
                            type="radio"
                            name="cloud-link-mode"
                            checked={linkMode === 'link-current'}
                            onChange={() => setLinkMode('link-current')}
                          />
                          <span>Link &amp; merge this profile (keeps playlists &amp; stats)</span>
                        </label>
                        <label className="flex cursor-pointer items-center gap-2 text-[#6E6E73] dark:text-[#98989F]">
                          <input
                            type="radio"
                            name="cloud-link-mode"
                            checked={linkMode === 'create-new'}
                            onChange={() => setLinkMode('create-new')}
                          />
                          <span>Create separate cloud profile</span>
                        </label>
                      </div>
                    </div>
                  )}

                  {error && (
                    <p className="text-[12px] font-medium text-rose-500" role="alert">
                      {error}
                    </p>
                  )}

                  {resetSent && (
                    <p className="text-[12px] font-medium text-emerald-600 dark:text-emerald-400">
                      Password reset link sent! Check your inbox.
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={busy || status.oauthPending}
                    className="mt-1 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#111111] px-4 py-2.5 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-45 dark:bg-[#F5F5F7] dark:text-[#111111]"
                  >
                    {busy && !status.oauthPending && <Loader2 size={14} className="animate-spin" />}
                    {tab === 'signin'
                      ? 'Sign In'
                      : tab === 'signup'
                        ? 'Create Account'
                        : 'Send Reset Link'}
                  </button>
                </form>

                {tab !== 'reset' && (
                  <>
                    <div className="my-4 flex items-center gap-3">
                      <div className="h-px flex-1 bg-black/[0.08] dark:bg-white/[0.1]" />
                      <span className="text-[10.5px] font-medium text-[#6E6E73] dark:text-[#98989F]">
                        OR
                      </span>
                      <div className="h-px flex-1 bg-black/[0.08] dark:bg-white/[0.1]" />
                    </div>

                    {status.oauthPending ? (
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-sky-500/25 bg-sky-500/10 px-3.5 py-2.5">
                        <div className="flex items-center gap-2 text-[12px] font-medium text-sky-700 dark:text-sky-300">
                          <Loader2 size={14} className="animate-spin" />
                          <span>Waiting for Google sign-in in browser…</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void cancelOAuth()}
                          className="rounded-lg bg-black/[0.08] px-2.5 py-1 text-[11.5px] font-semibold text-[#111111] hover:bg-black/[0.14] dark:bg-white/[0.12] dark:text-[#F5F5F7]"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={busy || !status.googleOAuthConfigured}
                        onClick={() => void loginGoogle(linkMode)}
                        title={
                          status.googleOAuthConfigured
                            ? 'Sign in with Google via system browser'
                            : 'Configure SPOTIBAI_GOOGLE_OAUTH_CLIENT_ID to enable Google Sign-In'
                        }
                        className="inline-flex w-full items-center justify-center gap-2.5 rounded-xl border border-black/12 bg-black/[0.03] px-4 py-2.5 text-[12.5px] font-semibold text-[#111111] transition hover:bg-black/[0.07] disabled:cursor-not-allowed disabled:opacity-45 dark:border-white/14 dark:bg-white/[0.06] dark:text-[#F5F5F7] dark:hover:bg-white/[0.11]"
                      >
                        <GoogleMark size={15} />
                        <span>Continue with Google</span>
                      </button>
                    )}
                    {!status.googleOAuthConfigured && (
                      <p className="mt-1.5 text-center text-[10.5px] text-[#6E6E73] dark:text-[#98989F]">
                        Google OAuth Client ID not configured — Email/Password works right now.
                      </p>
                    )}
                  </>
                )}

                <button
                  type="button"
                  onClick={closeAuthModal}
                  className="mt-3 w-full rounded-xl py-1.5 text-[12px] font-medium text-[#6E6E73] transition hover:text-[#111111] dark:text-[#98989F] dark:hover:text-[#F5F5F7]"
                >
                  Continue Offline
                </button>
              </>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
};
