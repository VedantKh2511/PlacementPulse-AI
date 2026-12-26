"use client";

/**
 * Adaptive navigation shell wrapping every route:
 * - Desktop (`lg` >= 1024px): persistent collapsible left sidebar (248px expanded / 72px icon rail)
 *   persisted in `localStorage`, plus bottom Light/Dark toggle and Google Auth controls.
 * - Mobile/Tablet (`< 1024px`): slim 3-element sticky top bar with slide-over navigation drawer
 *   (Escape-closable, body scroll-locked while open, auto-closes on route transitions).
 */
import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  Award,
  FileSearch,
  LogOut,
  Menu,
  Mic,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Sun,
  TrendingUp,
  X,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { useTheme } from "@/components/ThemeProvider";

const SIDEBAR_STORAGE_KEY = "placementpulse-sidebar-collapsed";

const NAV_ITEMS = [
  { href: "/", label: "Blueprint Setup", icon: FileSearch },
  { href: "/interview", label: "Interview Studio", icon: Mic },
  { href: "/results", label: "Scorecard", icon: Award },
  { href: "/history", label: "Progress History", icon: TrendingUp },
] as const;

function GoogleIcon() {
  return (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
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

function BrandMark() {
  return (
    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand-solid text-white shadow-sm shadow-teal-600/25 dark:text-slate-950 dark:shadow-teal-400/20">
      <Activity className="h-5 w-5" />
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { theme, setTheme, toggleTheme, mounted } = useTheme();
  const { user, loading: authLoading, error: authError, isConfigured, signIn, signOut, clearError } =
    useAuth();

  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [avatarBroken, setAvatarBroken] = useState(false);

  // Persist sidebar preference without hydration mismatch
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        if (localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true") {
          setCollapsed(true);
        }
      } catch {
        // ignore
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  // Auto-close mobile drawer on route change
  useEffect(() => {
    const timer = window.setTimeout(() => setDrawerOpen(false), 0);
    return () => window.clearTimeout(timer);
  }, [pathname]);

  // Escape key & body scroll lock for mobile drawer
  useEffect(() => {
    if (!drawerOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [drawerOpen]);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const initials =
    user?.displayName
      ?.split(" ")
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join("") ||
    user?.email?.[0]?.toUpperCase() ||
    "U";

  const isRouteActive = (href: string) =>
    href === "/" ? pathname === "/" : pathname.startsWith(href);

  const renderDockControls = (isCompactRail: boolean) => (
    <div className="space-y-3 border-t border-slate-200 p-3 dark:border-slate-800/80">
      {/* Light / Dark Theme Toggle */}
      {isCompactRail ? (
        <button
          type="button"
          onClick={toggleTheme}
          title={
            mounted && theme === "dark"
              ? "Switch to Light Mode"
              : "Switch to Dark Mode"
          }
          aria-label="Toggle color theme"
          className="flex h-10 w-full cursor-pointer items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-700 transition hover:border-slate-300 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          {mounted && theme === "dark" ? (
            <Moon className="h-4 w-4 text-cyan-400" />
          ) : (
            <Sun className="h-4 w-4 text-amber-500" />
          )}
        </button>
      ) : (
        <div
          className="grid grid-cols-2 gap-1 rounded-xl border border-slate-300 bg-slate-200/80 p-1 dark:border-slate-700 dark:bg-slate-950/90"
          role="group"
          aria-label="Color theme"
        >
          <button
            type="button"
            onClick={() => setTheme("light")}
            className={`inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
              !mounted || theme === "light"
                ? "bg-white text-slate-900 shadow-sm ring-1 ring-slate-300/90 dark:bg-slate-800 dark:text-white dark:ring-slate-600"
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
          >
            <Sun className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
            <span>Light</span>
          </button>
          <button
            type="button"
            onClick={() => setTheme("dark")}
            className={`inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
              mounted && theme === "dark"
                ? "bg-slate-800 text-white shadow-sm ring-1 ring-indigo-400/50"
                : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
            }`}
          >
            <Moon className="h-3.5 w-3.5 text-indigo-600 dark:text-sky-400" />
            <span>Dark</span>
          </button>
        </div>
      )}

      {/* Auth Control */}
      {authLoading ? (
        <div className="h-10 w-full animate-pulse rounded-xl bg-slate-200/80 dark:bg-slate-800/80" />
      ) : user ? (
        isCompactRail ? (
          <button
            type="button"
            onClick={() => void signOut()}
            title={`Signed in as ${user.displayName || user.email} — Click to sign out`}
            aria-label="Sign out"
            className="flex h-10 w-full cursor-pointer items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-rose-500/40 dark:hover:bg-rose-950/40 dark:hover:text-rose-300"
          >
            {user.photoURL && !avatarBroken ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={user.photoURL}
                alt={user.displayName ?? "User avatar"}
                referrerPolicy="no-referrer"
                onError={() => setAvatarBroken(true)}
                className="h-6 w-6 rounded-full object-cover ring-1 ring-slate-300 dark:ring-slate-700"
              />
            ) : (
              <span className="text-xs font-bold text-teal-700 dark:text-cyan-300">
                {initials}
              </span>
            )}
          </button>
        ) : (
          <div className="rounded-xl border border-slate-200 bg-white p-2.5 shadow-sm dark:border-slate-800 dark:bg-slate-900/80 dark:shadow-none">
            <div className="flex items-center gap-2.5">
              {user.photoURL && !avatarBroken ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={user.photoURL}
                  alt={user.displayName ?? "User avatar"}
                  referrerPolicy="no-referrer"
                  onError={() => setAvatarBroken(true)}
                  className="h-8 w-8 shrink-0 rounded-full object-cover ring-1 ring-slate-200 dark:ring-slate-700"
                />
              ) : (
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-teal-600/15 text-xs font-bold text-teal-700 ring-1 ring-teal-600/25 dark:bg-cyan-500/20 dark:text-cyan-300 dark:ring-cyan-500/30">
                  {initials}
                </div>
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                  {user.displayName || "Candidate"}
                </p>
                <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                  {user.email}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void signOut()}
                title="Sign out"
                aria-label="Sign out"
                className="cursor-pointer rounded-lg p-1.5 text-slate-500 transition hover:bg-rose-50 hover:text-rose-600 dark:text-slate-400 dark:hover:bg-rose-950/50 dark:hover:text-rose-300"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </div>
        )
      ) : isCompactRail ? (
        <button
          type="button"
          onClick={() => void signIn()}
          disabled={!isConfigured}
          title="Sign in with Google"
          aria-label="Sign in with Google"
          className="flex h-10 w-full cursor-pointer items-center justify-center rounded-xl border border-slate-200 bg-white shadow-sm transition hover:border-teal-500/50 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-cyan-500/50 dark:hover:bg-slate-800"
        >
          <GoogleIcon />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void signIn()}
          disabled={!isConfigured}
          className="inline-flex min-h-[42px] w-full cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 shadow-sm transition hover:border-teal-500/50 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:border-cyan-500/50 dark:hover:bg-slate-800"
        >
          <GoogleIcon />
          <span>Sign in with Google</span>
        </button>
      )}
    </div>
  );

  return (
    <div className="flex min-h-dvh w-full overflow-x-clip">
      {/* Desktop Persistent Collapsible Sidebar (lg >= 1024px) */}
      <aside
        className={`sticky top-0 z-30 hidden h-dvh shrink-0 flex-col border-r border-slate-300/85 bg-white shadow-xs transition-[width] duration-200 lg:flex dark:border-slate-800/90 dark:bg-[#080d18]/95 dark:shadow-none ${
          collapsed ? "w-[72px]" : "w-[248px]"
        }`}
      >
        {/* Sidebar Header */}
        <div
          className={`flex h-16 shrink-0 items-center border-b border-slate-200 px-3 dark:border-slate-800/80 ${
            collapsed ? "justify-center" : "justify-between"
          }`}
        >
          {!collapsed && (
            <Link
              href="/"
              className="flex min-w-0 items-center gap-2.5 overflow-hidden"
            >
              <BrandMark />
              <span className="truncate whitespace-nowrap text-[15px] font-bold tracking-tight text-slate-900 dark:text-white">
                Placement<span className="text-teal-600 dark:text-cyan-400">Pulse</span>{" "}
                AI
              </span>
            </Link>
          )}
          <button
            type="button"
            onClick={toggleCollapsed}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        </div>

        {/* Nav Items */}
        <nav className="flex-1 space-y-1.5 overflow-y-auto p-3" aria-label="Primary">
          {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
            const active = isRouteActive(href);
            return (
              <Link
                key={href}
                href={href}
                title={collapsed ? label : undefined}
                className={`group relative flex items-center gap-3 whitespace-nowrap rounded-xl px-3 py-2.5 text-sm transition ${
                  collapsed ? "justify-center px-0" : ""
                } ${
                  active
                    ? "border border-brand-border bg-brand-strong font-semibold text-brand-ink shadow-2xs"
                    : "border border-transparent font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/70 dark:hover:text-slate-100"
                }`}
              >
                {active && (
                  <span className="absolute left-0 top-2 bottom-2 w-1 rounded-r-full bg-brand-solid" />
                )}
                <Icon
                  className={`h-[18px] w-[18px] shrink-0 ${
                    active
                      ? "text-brand-ink"
                      : "text-slate-500 group-hover:text-slate-800 dark:text-slate-500 dark:group-hover:text-slate-200"
                  }`}
                />
                {!collapsed && <span className="truncate">{label}</span>}
              </Link>
            );
          })}
        </nav>

        {/* Bottom Dock */}
        {renderDockControls(collapsed)}
      </aside>

      {/* Content Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile & Tablet Slim Sticky Top Bar (< 1024px) — strictly 3 balanced elements */}
        <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between border-b border-slate-200 bg-white/90 px-4 backdrop-blur-xl lg:hidden dark:border-slate-800/80 dark:bg-[#080d18]/90">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open navigation menu"
            className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Menu className="h-5 w-5" />
          </button>

          <Link
            href="/"
            className="flex min-w-0 items-center gap-2 overflow-hidden"
          >
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-teal-600/10 text-teal-700 ring-1 ring-teal-600/25 dark:bg-cyan-500/15 dark:text-cyan-400 dark:ring-cyan-400/30">
              <Activity className="h-4 w-4" />
            </div>
            <span className="truncate whitespace-nowrap text-sm font-bold tracking-tight text-slate-900 dark:text-white">
              Placement<span className="text-teal-600 dark:text-cyan-400">Pulse</span>
            </span>
          </Link>

          <button
            type="button"
            onClick={toggleTheme}
            aria-label="Toggle color theme"
            className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-700 transition hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            {mounted && theme === "dark" ? (
              <Moon className="h-4 w-4 text-cyan-400" />
            ) : (
              <Sun className="h-4 w-4 text-amber-500" />
            )}
          </button>
        </header>

        {/* Auth Error Banner */}
        {authError && (
          <div className="border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800 dark:border-rose-500/30 dark:bg-rose-950/60 dark:text-rose-200">
            <div className="mx-auto flex max-w-[1680px] items-center justify-between gap-3">
              <span>Auth error: {authError}</span>
              <button
                type="button"
                onClick={clearError}
                className="cursor-pointer rounded p-0.5 text-rose-600 hover:bg-rose-100 dark:text-rose-300 dark:hover:bg-rose-900/60"
                aria-label="Dismiss auth error"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Main Scrollable Area */}
        <main className="min-w-0 flex-1 pb-[max(2rem,env(safe-area-inset-bottom))]">
          {children}
        </main>
      </div>

      {/* Mobile Slide-Over Navigation Drawer */}
      {drawerOpen && (
        <div
          className="fixed inset-0 z-50 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <div
            className="fixed inset-0 bg-slate-950/45 backdrop-blur-xs transition-opacity dark:bg-black/70"
            onClick={() => setDrawerOpen(false)}
          />
          <aside className="relative z-10 flex h-dvh w-[280px] max-w-[85vw] flex-col border-r border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-[#090e1a]">
            <div className="flex h-14 shrink-0 items-center justify-between border-b border-slate-200 px-4 dark:border-slate-800/80">
              <Link
                href="/"
                onClick={() => setDrawerOpen(false)}
                className="flex min-w-0 items-center gap-2.5"
              >
                <BrandMark />
                <span className="truncate whitespace-nowrap text-sm font-bold tracking-tight text-slate-900 dark:text-white">
                  Placement<span className="text-teal-600 dark:text-cyan-400">Pulse</span> AI
                </span>
              </Link>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close navigation menu"
                className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <nav className="flex-1 space-y-1.5 overflow-y-auto p-3" aria-label="Mobile navigation">
              {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
                const active = isRouteActive(href);
                return (
                  <Link
                    key={href}
                    href={href}
                    onClick={() => setDrawerOpen(false)}
                    className={`flex min-h-[44px] items-center gap-3 whitespace-nowrap rounded-xl border px-3.5 py-2.5 text-sm transition ${
                      active
                        ? "border-brand-border bg-brand-strong font-semibold text-brand-ink shadow-2xs"
                        : "border-transparent font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800/70"
                    }`}
                  >
                    <Icon
                      className={`h-[18px] w-[18px] shrink-0 ${
                        active
                          ? "text-brand-ink"
                          : "text-slate-500 dark:text-slate-500"
                      }`}
                    />
                    <span>{label}</span>
                  </Link>
                );
              })}
            </nav>

            {renderDockControls(false)}
          </aside>
        </div>
      )}
    </div>
  );
}
