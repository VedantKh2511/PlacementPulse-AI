"use client";

/**
 * Firebase Google Auth context shared across the app shell, scorecard saving, and history pages.
 * Initializes `loading` identically (`true`) on server and client to avoid hydration mismatches,
 * caps auth resolution at 2.5s when offline/slow, and silently ignores user-closed Google popups.
 */
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { onAuthStateChanged, type User } from "firebase/auth";
import {
  auth,
  isFirebaseConfigured,
  signInWithGoogle,
  signOutUser,
} from "@/lib/firebase";

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  error: string | null;
  isConfigured: boolean;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!auth) {
      const timer = window.setTimeout(() => {
        setLoading(false);
      }, 0);
      return () => window.clearTimeout(timer);
    }
    // Safety cap so slow/offline auth resolution never leaves the skeleton indefinitely
    const safetyTimer = window.setTimeout(() => {
      setLoading(false);
    }, 2500);
    const unsubscribe = onAuthStateChanged(
      auth,
      (nextUser) => {
        window.clearTimeout(safetyTimer);
        setUser(nextUser);
        setLoading(false);
      },
      (err) => {
        window.clearTimeout(safetyTimer);
        setError(err.message);
        setLoading(false);
      }
    );
    return () => {
      window.clearTimeout(safetyTimer);
      unsubscribe();
    };
  }, []);

  const signIn = async () => {
    setError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code: unknown }).code)
          : "";
      // Silently ignore when the candidate closes or cancels the Google popup
      if (
        code === "auth/popup-closed-by-user" ||
        code === "auth/cancelled-popup-request"
      ) {
        return;
      }
      const msg =
        err instanceof Error ? err.message : "Failed to sign in with Google.";
      setError(msg);
    }
  };

  const signOut = async () => {
    setError(null);
    try {
      await signOutUser();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to sign out.";
      setError(msg);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        error,
        isConfigured: isFirebaseConfigured,
        signIn,
        signOut,
        clearError: () => setError(null),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

/** Consume Firebase Auth state (`user`, `loading`, `error`) and sign-in/out actions. */
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside <AuthProvider />");
  }
  return ctx;
}
