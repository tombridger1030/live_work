# Four outreach targets

Tom, 2026-11-14: "all that matters for outreach is how many cold emails we got
out (goal is 300/day) / linkedin requests = 50 x 5 (250/week) / linkedin follow
ups = every single one within 24hrs of accepting / warm reach outs = 25/day".

From the week of Monday, Nov 16, 2026, every week resolves to these targets
whatever goal is saved, the way the 70-hour goal applies from Nov 2. Earlier
weeks keep the goals and scores they earned.

- Cold emails (`emailsSent`): 300 every day, weekends included. A short day
  does not roll forward, like hours since Nov 4. Emails stop being a weekly
  bonus because they now count toward each day.
- LinkedIn requests (`connectionRequests`): 250 a week, paced 50 a weekday with
  the existing weekend catch-up.
- LinkedIn follow-ups (`linkedinMessages`, the first message to someone who
  accepted): every accept is owed one the day after it, through the existing
  grace-day rule ([acceptance grace day](2026-10-15-acceptance-grace-day.md)).
  Daily counts cannot see hours, so "within 24 hours" means by the end of the
  next day.
- Warm reach-outs (`warmReachouts`, new): 25 every day. Stored in the
  `outreach_counts` JSON and the Blob overlay like the other per-channel counts,
  so no schema change.

The outreach share of a day's score (50 points) is the mean of the four, each
capped at its own number, so 300 emails never outweigh 50 requests. Nothing
owed counts as met. The week's share is the mean of emails, requests, and warm
reach-outs against the week's totals (2,100, 250, 175).

LinkedIn 2nd touches, replies, meetings, and email follow-ups no longer score
or show in the day report. Their stored numbers stay, and a day that has one
still shows it under "Other counts". The board's Outreach panel shows today's
four targets instead of the funnel, and the weekly goals editor is gone because
no goal it could save would apply.
