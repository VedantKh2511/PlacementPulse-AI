/**
 * Root Next.js App Router layout.
 * Loads Geist fonts, injects a synchronous anti-FOUC script so Light Mode renders by default
 * (applying `.dark` ONLY when explicitly saved in localStorage), and mounts Theme, Auth,
 * and responsive AppShell providers across all routes.
 */
import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Script from "next/script";
import { AppShell } from "@/components/AppShell";
import { AuthProvider } from "@/components/AuthProvider";
import { ThemeProvider } from "@/components/ThemeProvider";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "PlacementPulse AI — Voice Mock Interview & Gap Analyzer",
  description:
    "AI-powered Resume + JD Gap & Grill analyzer and live voice mock interview coach.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

// Synchronous beforeInteractive script avoids a flash of wrong theme on reload; suppressHydrationWarning on <html> allows `.dark` class mutation prior to React hydration.
const antiFoucScript = `(function(){try{var t=localStorage.getItem('placementpulse-theme');if(t==='dark'){document.documentElement.classList.add('dark');}else{document.documentElement.classList.remove('dark');}}catch(e){document.documentElement.classList.remove('dark');}})();`;

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        <Script id="placementpulse-anti-fouc" strategy="beforeInteractive">
          {antiFoucScript}
        </Script>
      </head>
      <body className="min-h-dvh bg-[var(--canvas)] text-[var(--ink)] selection:bg-teal-500/25 selection:text-teal-950 dark:selection:bg-cyan-500/30 dark:selection:text-cyan-100">
        <ThemeProvider>
          <AuthProvider>
            <AppShell>{children}</AppShell>
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
