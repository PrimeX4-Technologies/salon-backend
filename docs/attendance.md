# Attendance rollout

Attendance is scoped to the existing salon and its branches. Employee actions use `/api/v1/employees/me/attendance`; management uses `/api/v1/admin/attendance`. The OpenAPI document at `/api/v1/openapi.json` includes request/response schemas and authorization requirements.

## Deployment order

1. Use a MongoDB replica set in every environment performing transactional writes. The shared non-atomic development fallback has been removed; attendance writes and audit records fail closed when transactions are unavailable. Back up existing data before enabling new unique indexes.
2. Install backend and admin frontend dependencies. Build both applications. Apply indexes with `npm run db:indexes` (or `npm run db:indexes:dev`). Resolve any existing duplicate employee/branch/date records first.
3. Run `npm run attendance:grant-admin` (or `npm run attendance:grant-admin:prod` after building). If exactly one eligible full-access administrator exists, the script selects it safely. If multiple eligible administrators exist, set `ATTENDANCE_GRANT_ADMIN_EMAIL` explicitly. The script refuses accounts lacking every pre-existing permission or all-branch scope. Remove the variable afterward.
4. Start the existing `worker:operations` process, which includes missed-shift/leave materialization. `worker:attendance` is available if running workers separately. On startup it backfills up to 31 days; thereafter it processes today and yesterday each minute.
5. In the Admin Attendance workspace, grant `view_own_attendance` to employees who should use the feature. Grant management, approval, export, settings and device permissions only as needed. Configure each branch's coordinates, geofence, GPS accuracy and policy; attendance remains disabled until enabled. Enter scheduled shifts and approved leave through the existing scheduling UI.
6. An employee opens My Attendance and enrolls their browser. An authorized administrator approves the pending device if the branch requires approval. The employee then requests a fresh GPS reading, reviews the map and confirms check-in/out.

Use HTTPS for production browser geolocation and set `AUTH_COOKIE_SECURE=true` with the intended `CORS_ORIGIN`. `localhost` may be used for development. OpenStreetMap tiles need client network access; no map API key is required. The server independently validates coordinates and uses server time and `TZ` for attendance dates and shift calculations. Device IDs and GPS are evidence, not infallible identity proof. Keep browser content security and XSS protections in place because browser device credentials are stored locally.

Exports support CSV and XLSX. Matrix export always covers the calendar month containing `from`. The server escapes spreadsheet formula prefixes in user-supplied cells. If an attendance action gets a transient response, retry with the same `Idempotency-Key` and unchanged payload.

Before production release, perform device/browser QA and geofence edge-case checks. Backend regression coverage and its disposable database setup are described below.

## Branch settings initialization and partial updates

`GET /api/v1/admin/attendance/branches/{branchId}/settings` returns the existing success envelope with `data:null` until configured. GET never creates settings. Both GET and PUT require `manage_attendance_settings`, access to the requested branch and an active branch. PUT returns the same envelope with the saved settings, including `revision`.

Minimal initialization requires these five explicit fields:

```json
{
  "lateGraceMinutes": 15,
  "enabled": true,
  "requireLocation": false,
  "requireApprovedDevice": true,
  "requireAdminApproval": false,
  "expectedRevision": 0
}
```

The values above are administrator choices, not implicit defaults for these five required initialization fields. `expectedRevision` is an optional concurrency precondition, not a policy field. Subsequent PUTs can contain any nonempty subset of settings. Omitted fields preserve saved values, including holidays; `false`, zero, and an explicit empty holiday array are preserved as deliberate edits. `null` is rejected rather than treated as omission. Invalid individual or merged settings return `400 VALIDATION_ERROR` without a settings write, audit entry or payroll invalidation.

Shared backend defaults for omitted initial numeric fields are:

| Setting | Default | Allowed range |
| --- | --- | --- |
| radiusMeters | 100 m (new default) | 20–5000 |
| maximumAccuracyMeters | 50 m (new default) | 5–500 |
| maxApprovedDevices | 2 (existing) | 1–10 |
| earlyCheckInMinutes | 60 (existing) | 0–240 |
| checkoutGraceMinutes | 10 (existing) | 0–120 |
| overtimeAfterMinutes | 15 (existing) | 0–240 |
| holidayDates | [] (existing) | Up to 366 real YYYY-MM-DD dates |

All numeric settings except coordinates require integers; lateGraceMinutes remains 0–120. The new geofence defaults are deliberately small, within the existing limits, and remain admin-editable. Existing radius, accuracy and policy values are never replaced by these defaults. Existing GPS accuracy evaluation is unchanged.

Coordinates have **no defaults**. When `requireLocation=false`, latitude and longitude can be absent. Valid saved coordinates remain when fields are omitted or location enforcement is disabled. To enable location enforcement, the merged configuration must contain finite latitude (-90–90), longitude (-180–180), a valid radius and valid GPS accuracy. Existing coordinates may satisfy a partial enable request. Missing or invalid values fail safely. Real explicitly supplied `0,0` coordinates are valid; zeroes are never generated as a missing-location sentinel.

Self-service check-in/out requires fresh verified geofence evidence only when `requireLocation=true`. Invalid persisted enforced geofences fail closed with `ATTENDANCE_LOCATION_UNCONFIGURED`. With enforcement disabled, supplied GPS is not verified or recorded as geofence evidence. Device enrollment, approved-device requirements, approval rules, branch scope and audit logging still apply. Administrator QR scans retain their existing independent authorization and behavior. Attendance detail/state consumers must handle absent coordinates without rendering a fabricated map position. Payroll, lifecycle and export consumers use policy/holiday fields and do not require coordinates.

## Revision compatibility and deployment

No destructive migration or bulk backfill is required. Existing settings and real coordinates remain untouched. Legacy documents without a revision read as `revision:0` without a database write; their first update stores revision 1. New configurations initialize at revision 1. Every subsequent successful save atomically increments revision. The existing unique branch index prevents duplicate initialization; no new index is needed.

Send `expectedRevision` from GET (or 0 for unconfigured settings). Stale revisions and concurrent initialization return `409 ATTENDANCE_SETTINGS_REVISION_CONFLICT`; reload and review before retrying. Saves validate merged settings and compare the stored revision atomically. Audit insertion and draft-payroll invalidation remain in the same MongoDB transaction. Finalized payroll records are not modified. A replica set/sharded MongoDB is required for atomic multi-document writes in every environment; standalone development writes no longer use a non-atomic fallback.

Legacy clients that omit `expectedRevision` and send complete bodies continue to work; partial bodies are also supported. Transaction retries merge partial edits against the latest settings. Without a client precondition, an already stale full body can still replace newer values intentionally present in that body. Frontend clients must regenerate from the updated specification, omit blank optional fields, handle optional coordinates, and send `expectedRevision` to obtain stale-edit protection. No frontend client regeneration is part of this backend change.

Run `npm run test:run` for unit/API tests. MongoDB integration suites are enabled only by `PAYROLL_TEST_MONGO_URI`, pointing to a disposable replica set, and use isolated test databases; never supply a production URI. The attendance suite drops only its own `attendance_settings_test_<pid>` database. Tests cover minimal initialization, defaults, conditional coordinates, partial updates, HTTP/OpenAPI envelopes, permissions, concurrent saves, legacy records, GPS/device/approval checks, QR scans and finalized payroll preservation.

Verified for this change: `npm run typecheck`, `npm run build`, focused ESLint on all eight changed TypeScript files, and all 162 tests in 30 files passed. This included all MongoDB integration suites against a newly created disposable replica set on port 27187, which was then stopped. `npm run docs:export` regenerated the backend `openapi.json`. Existing Mongoose `new` option deprecation warnings remain in other attendance/payroll operations. No production data changes, dependency changes or client regeneration were performed.
