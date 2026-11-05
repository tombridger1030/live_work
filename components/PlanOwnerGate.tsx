"use client";

import { useRouter } from "next/navigation";
import { LedgerOwnerAccess } from "@/components/LedgerOwnerAccess";

/** The only thing a visitor without an owner session sees on /plan. */
export function PlanOwnerGate() {
  const router = useRouter();
  async function authenticate(secret: string) {
    const response = await fetch("/api/ledger/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret }),
    });
    if (response.status === 429) throw new Error("AUTH_RATE_LIMITED");
    if (!response.ok) throw new Error("AUTH_FAILED");
    router.refresh();
  }
  return (
    <main className="mx-auto max-w-md px-5 py-16">
      <h1 className="mb-4 text-xl font-medium">This page is private</h1>
      <LedgerOwnerAccess
        onAuthenticate={authenticate}
        title="Sign in once on this device."
        detail="It stays signed in for a year. On your Mac, Open plan in the menu bar signs you in without this."
        action="Sign in"
      />
    </main>
  );
}
