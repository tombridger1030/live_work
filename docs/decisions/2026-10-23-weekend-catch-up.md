# Weekend catch-up, Sunday at half

Replaces the catch-up bar in
[2026-10-08-weekday-outreach-pipeline.md](2026-10-08-weekday-outreach-pipeline.md).
Weekends stay unscored (Oct 9 amendment); everything else in that record and
in the Oct 13-15 touch records stands.

## Problem

Friday 2026-10-23, the week of Oct 19 stood at 54 of 200 connection requests
and production asked for 146 that day. The bar spread what was left over the
weekdays left only, so a shortfall piled onto the end of the week: Wed 54,
Thu 80, Fri 146. The owner works all day Saturday and half of Sunday, and
wanted the shortfall spread over Friday, Saturday, and Sunday.

The owner's own split was Fri 60, Sat 60, Sun 24 = 144, two short of 146, with
Sunday at 40% of a full day rather than half.

## Founder decisions (2026-10-23)

- Decision 1 = A: an even share over the days left, Saturday a full day,
  Sunday half, but a weekday never asks below the planned pace (goal / 5).
  The floor was Claude's addition; without it a fresh Monday would ask 31 of
  200, because Saturday would join the plan.
- Decision 2 = A: Sunday counts half for hours too.
- Decision 3 = A: owed sends (1st touches, 2nd touches, replies) are not
  spread over the weekend. They stay fully due each weekday.
- Decision 4 = A (2026-10-24): a weekend day's hours ask stops at 15 h, what
  the 8am to 11pm window can count. Weekday bars are not capped.
- Defaults stated and not objected to: weekends stay unscored and show the
  catch-up number; Telegram checkpoints stay weekday-only; the rule applies to
  every week, since scores are derived.

## Contracts

### Catch-up bar (`lib/outreach-pace.ts`, `catchUpBar`)

```text
DAY_WEIGHTS (Mon..Sun) = 1 1 1 1 1 1 0.5
R          = max(0, weeklyGoal - loggedEarlierThisWeek)
evenShare  = R x weight(day) / sum(weight(day..Sun))

plan "weekdays" (outreach), Mon..Fri:  max(min(goal / 5, R / weekdaysLeft), evenShare)
plan "weekdays", Sat or Sun:           evenShare           (Sun = R)
plan "week" (hours), every day:        evenShare
rounded up at `decimals` (0 for counts, 1 for hours)
```

The Oct 19 week, 200 requests, logged 40, 0, 0, 14:

| Day | Left | Old bar | New bar |
| --- | ---- | ------- | ------- |
| Mon | 200  | 40      | 40      |
| Tue | 160  | 40      | 40      |
| Wed | 160  | 54      | 40      |
| Thu | 160  | 80      | 46      |
| Fri | 146  | 146     | 59      |
| Sat | 87   | none    | 58      |
| Sun | 29   | none    | 29      |

Postconditions (property-tested in `tests/outreach-pace.test.ts`):

- Logging exactly every bar lands an integer goal exactly on its goal. Each
  bar is at most R, and Sunday asks R. Exception: weekend hours, once the
  15 h cap below binds.
- More left never lowers a bar; a bar never exceeds R rounded up.
- On pace or ahead, weekdays keep their weekday split and the weekend asks 0.
- A bar depends only on earlier days, so it never moves while its own day is
  logged (unchanged).

Hours: 55 h is 8.5 on a fresh Monday (was 7.9). The reported Friday asks
13.6 h (34 h left over 2.5 days; was 11.4).

`catchUpBar` now returns a number every day (it returned null on weekends).
`isOutreachDay` is renamed `isWeekday`; `spreadOver` is renamed `plan`.

### Ledger days (`lib/ledger.ts`)

```text
LedgerDay.targets      weekday bars, scored; null on weekends   (unchanged meaning)
LedgerDay.catchUp      elapsed weekend bars, never scored; null on weekdays
                       and on weekends after today or before the data   (new)
LedgerDay.weekendPlan  today only: the weekend days after today, as they will
                       ask if today ends at least at its bars and every later
                       day hits its bar exactly   (new, optional)
```

On a weekend, the hours bar is `min(catchUpBar, scoringHoursPerDay)`, where
`scoringHoursPerDay = scoringEndHour - scoringStartHour = 15` (`lib/time.ts`).
The cap is applied in the ledger's `dayBars`, so `catchUp`, `weekendPlan`, and
the day report all read it; `catchUpBar` itself stays uncapped. Live week of
Oct 19 with 27.9 h left: Saturday asks 15 (not 18.6), then Sunday 12.9; an
empty Saturday leaves Sunday asking 15 (not 27.9).

`sends`, `dailyValue`, and `scoreParts` stay null on weekends, so the streak,
weekday averages, the daily chart, hours-pace learning, and the Telegram
checkpoints keep reading weekdays only.

`weekendPlan` exists because future days are blank on the board, so on Friday
the weekend's numbers were otherwise not visible until Saturday. The owner
asked "i need to know how much to do on the weekend". Reported Friday:
"Weekend plan if you hit today's numbers: Sat 58 requests, 13.6 h · Sun 29
requests, 6.8 h." Sending more than today's bar lowers the plan (63 sent:
Sat 56, Sun 27).

### Day report (`components/LedgerDayReport.tsx`)

- A weekend shows "Weekend catch-up today: 2 requests and 16.4 h. Not
  scored; it counts toward the week." in place of "Weekend: no goals"; its
  request row reads "0 of 2 to catch up", and hours read "/ 16.4 to catch
  up" (or "nothing to catch up" with no bar once the hours goal is met).
- Today shows the weekend plan above the LinkedIn card, only when the weekend
  has something to catch up.
- The goal editor and the week card say the weekend catches up, Sunday at
  half, instead of "Weekends carry no outreach goal".

## Consequences

Measured by rebuilding production's ledger of 2026-10-23 with this code:

- No week score moves: weeks still score against their weekly goals.
- 47 scored days across the 13 weeks move. Most drop 1 to 3 points because the
  hours bar is about 8% higher. Behind days rise: Sep 2 81 to 100, Sep 16 49
  to 65, Sep 18 14 to 33, Oct 23 24 to 31.
- The Oct 8 week's Thursday now asks 31 instead of the 54 the Oct 8 record
  called "the number the owner expected"; the weekend takes the rest.
- Higher hours bars change which past days count as goal-reaching reference
  days for the adaptive hours pace, so today's expected-hours curve can shift.
- A weekend far behind on hours asks 15 h a day at most (decision 4), so a
  week that far behind ends short of its hours goal even when every bar is
  hit. The page does not say the goal is out of reach; that is a separate,
  undecided choice. No score moves: weekends are unscored and weekday bars
  are unchanged.
- A weekday hours bar can still exceed 15 h (Friday with more than 37.5 h
  left). Weekday bars are scored, so capping them is not part of decision 4.
- Rollback is a redeploy: nothing stored changed, every value is derived.

## Live verification (2026-10-24)

Deployed to production as `dpl_G4NTKxp6buPHnWsm6wnQT3cVUNZC`
(tally-focus.vercel.app), built from 6d8c5a2 plus this change. The previous
production deployment, `livework-r4vh7c6nr`, ran 4a0a926.

Saturday Oct 24, with the week at 102 of 200 requests and 27.1 of 55 h, the
live day report reads "Weekend catch-up today: 66 requests and 18.6 h." and
"Weekend plan if you hit today's numbers: Sun 32 requests, 9.3 h." By hand:
98 x 2/3 = 65.3, rounded up to 66, and 27.9 x 2/3 = 18.6; Sunday takes the
rest, 32 and 9.3. Friday Oct 23 now scores 36. The 18.6 h is above the
15-hour scoring window, which led to decision 4.
(`docs/screenshots/weekend-catch-up-live-2026-10-24.jpg`)

With decision 4, the local server on a private copy of production's Oct 23
data reads "Weekend catch-up today: 66 requests and 15.0 h." and "Weekend
plan if you hit today's numbers: Sun 32 requests, 15.0 h." That copy holds
less Friday time than production, so Sunday is capped there too.
(`docs/screenshots/weekend-hours-capped-2026-10-24.jpg`)
