# Business bootstrap transactions

Bootstrap uses one Mongoose-managed transaction for its existence checks, profile,
primary branch, settings and audit insert. Commands using its session must be
awaited sequentially. Previously the three initial existence reads ran through
`Promise.all`, allowing a later command to reach MongoDB before the transaction
start command. A healthy MongoDB 8 replica set reproduced the error “Only servers
in a sharded cluster can start a new transaction at the active transaction
number”. This does not require sharding or a replica-set reconfiguration.

The shared transaction helper now always fails closed. Its former development
fallback classified all code 20/IllegalOperation errors as unsupported
transactions, cached that classification and replayed operations without a
transaction. That fallback is removed. A replica set or sharded deployment is
required in every environment using transactional writes. No data migration is
needed. Mongoose manages session creation, commit/abort, transient retries and
session cleanup; callers must not start nested transactions or retain sessions
after their callback. Equivalent parallel-session operations in branch creation,
branch activation, booking cancellation/expiry and scheduling validation are
also serialized. Parallel independent reads without a transaction session remain
unchanged.

Bootstrap now supports atomic completion of partial initialization. The former
`profileExists || settingsExists || branchExists` guard incorrectly reported
completion when discovery GETs had initialized a branch/settings but no profile
existed. The transaction now inspects raw singleton keys, reuses the sole active
primary branch and creates only missing bootstrap-owned records (profile, branch
and settings). Existing profile/settings/branch documents are not saved or
patched, so their IDs, settings, timestamps and references remain unchanged.
Branch hours, attendance configuration and payroll are untouched. Supplied fields
for existing records are ignored after normal request validation; defaults and
input settings apply only to newly created records. Profile name/slug and primary
branch name/code remain required by the existing request contract.

A complete, consistent profile/settings/primary-branch state returns
`409 BUSINESS_ALREADY_BOOTSTRAPPED`. Ambiguous or inconsistent state returns
`422 BUSINESS_BOOTSTRAP_INCONSISTENT`, with an `error.details.reason`, and no
writes. Conditions include missing/extra/non-default singleton keys, multiple
primaries, inactive primaries, missing primary flags, dangling/mismatched settings
references and incompatible single-branch mode. Bootstrap never picks an
arbitrary non-primary branch, redirects references or changes existing settings
as a repair. An administrator must explicitly resolve these states before
retrying. If settings are missing and multiple active branches exist, request
multiple mode; otherwise no settings are created.

Successful fresh or partial bootstrap returns the existing 201 result envelope
with profile, branch and settings. The audit records created/reused record types.
Unique-index collisions from concurrent initializers are rechecked once in a
fresh transaction after rollback; transient transaction failures retain the
Mongoose retry behavior. A remaining duplicate conflict returns 422 instead of a
misleading completion response. Authorization, validation and transaction
boundaries are unchanged. OpenAPI is exported because completion semantics and
the 422 response contract changed; no request or success-schema fields were added.

`src/api/routes/business-bootstrap.integration.test.ts` uses only the explicitly
provided `PAYROLL_TEST_MONGO_URI` disposable replica set and overrides the database
name with `business_bootstrap_test_<pid>`. It never uses application `MONGO_URI`
and guards database cleanup by the test database name. Run:

```powershell
$env:PAYROLL_TEST_MONGO_URI = 'mongodb://127.0.0.1:<disposable-port>/?replicaSet=<test-set>'
npm run test:run
```

Coverage includes actual authenticated HTTP bootstrap, transaction command
serialization, session cleanup, audit-failure rollback, code-20 fail-closed
behavior, transient retry, concurrent/repeated duplicate prevention, partial
existing data, missing-profile recovery and authorization/validation boundaries.
Use a dedicated test server; never supply a production or salon database URI.

Verification: typecheck and production build passed. All 182 tests in 31 files
passed with every integration suite enabled against a new disposable replica set
on port 27189, stopped after testing. The 20 bootstrap tests cover fresh, partial,
complete, concurrent, rollback and ambiguous states, persisted settings/hours
preservation, singleton keys, authorization, session cleanup and transient retries.
Focused lint found no new diagnostics; three existing errors remain in
business.service.ts. Existing Mongoose `new` option warnings are unrelated.
OpenAPI export changed only this operation's summary/description, 409 wording and
new 422 response. No application database, dependency or destructive migration
change was made.
