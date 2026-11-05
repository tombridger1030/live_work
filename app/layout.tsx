import "@heroui/styles/css";
import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import { headers } from "next/headers";
import { TopNav } from "@/components/TopNav";
import { isOwnerReadAuthorized } from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import "./globals.css";

export const metadata: Metadata = {
  title: "tally",
  description: "Public desk-presence accountability status."
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const owner = isOwnerReadAuthorized(new Request("http://layout.local", { headers: await headers() }), getOptionalEnv("OWNER_SECRET"));
  return (
    <html lang="en" className={`${GeistSans.className} dark`}>
      <body className="min-h-screen bg-background text-foreground antialiased">
        <TopNav owner={owner} />
        {children}
      </body>
    </html>
  );
}
