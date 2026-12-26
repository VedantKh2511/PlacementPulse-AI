"use client";

/**
 * Legacy top-bar navigation component (superseded by `AppShell.tsx`).
 * Retained for reference; not mounted by `layout.tsx`.
 */
import { useState } from "react";
import Link from "next/link";
import { Activity, History, LogOut, X } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";

function GoogleIcon() {
  return (
    <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.85-.08-1.68-.22-2.48H12v4.69h6.44a5.5 5.5 0 0 1-2.39 3.61v3h3.87c2.26-2.08 3.57-5.15 3.57-8.82Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.11A12 12 0 0 0 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.29a7.2 7.2 0 0 1 0-4.58V6.6H1.28a12 12 0 0 0 0 10.8l4-3.11Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.43-3.43C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.6l4 3.11C6.23 6.87 8.88 4.76 12 4.76Z"
      />
    </svg>
  );
}

export function Navbar() {
  const { user, loading, error, isConfigured, signIn, signOut, clearError } =
    useAuth();
  const [avatarBroken, setAvatarBroken] = useState(false);

  const initials =
    user?.displayName
      ?.split(" ")
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join("") ||
    user?.email?.[0]?.toUpperCase() ||
    "U";

  return (
    <header className="sticky top-0 z-40 border-b border-slate-800/80 bg-[#090d16]/85 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
        <Link href="/" className="group flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-cyan-500/20 to-emerald-500/20 ring-1 ring-cyan-400/30 transition group-hover:ring-cyan-300/60">
            <Activity className="h-5 w-5 text-cyan-400" />
          </div>
          <div className="flex flex-col leading-tight">
            <span className="text-sm font-semibold tracking-tight text-slate-100 sm:text-base">
              Placement<span className="text-cyan-400">Pulse</span> AI
            </span>
            <span className="hidden text-[11px] font-medium text-slate-400 sm:inline">
              Gap &amp; Grill Mock Interview Studio
            </span>
          </div>
        </Link>

        <div className="flex items-center gap-3">
          <Link
            href="/history"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-cyan-500/40 hover:bg-slate-800 hover:text-white"
          >
            <History className="h-3.5 w-3.5 text-cyan-400" />
            <span>History</span>
          </Link>

          {loading ? (
            <div className="h-9 w-36 animate-pulse rounded-lg bg-slate-800/80" />
          ) : user ? (
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2.5 rounded-full border border-slate-800 bg-slate-900/80 py-1 pl-1 pr-3">
                {user.photoURL && !avatarBroken ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={user.photoURL}
                    alt={user.displayName ?? "User avatar"}
                    referrerPolicy="no-referrer"
                    onError={() => setAvatarBroken(true)}
                    className="h-7 w-7 rounded-full object-cover ring-1 ring-slate-700"
                  />
                ) : (
                  <div className="flex h-7 w-7 items-center justify-center rounded-full bg-cyan-500/20 text-xs font-semibold text-cyan-300 ring-1 ring-cyan-500/30">
                    {initials}
                  </div>
                )}
                <span className="hidden max-w-[160px] truncate text-sm font-medium text-slate-200 sm:inline">
                  {user.displayName || user.email}
                </span>
              </div>

              <button
                type="button"
                onClick={() => void signOut()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/70 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:bg-slate-800 hover:text-white"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Sign out</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void signIn()}
              disabled={!isConfigured}
              title={
                isConfigured
                  ? "Sign in with Google to save interview sessions"
                  : "Add NEXT_PUBLIC_FIREBASE_* values to frontend/.env.local"
              }
              className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm font-medium text-slate-100 shadow-sm transition hover:border-cyan-500/50 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <GoogleIcon />
              <span>Sign in with Google</span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="border-t border-rose-500/30 bg-rose-950/60 px-4 py-2 text-xs text-rose-200">
          <div className="mx-auto flex max-w-7xl items-center justify-between gap-3">
            <span>Auth error: {error}</span>
            <button
              type="button"
              onClick={clearError}
              className="cursor-pointer rounded p-0.5 text-rose-300 hover:bg-rose-900/60 hover:text-white"
              aria-label="Dismiss auth error"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </header>
  );
}
