import type { Metadata } from "next";
import { headers } from "next/headers";
import { PlanOwnerGate } from "@/components/PlanOwnerGate";
import { PlanPage } from "@/components/PlanPage";
import { isOwnerReadAuthorized } from "@/lib/auth";
import { getOptionalEnv } from "@/lib/env";
import { loadPlanPage } from "@/lib/plan-server";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "plan · tally", robots: { index: false, follow: false } };

/**
 * The owner's week. The public site serves this route too, so the owner check
 * comes before any plan data is read; everyone else gets only the unlock form.
 */
export default async function Plan({ searchParams }: { searchParams: Promise<{ week?: string; view?: string }> }) {
  const request = new Request("http://plan.local", { headers: await headers() });
  if (!isOwnerReadAuthorized(request, getOptionalEnv("OWNER_SECRET"))) return <PlanOwnerGate />;
  const { week, view } = await searchParams;
  const data = await loadPlanPage(new Date(), week);
  return <PlanPage key={data.weekStart} data={data} initialView={view === "evening" ? "evening" : "week"} />;
}
