import { z } from "zod";

// One line of the TallyActivity spool (agent/activity/TallyActivity.swift), schemaVersion 1.
// Every key is always present. null means the Mac could not tell, never zero.

const idleSeconds = z.number().finite().nonnegative();
const count = z.number().int().nonnegative().nullable();
const AX_SECURE_TEXT_FIELD = "AXSecureTextField";

export const activitySampleSchema = z.object({
  schemaVersion: z.literal(1),
  ts: z.string().datetime({ precision: 3 }),
  appBundleId: z.string().nullable(),
  appName: z.string().nullable(),
  windowTitle: z.string().nullable(),
  focusedRole: z.string().nullable(),
  browserUrl: z.string().nullable(),
  keyIdleSec: idleSeconds,
  mouseIdleSec: idleSeconds,
  scrollIdleSec: idleSeconds,
  audioPlaying: z.boolean(),
  keysCount: count,
  backspacesCount: count,
  clicksCount: count,
  scrollsCount: count,
  redacted: z.boolean(),
}).strict().superRefine((sample, context) => {
  const counts = [sample.keysCount, sample.backspacesCount, sample.clicksCount, sample.scrollsCount];
  if (counts.some((value) => value === null) && counts.some((value) => value !== null)) {
    context.addIssue({ code: "custom", message: "Input counts are all known or all null" });
  }
  if (sample.keysCount !== null && sample.backspacesCount !== null && sample.backspacesCount > sample.keysCount) {
    context.addIssue({ code: "custom", message: "Backspaces are a subset of keys" });
  }
  if (sample.focusedRole === AX_SECURE_TEXT_FIELD && !sample.redacted) {
    context.addIssue({ code: "custom", message: "A password field must be redacted" });
  }
  if (sample.redacted && (sample.windowTitle !== null || sample.browserUrl !== null)) {
    context.addIssue({ code: "custom", message: "A redacted sample carries no window title or URL" });
  }
});

export type ActivitySample = z.infer<typeof activitySampleSchema>;

/** Parses one complete spool line (without its newline). Throws on anything off-contract. */
export function parseSpoolLine(line: string): ActivitySample {
  return activitySampleSchema.parse(JSON.parse(line));
}
