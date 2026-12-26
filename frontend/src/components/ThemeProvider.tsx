"use client";

/**
 * Light-first theme context backed by `localStorage` (`placementpulse-theme`).
 * Deliberately ignores OS `prefers-color-scheme: dark` so first-time visitors always land in Light Mode.
 * Initial state is fixed to `"light"` for deterministic SSR/CSR hydration, syncing stored preference
 * in a deferred `useEffect`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "placementpulse-theme";

interface ThemeContextValue {
  theme: Theme;
  setTheme: (next: Theme) => void;
  toggleTheme: () => void;
  mounted: boolean;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

/** Toggle Tailwind's class-based `.dark` flag on the root `<html>` element. */
function applyThemeClass(next: Theme) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (next === "dark") {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  // Always initialize to "light" for deterministic SSR/CSR hydration
  const [theme, setThemeState] = useState<Theme>("light");
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const stored = localStorage.getItem(THEME_STORAGE_KEY);
        const resolved: Theme = stored === "dark" ? "dark" : "light";
        setThemeState(resolved);
        applyThemeClass(resolved);
      } catch {
        applyThemeClass("light");
      } finally {
        setMounted(true);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const setTheme = useCallback((next: Theme) => {
    setThemeState(next);
    applyThemeClass(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => {
      const next: Theme = prev === "dark" ? "light" : "dark";
      applyThemeClass(next);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, setTheme, toggleTheme, mounted }}>
      {children}
    </ThemeContext.Provider>
  );
}

/** Consume the active theme (`light` | `dark`), setters, and hydration `mounted` flag. */
export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used inside <ThemeProvider />");
  }
  return ctx;
}
