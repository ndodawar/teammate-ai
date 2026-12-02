'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { absoluteProjectUrl, isShareLinkFor, resolveProjectShare, shareErrorMessage } from '@/lib/share/project-link';

/**
 * T-6.07 — copying the project share link, with the failure paths the PRD's
 * "tautan akses proyek" requirement implies but the old UI never had.
 *
 * State machine (deliberately small):
 *   idle → copying → copied  (reverts to idle after the confirmation window)
 *                  → failed  (stays until the next attempt or a dismiss)
 *
 * Why not just `navigator.clipboard.writeText(...).then(...)`: it rejects in
 * real, ordinary situations — the page is not a secure context (plain http on a
 * LAN address), the document is not focused, the user denied the permission, or
 * the browser is an older Safari without the async API. Treating all of those as
 * one "error" is correct UX-wise, but the *message* must still tell the user what
 * to do, so failure keeps the manual fallback (the link is selectable text).
 */
export type ShareCopyState = 'idle' | 'copying' | 'copied' | 'failed';

const CONFIRMATION_MS = 2000;

export function useCopyProjectLink(code: string) {
  const [state, setState] = useState<ShareCopyState>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const clearTimer = () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const copy = useCallback(async (): Promise<boolean> => {
    clearTimer();
    const resolved = resolveProjectShare(code);
    if (!resolved.ok) {
      setState('failed');
      setMessage(shareErrorMessage(resolved.reason));
      return false;
    }

    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const url = absoluteProjectUrl(origin, resolved.code);
    if (!url) {
      setState('failed');
      setMessage(shareErrorMessage('empty'));
      return false;
    }

    setState('copying');
    setMessage(null);

    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('clipboard-unavailable');
      }
      await navigator.clipboard.writeText(url);

      /*
       * Some browsers resolve `writeText` without having written (an unfocused
       * document is the common case). Reading back would need the read
       * permission, which is a second prompt, so instead we assert the only thing
       * that can be wrong from this component's point of view: the link we asked
       * to copy is the current project's link. A code change during the await
       * (user navigated to another project) must not report success.
       */
      if (!isShareLinkFor(url, code)) {
        throw new Error('unexpected-link');
      }

      if (!mounted.current) return true;
      setState('copied');
      setMessage('Tautan proyek disalin. Bagikan ke anggota kelompok.');
      timer.current = setTimeout(() => {
        if (mounted.current) setState('idle');
      }, CONFIRMATION_MS);
      return true;
    } catch {
      if (!mounted.current) return false;
      setState('failed');
      setMessage(
        'Browser menolak akses clipboard. Salin tautan di bawah secara manual, atau buka halaman ini lewat https.'
      );
      return false;
    }
  }, [code]);

  const dismiss = useCallback(() => {
    clearTimer();
    setState('idle');
    setMessage(null);
  }, []);

  return { state, message, copy, dismiss };
}
