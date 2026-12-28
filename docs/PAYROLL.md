# Attendance payroll

The existing `/api/v1` prefix now includes `/admin/payroll` (policy, employee compensation, monthly summaries, deductions, recalculation, adjustment, finalization and CSV export) and `/employees/me/payroll` (summary, deductions and history). See regenerated `openapi.json` for request contracts.

## Setup

- Use a MongoDB replica set or sharded deployment. Financial writes intentionally require real transactions, including employee creation with compensation. The shared development non-atomic fallback has been removed; transaction failures propagate without replaying non-atomic writes.
- Build, then run `npm run db:indexes` before serving requests. Four new collections are additive; no destructive migration or historical backfill is run automatically.
- Grant admins the needed `view_payroll`, `manage_payroll`, `manage_payroll_policy`, `manage_compensation`, `adjust_payroll`, `finalize_payroll` and `export_payroll` permissions through existing staff-access APIs. Grant employees `view_own_payroll`. Existing accounts are not silently elevated. Company policy management requires all-branch access; employee payroll requires access to every assigned branch.
- Add effective-dated compensation using the compensation PUT API, or the optional `compensation` field on employee create/update. Each write appends a version, including corrections at an existing effective date. Employee profile responses never include compensation.
- The first payroll policy request or calculation seeds disabled defaults only if no policy exists. PUT a complete approved policy with `enabled: true` and an effective date when authorized. Existing policy versions and finalized snapshots are retained.
- All amounts use integer LKR minor units (500000 = LKR 5,000). Percentage fields use basis points (5000 = 50%). The branch attendance `lateGraceMinutes` remains authoritative; the default for newly created settings is 15, and existing settings are preserved.
- Run the existing attendance operations worker (`npm run worker:attendance`, or `worker:operations`). Source transactions invalidate affected draft summaries; each attendance worker cycle refreshes existing drafts. Employee summary/detail requests refresh their selected month synchronously. Use POST recalculate to create or explicitly refresh another draft.

## Calculation and review

Events are one chronological ledger entry per employee/local date, with source references, raw shift delay, scheduled/leave working minutes, allowance balances, policy and compensation snapshots. Approved leave is intersected with scheduled work, breaks are excluded and duplicate overlapping intervals are merged. Full no-pay days repeatedly reduce the remaining allowance. Basic deductions accumulate as rational amounts and round half-up to minor units; allowance and fine entries are integer minor units. Monthly allowance and excuses reset by configured business timezone. Effective salary is used on each day, and monthly basic salary follows the persisted `salaryProrationMode` (`calendar_days` or `month_start`); the disabled seed uses calendar-day weighting.

Late ranges are `(overMinutes, throughMinutes]`. Admins may remove tiers or leave gaps; those gaps carry no fine and consume no late excuse. Grace and half-day excuse consumption and additional half-day fine follow persisted flags. An additional half-day fine uses the separately configured `halfDayFineMinor` amount (initially zero and inactive). Partial unpaid leave uses its fraction of that day's scheduled working time for the configured full-day basic and remaining-allowance percentages.

Missing or unsafe historical shift/break data, pending/rejected source approvals, unresolved absences, unfinished shifts, conflicting branch grace/half-day thresholds, and ambiguous multi-branch/multiple-shift cases are flagged for review. Historical records are never reconstructed from a subsequently changed schedule. Review flags prevent finalization. Pending/rejected approvals, open/unfinished shifts, missing compensation/policy and allowance resets must be resolved in the source modules. Other historical ambiguities and absence review decisions may be resolved with explicit amounts and an audit reason through the adjustment API; no missing protected source is automatically inferred. Mid-month attendance-allowance changes require review rather than silently resetting the allowance.

Adjustments require an audit reason and the summary's `expectedRevision`. Changing an allowance deduction replays subsequent remaining balances, and cannot produce a negative allowance. A subsequent source change invalidates earlier adjustments and requires renewed review. Finalization requires a completed local calendar month, enabled applicable policies, no review flags, unchanged sources and the expected revision. Finalized summaries and deduction snapshots remain immutable when sources, policies or compensation later change. Statutory deductions and other payroll adjustments are outside this module.

CSV exports use integer minor units and return the selected month's persisted summaries. Draft summaries remain estimates; recalculation/worker refresh is required after corrections. Responses are private and non-cacheable.

## Verification

`npm run typecheck`, `npm run build`, `npm run lint`, and `npm run test:run` are the normal checks. Payroll unit tests include the acceptance example, exact minute boundaries, non-default policy values, monthly resets, effective snapshots, partial leave, interval de-duplication and adjustment replay.

`src/services/payroll.integration.test.ts` runs only when `PAYROLL_TEST_MONGO_URI` explicitly points to a disposable MongoDB replica set. It uses a dedicated `payroll_test_<pid>` database and clears only its test collections. It never uses the application's `MONGO_URI`. Integration coverage includes concurrent recalculation, idempotence, approvals, leave cancellation, holidays and finalized history. No test database connection or production migration is performed at application startup.
