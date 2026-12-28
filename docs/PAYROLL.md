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

Events are one chronological ledger entry per employment-eligible employee/local date, with source references, raw shift delay, scheduled/leave working minutes, allowance balances, policy and compensation snapshots. Approved leave is intersected with scheduled work, breaks are excluded and duplicate overlapping intervals are merged. Full no-pay days repeatedly reduce the remaining allowance. Basic deductions accumulate as rational amounts and round half-up to minor units; allowance and fine entries are integer minor units. Monthly allowance and excuses reset by configured business timezone. Effective salary is used on each day, and monthly basic salary follows the persisted `salaryProrationMode` (`calendar_days` or `month_start`); the disabled seed uses calendar-day weighting.

Late ranges are `(overMinutes, throughMinutes]`. Admins may remove tiers or leave gaps; those gaps carry no fine and consume no late excuse. Grace and half-day excuse consumption and additional half-day fine follow persisted flags. An additional half-day fine uses the separately configured `halfDayFineMinor` amount (initially zero and inactive). Partial unpaid leave uses its fraction of that day's scheduled working time for the configured full-day basic and remaining-allowance percentages.

Missing or unsafe historical shift/break data, pending/rejected source approvals, unresolved absences, unfinished shifts, conflicting branch grace/half-day thresholds, and ambiguous multi-branch/multiple-shift cases are flagged for review. Historical records are never reconstructed from a subsequently changed schedule. Review flags prevent finalization. Pending/rejected approvals, open/unfinished shifts, missing compensation/policy and allowance resets must be resolved in the source modules. Other historical ambiguities and absence review decisions may be resolved with explicit amounts and an audit reason through the adjustment API; no missing protected source is automatically inferred. Mid-month attendance-allowance changes default to source review rather than silently resetting the allowance. An explicit weighted policy may blend effective rates as described below.

Adjustments require an audit reason and the summary's `expectedRevision`. Changing an allowance deduction replays subsequent remaining balances, and cannot produce a negative allowance. A subsequent source change invalidates earlier adjustments and requires renewed review. Finalization requires a completed local calendar month, enabled applicable policies, no review flags, unchanged sources and the expected revision. Finalized summaries and deduction snapshots remain immutable when sources, policies or compensation later change. Statutory deductions and other payroll adjustments are outside this module.

CSV exports use integer minor units and return the selected month's persisted summaries. Draft summaries remain estimates; recalculation/worker refresh is required after corrections. Responses are private and non-cacheable.

## Verification

`npm run typecheck`, `npm run build`, `npm run lint`, and `npm run test:run` are the normal checks. Payroll unit tests include the acceptance example, exact minute boundaries, non-default policy values, monthly resets, effective snapshots, partial leave, interval de-duplication and adjustment replay.

`src/services/payroll.integration.test.ts` runs only when `PAYROLL_TEST_MONGO_URI` explicitly points to a disposable MongoDB replica set. It uses a dedicated `payroll_test_<pid>` database and clears only its test collections. It never uses the application's `MONGO_URI`. Integration coverage includes concurrent recalculation, idempotence, approvals, leave cancellation, holidays and finalized history. No test database connection or production migration is performed at application startup.

## Employment eligibility and allowance earnings

Payroll uses the existing employee `hireDate` and `terminationDate` fields as
explicit inclusive employment boundaries. Set them through authorized employee
create/update APIs; their normal validation, audit and draft invalidation apply.
Neither account/profile `createdAt` nor compensation `effectiveFrom` is inferred
to be employment start. Dates outside known boundaries produce no salary earnings,
attendance deduction or missing-compensation review, and are omitted from the
eligible chronological ledger. Existing snapshots remain effective-dated.

For compatibility, an omitted hire date leaves the start unbounded; an omitted
termination date leaves the end unbounded. The earnings snapshot marks unknown
start explicitly. Missing compensation during these eligible dates remains a
review blocker. Admins must supply the real hire date to distinguish pre-employment
from missing pay data. No dates or amounts are backfilled by a migration.

Calendar-day basic proration retains its full-calendar-month denominator and
weights effective contractual basic amounts only over eligible dates. Month-start
mode retains its month-start rate behavior (a hire after month start has no
month-start entitlement). No allowance or basic is paid for a month with zero
employment-eligible days. The scheduled divisor still counts full-month scheduled working dates; it is not
shrunk to the joiner's eligible dates. Deduction rates, excuse rules, chronological
remaining allowance reductions and integer-minor-unit half-up rounding are unchanged.

The applicable employee compensation `attendanceAllowanceMinor` overrides the
company rate when present, including zero. Absent employee allowance uses the
applicable company policy. Initial allowance is selected from the first eligible
employment day, not a pre-employment fallback on the first of the month.

Two optional company policy fields are configurable through the existing
all-branch `manage_payroll_policy` PUT; each update still appends an audited,
effective-dated policy version:

- `allowanceProrationMode`: `full` pays the contractual allowance for an eligible
  partial month; `calendar_days` multiplies by eligible employment days divided
  by all calendar days. No monetary default has been added.
- `allowanceChangeMode`: `review` holds the first eligible rate as a provisional
  baseline and blocks finalization on actual in-employment rate changes;
  `weighted` averages daily effective rates. With full proration the denominator
  is eligible employment days; with calendar-day proration it is all calendar
  days. The resulting single monthly pool is then reduced chronologically, never
  reset at a compensation change. Amounts are summed exactly and rounded once.

Absent legacy options mean `full`/`review`. A policy write omitting these new
options preserves the latest configured values, so older clients cannot silently
reset them. Changing either option within eligible employment still creates
`MID_MONTH_ALLOWANCE_POLICY_REVIEW`; apply a consistent approved mode from the
first eligible date to resolve it. Rate changes in review mode create
`MID_MONTH_ALLOWANCE_CHANGE_REVIEW`. Both are protected source blockers and cannot
be bypassed with a deduction adjustment. Genuine in-employment missing pay stays
blocked. Company-default changes do not override an explicit employee allowance.

Newly calculated summaries expose `earningsSnapshot`: explicit employment bounds,
known-start flag, calendar/eligible day counts, resolved allowance modes and
contractual rate segments. Each segment has inclusive `from`/`through`, actual
compensation effective date (null if missing), contractual monthly basic (null
if missing), allowance rate and employee/company source. These contractual
amounts are separate from calculated `totals.basicMonthlyMinor` (legacy name for
monthly basic earnings) and `totals.allowanceMinor` (monthly earned allowance
before deductions). Existing summary, ledger and CSV amount fields retain their
meaning and API compatibility.

For a December 28 start with compensation effective December 28, contractual basic
LKR 45,000 and employee allowance LKR 10,000, December has four eligible days:
basic is LKR 5,806.45; full allowance yields LKR 15,806.45 before deductions.
Calendar-day allowance is LKR 1,290.32, yielding LKR 7,096.77. This assumes no other
source reviews or deductions. No pre-employment missing-compensation flags or
spurious allowance-change review is created.

Deployment is additive: no schema/index migration, destructive backfill or policy
rewrite is required. Populate genuine employment dates, configure the intended
allowance policy and recalculate drafts (or let the existing worker refresh them).
Employment bounds are included in the source fingerprint; old drafts must refresh
before finalization and old adjustments require renewed source review. Finalized
summaries, contractual snapshots and ledgers remain immutable, including legacy
finalized rows without an earnings snapshot; no snapshot is fabricated on reads.

Verified for employment/allowance integration: typecheck, production build,
focused ESLint on all ten changed/new TypeScript files and all 206 tests in 32
files passed, including the disposable replica-set integration suites. OpenAPI
was regenerated from implementation. The disposable server on port 27189 was
stopped after testing. Existing Mongoose `new` option deprecation warnings remain;
no application database, dependency or destructive migration change was made.
