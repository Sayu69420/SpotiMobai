import React from 'react';
import { Check } from 'lucide-react';
import type { ThemeMode } from '@kaijin-re-zero/shared';

interface ThemePreviewCardProps {
  mode: ThemeMode;
  title: string;
  subtitle: string;
  selected: boolean;
  onSelect: () => void;
}

export const ThemePreviewCard: React.FC<ThemePreviewCardProps> = ({
  mode,
  title,
  subtitle,
  selected,
  onSelect,
}) => {
  const isDark = mode === 'dark' || mode === 'glass-dark';
  const isGlass = mode === 'glass-light' || mode === 'glass-dark';

  return (
    <button
      type="button"
      onClick={onSelect}
      className={`group flex flex-col overflow-hidden rounded-2xl border p-2.5 text-left transition-all ${
        selected
          ? 'border-[#111111] bg-black/[0.03] ring-1 ring-[#111111]/15 dark:border-[#F5F5F7] dark:bg-white/[0.06] dark:ring-[#F5F5F7]/20'
          : 'border-black/[0.08] bg-black/[0.015] hover:border-black/20 hover:bg-black/[0.03] dark:border-white/[0.08] dark:bg-white/[0.02] dark:hover:border-white/20 dark:hover:bg-white/[0.05]'
      }`}
    >
      {/* Mini SpotiMobai Window Preview */}
      <div
        className="relative mb-2.5 h-[78px] w-full overflow-hidden rounded-xl border p-1.5"
        style={{
          background: isGlass
            ? isDark
              ? 'linear-gradient(135deg, #1b1829 0%, #101622 52%, #18131f 100%)'
              : 'linear-gradient(135deg, #e7edf8 0%, #f5e9ef 52%, #e9f2f0 100%)'
            : isDark
              ? '#0f0f12'
              : '#ececee',
          borderColor: isDark ? 'rgba(255,255,255,0.09)' : 'rgba(17,17,17,0.08)',
        }}
      >
        {/* Subtle glass orb highlights */}
        {isGlass && (
          <>
            <span
              className="pointer-events-none absolute -left-3 -top-3 h-12 w-12 rounded-full blur-md"
              style={{
                background: isDark ? 'rgba(116, 134, 245, 0.34)' : 'rgba(128, 168, 255, 0.42)',
              }}
            />
            <span
              className="pointer-events-none absolute -bottom-3 right-2 h-11 w-14 rounded-full blur-md"
              style={{
                background: isDark ? 'rgba(218, 114, 178, 0.25)' : 'rgba(244, 152, 198, 0.38)',
              }}
            />
          </>
        )}

        {/* Mini App Shell */}
        <div className="relative z-10 flex h-full flex-col gap-1">
          <div className="flex min-h-0 flex-1 gap-1">
            {/* Mini Left Rail */}
            <div
              className="flex w-3.5 shrink-0 flex-col items-center justify-between rounded-md py-1"
              style={{
                background: isDark
                  ? isGlass
                    ? 'rgba(26,26,32,0.72)'
                    : '#18181b'
                  : isGlass
                    ? 'rgba(255,255,255,0.72)'
                    : '#ffffff',
              }}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-[#5865F2]" />
              <div className="flex flex-col gap-0.5">
                <span
                  className="h-1 w-1.5 rounded-full"
                  style={{ background: isDark ? '#F5F5F7' : '#111111' }}
                />
                <span
                  className="h-1 w-1.5 rounded-full opacity-40"
                  style={{ background: isDark ? '#F5F5F7' : '#111111' }}
                />
              </div>
              <span
                className="h-1 w-1 rounded-full opacity-40"
                style={{ background: isDark ? '#F5F5F7' : '#111111' }}
              />
            </div>

            {/* Mini Content Area */}
            <div
              className="flex flex-1 flex-col gap-1 rounded-md p-1.5"
              style={{
                background: isDark
                  ? isGlass
                    ? 'rgba(24,24,30,0.68)'
                    : '#18181b'
                  : isGlass
                    ? 'rgba(255,255,255,0.72)'
                    : '#ffffff',
              }}
            >
              <div className="flex items-center justify-between">
                <span
                  className="h-1.5 w-10 rounded-full"
                  style={{ background: isDark ? 'rgba(245,245,247,0.8)' : 'rgba(17,17,17,0.78)' }}
                />
                <span
                  className="h-1.5 w-5 rounded-full"
                  style={{ background: isDark ? 'rgba(245,245,247,0.22)' : 'rgba(17,17,17,0.14)' }}
                />
              </div>
              <div className="grid flex-1 grid-cols-3 gap-1">
                <span
                  className="rounded"
                  style={{ background: isDark ? 'rgba(99,102,241,0.38)' : 'rgba(99,102,241,0.22)' }}
                />
                <span
                  className="rounded"
                  style={{ background: isDark ? 'rgba(236,72,153,0.34)' : 'rgba(236,72,153,0.2)' }}
                />
                <span
                  className="rounded"
                  style={{ background: isDark ? 'rgba(45,212,191,0.34)' : 'rgba(20,184,166,0.2)' }}
                />
              </div>
            </div>
          </div>

          {/* Mini Bottom Player Dock with Progress Fill */}
          <div
            className="relative flex h-3.5 items-center justify-between overflow-hidden rounded-md px-1.5"
            style={{
              background: isDark
                ? isGlass
                  ? 'rgba(26,26,32,0.78)'
                  : '#1c1c20'
                : isGlass
                  ? 'rgba(255,255,255,0.78)'
                  : '#ffffff',
            }}
          >
            <span
              className="pointer-events-none absolute inset-y-0 left-0 w-[56%]"
              style={{
                background: isDark ? 'rgba(129, 140, 248, 0.25)' : 'rgba(99, 102, 241, 0.16)',
              }}
            />
            <span className="relative z-10 h-1.5 w-8 rounded-full bg-current opacity-35" />
            <span
              className="relative z-10 h-2 w-2 rounded-full"
              style={{ background: isDark ? '#F5F5F7' : '#111111' }}
            />
            <span className="relative z-10 h-1 w-5 rounded-full bg-current opacity-25" />
          </div>
        </div>
      </div>

      {/* Label + Checkmark */}
      <div className="flex items-center justify-between gap-2 px-0.5">
        <div className="min-w-0">
          <p className="truncate text-[12.5px] font-semibold text-[#111111] dark:text-[#F5F5F7]">
            {title}
          </p>
          <p className="truncate text-[11px] text-[#6E6E73] dark:text-[#98989F]">{subtitle}</p>
        </div>
        <span
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition ${
            selected
              ? 'bg-[#111111] text-white dark:bg-[#F5F5F7] dark:text-[#111111]'
              : 'border border-black/15 text-transparent dark:border-white/15'
          }`}
        >
          <Check size={11} strokeWidth={2.6} />
        </span>
      </div>
    </button>
  );
};
