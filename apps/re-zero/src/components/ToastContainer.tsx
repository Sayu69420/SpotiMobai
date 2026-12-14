import React from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { stripEmojis, type ToastLevel } from '@kaijin-re-zero/shared';
import { useUiStore } from '@/store/useUiStore';

const levelIcon = (level: ToastLevel) => {
  switch (level) {
    case 'success':
      return <CheckCircle2 size={15} className="text-emerald-600 dark:text-emerald-400 shrink-0" />;
    case 'warning':
      return <AlertTriangle size={15} className="text-amber-600 dark:text-amber-400 shrink-0" />;
    case 'error':
      return <AlertCircle size={15} className="text-rose-600 dark:text-rose-400 shrink-0" />;
    default:
      return <Info size={15} className="text-[#111111] dark:text-[#F5F5F7] shrink-0" />;
  }
};

export const ToastContainer: React.FC = () => {
  const toasts = useUiStore((s) => s.toasts);
  const dismissToast = useUiStore((s) => s.dismissToast);

  return (
    <div className="pointer-events-none fixed bottom-[106px] right-5 z-[130] flex flex-col items-end gap-2">
      <AnimatePresence initial={false}>
        {toasts.map((toast) => (
          <motion.div
            key={toast.id}
            layout
            initial={{ opacity: 0, y: 14, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.94 }}
            transition={{ type: 'spring', stiffness: 440, damping: 32 }}
            className="pointer-events-auto rz-pill rz-popover flex max-w-[350px] items-center gap-2.5 overflow-hidden rounded-full px-3.5 py-2 text-[13px] font-medium text-[#111111] dark:text-[#F5F5F7]"
          >
            {levelIcon(toast.level)}
            <span className="truncate">{stripEmojis(toast.message) || toast.message}</span>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              className="ml-1 rounded-full p-0.5 text-[#6E6E73] hover:bg-black/5 hover:text-[#111111] dark:text-[#98989F] dark:hover:bg-white/10 dark:hover:text-white transition"
              aria-label="Dismiss notification"
            >
              <X size={13} />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
};
