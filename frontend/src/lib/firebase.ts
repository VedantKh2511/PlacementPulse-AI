/**
 * Client-side Firebase bootstrap (Google Auth + Cloud Firestore).
 * Guarded by `typeof window !== "undefined"` and `isFirebaseConfigured` so SSR builds and
 * unconfigured local environments never throw during module evaluation.
 */
import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  type Auth,
  type User,
} from "firebase/auth";
import { getFirestore, type Firestore } from "firebase/firestore";

// Read public client-side Firebase keys injected at build time from frontend/.env.local
const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? "",
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? "",
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "",
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ?? "",
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID ?? "",
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID ?? "",
};

export const isFirebaseConfigured = Boolean(
  firebaseConfig.apiKey &&
    firebaseConfig.authDomain &&
    firebaseConfig.projectId &&
    firebaseConfig.appId
);

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;

// Only initialize Firebase in the browser when all required public keys are present
if (typeof window !== "undefined" && isFirebaseConfigured) {
  app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
}

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

/** Open a Google Sign-In popup and return the authenticated Firebase User. */
export async function signInWithGoogle(): Promise<User> {
  if (!auth) {
    throw new Error(
      "Firebase is not configured. Check your NEXT_PUBLIC_FIREBASE_* values in frontend/.env.local."
    );
  }
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

/** Sign the current candidate out of Firebase Auth (no-op if unconfigured). */
export async function signOutUser(): Promise<void> {
  if (!auth) return;
  await signOut(auth);
}

export { app, auth, db };
