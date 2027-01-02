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


## Named deduction policies and employee assignments

The company-default `/admin/payroll/policy` GET/PUT remains compatible: GET returns
only company versions, and PUT appends a company version. Named policies do not
leak into that legacy list. The disabled initial rules and existing configured
values are unchanged; no monetary values are added by this feature.

New `/api/v1/admin/payroll` contracts:

| Method / path | Request / response |
| --- | --- |
| GET `/policies?page=1&limit=25` | Paginated success envelope, one latest-appended version per family, including company default; ordered by stable root ID. Maximum limit 100. |
| POST `/policies` | `{ name, rules, allBranches?, branchIds? }`; success envelope containing the immutable first version. `rules` uses the existing full policy validator. Default scope is all branches with empty branchIds. Scoped policies require existing, unique branch IDs. |
| GET `/policies/{policyId}` | Single latest-appended version, including future-effective versions. |
| PUT `/policies/{policyId}` | `{ rules, expectedVersion, name? }`; appends a version, never updates old rules. `expectedVersion` must equal the latest appended version or returns 409 `PAYROLL_POLICY_REVISION_CONFLICT`. |
| GET `/policies/{policyId}/history?page=1&limit=25` | Paginated immutable versions, version descending. |

Policy management retains `manage_payroll_policy`, admin role and all-branch
access, including when creating a branch-scoped policy. Other granular admin
payroll permissions and employee-only `view_own_payroll` access are unchanged.
Policy scope is immutable: create another policy and reassign employees to change
coverage. Names need not be unique; IDs identify policies. There is no delete API.
Each new API policy record has `policyId`, `name`, `allBranches`, `branchIds`,
`singletonKey`, `version`, `effectiveFrom`, `rules`, normal document ID/timestamps,
and optional `createdBy`. `policyId` is the version-1 document ID, stable across
versions; `_id` identifies one version. The company default uses its existing
version-1 ID without rewriting legacy records. Detail/list show the latest
appended version, not necessarily the version effective today; payroll resolves
effective versions by local date.

Existing compensation PUT and nested `compensation` on employee create/update
accept `{ policyId?, basicMonthlyMinor, attendanceAllowanceMinor?,
deductionEligible, effectiveFrom }`. Employment dates remain separate. Reassignment uses a complete compensation version
with the existing required salary fields; there is no policy-only partial write or
standalone assignment endpoint. Non-null
policyId must identify a stable policy root, have a version effective on the
compensation date, and cover **every** proposed employee branch. Unknown policy
is 404 `PAYROLL_POLICY_NOT_FOUND`; no effective version is 400
`PAYROLL_POLICY_NOT_EFFECTIVE`; insufficient policy coverage is 403
`PAYROLL_POLICY_SCOPE_FORBIDDEN`. IDs are normalized, including uppercase hex.
Branch edits validate current and future compensation assignments in the same
transaction. Invalid employee creation/assignment rolls back employee,
compensation and audit writes.

- Explicit `policyId: null` selects company default from that compensation date.
- Omitted `policyId` preserves the assignment effective on `effectiveFrom`,
  ordered by effective date then version. Without a prior assignment, company
  default applies. Older salary-edit clients therefore do not remove assignments.
- Omitted allowance uses the applicable assigned policy's allowance, or company
  default for unassigned employees. An explicit employee amount, including zero,
  overrides that policy rate. An omitted allowance on a new compensation version
  retains its existing meaning: use the policy rate, not the previous override.

Every employment-eligible local day resolves its own effective compensation and
then its assigned policy's last `effectiveFrom <= date`, with higher version
winning ties. Future versions are ignored until effective. An assigned policy
that becomes unavailable or out of scope is review-blocked rather than silently
switching to company default. Daily policy snapshots include stable policy ID,
version, name and source; summary policy snapshots include the versions actually
used. Earnings contractual-rate segments also expose policyId/policyVersion/
policyName and split at policy-version changes. `allowanceSource` adds `policy`
for a named-policy default; legacy company and explicit employee cases retain
`company` and `employee` respectively. New metadata remains optional for legacy
finalized records; no historical earnings or identity is backfilled.

Chronological allowance reductions, employment eligibility, attendance/leave
review and integer rounding remain backend-owned. Existing allowance-change
modes still apply across reassignment. An assignment crossing salary proration
modes adds protected `MID_MONTH_SALARY_POLICY_REVIEW`; the provisional month uses
its month-start policy mode (or the first eligible assigned mode if no
month-start compensation exists). `POLICY_SCOPE_REVIEW` is also a protected
source blocker. Neither can be bypassed by adjustment. Resolve the assignment or
source policy and recalculate before finalization.

Assignment changes invalidate the employee's draft summaries transactionally;
named-policy edits invalidate drafts for employees with that assignment.
Company edits retain conservative company-wide draft invalidation. Policy edits
and assignments serialize on a non-public policy root revision. Transaction
operations sharing a session run sequentially. Finalized summaries, source
snapshots and ledger records are never rewritten by edits/reassignment.

### Deployment and verification

This is additive: existing collections, IDs, compensation versions and policies
remain in place, and unassigned employees retain company fallback. Existing drafts
may receive a new fingerprint/revision on first recalculation because resolved
policy identity is now part of the source snapshot; existing adjustments can
therefore require renewed review. Finalized records are never recalculated. No destructive
migration or automated historical backfill is required. Run the existing index
creation command before enabling writes: the original unique family/version and
employee/version indexes remain; new policy/effective-date and assignment lookup
indexes are additive. Old schema-only API clients can continue legacy operations;
clients using named assignments must consume the new policy APIs and `policy`
allowance source. Policy management does not grant or change any permissions.

Named-policy regression tests cover separate policies, different employee salaries
under one policy, zero overrides, effective reassignment/version changes, default
fallback, revision conflicts/concurrent edits, immutable finalized history,
branch/permission isolation, employee-create rollback, and actual HTTP/OpenAPI
list/detail/history/assignment responses. MongoDB tests use only the existing
`PAYROLL_TEST_MONGO_URI` disposable replica-set setup and dedicated test databases;
application `MONGO_URI` and production data are never used.
