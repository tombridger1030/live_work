import { expect, test } from "bun:test";
import { isQuietHour, isQuietNow } from "@/lib/time";

test("isQuietHour spans midnight–4am and resumes at 5am", () => {
  expect(isQuietHour(23)).toBe(false); // 11pm still counts (working day runs to midnight)
  expect(isQuietHour(0)).toBe(true); // midnight closes the day
  expect(isQuietHour(4)).toBe(true); // 4am block removed
  expect(isQuietHour(5)).toBe(false); // capture resumes at 5am, ahead of the 5:45 clock-in
});

test("isQuietNow evaluates the hour in the given time zone", () => {
  // 10:00 UTC is 03:00 in America/Vancouver (PDT) → inside the quiet window.
  expect(isQuietNow(new Date("2026-06-16T10:00:00Z"), "America/Vancouver")).toBe(true);
  // 16:00 UTC is 09:00 in America/Vancouver → outside it.
  expect(isQuietNow(new Date("2026-06-16T16:00:00Z"), "America/Vancouver")).toBe(false);
});
