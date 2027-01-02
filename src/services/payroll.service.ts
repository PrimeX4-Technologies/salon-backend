import { validatePolicyAssignment } from "./payroll-policies.js";
import { createHash } from "node:crypto";
import mongoose, { type ClientSession, Types } from "mongoose";
import { AttendanceDeductionPolicy, EmployeeCompensation, EmployeeDeduction, MonthlyPayrollSummary } from "../models/payroll/index.js";
import Employee from "../models/staff/Employee.js";
import { ApiError } from "../utils/ApiError.js";
import { currentSystemDate } from "../utils/dateTime.js";
import { compensationSchema, INITIAL_POLICY, policySchema, type Compensation, type PayrollPolicy } from "../validation/payroll.schemas.js";
import { recordAudit, type AuditActorContext } from "./audit.service.js";
import { invalidatePayroll } from "./payroll-invalidation.js";
import { calculatePayroll, type PayrollOverride } from "./payroll-calculation.js";
import { loadPayrollSources } from "./payroll-sources.js";
const transaction = <T>(fn: (session: ClientSession) => Promise<T>) => mongoose.connection.transaction(fn);
export async function appendCompensation(employeeId: Types.ObjectId, input: Compensation, audit: AuditActorContext, session: ClientSession, branchIds?: Types.ObjectId[]) {
  if (!session.inTransaction()) throw ApiError.conflict("Compensation writes require MongoDB transactions", "PAYROLL_TRANSACTION_REQUIRED");
  const value = compensationSchema.parse(input);
  const prior = await EmployeeCompensation.findOne({ employeeId, effectiveFrom: { $lte: value.effectiveFrom } }).sort({ effectiveFrom: -1, version: -1 }).session(session);
  if (value.policyId === undefined && prior?.policyId !== undefined) value.policyId = prior.policyId;
  if (value.policyId) {
    value.policyId = new Types.ObjectId(value.policyId).toHexString();
    const employee = await Employee.findById(employeeId).session(session);
    if (!employee) throw ApiError.notFound("Employee not found");
    await validatePolicyAssignment(value.policyId, value.effectiveFrom, branchIds ?? employee.branchIds, session);
  }
  const latest = await EmployeeCompensation.findOne({ employeeId }).sort({ version: -1 }).session(session);
  const [record] = await EmployeeCompensation.create([{ ...value, employeeId, version: (latest?.version ?? 0) + 1, createdBy: audit.actorUserId }], { session });
  await invalidatePayroll(employeeId, session);
  await recordAudit({ context: audit, action: "payroll.compensation.created", entityType: "EmployeeCompensation", entityId: record._id,
    changes: { effectiveFrom: value.effectiveFrom, policyId: value.policyId ?? null, version: record.version } }, session);
  return record;
}
export async function validateEmployeePolicyScope(employeeId: Types.ObjectId, branchIds: Types.ObjectId[], session: ClientSession) {
  const today = currentSystemDate();
  const versions = await EmployeeCompensation.find({ employeeId }).sort({ effectiveFrom: 1, version: 1 }).session(session);
  const current = versions.filter(version => version.effectiveFrom <= today).at(-1);
  const future = new Map<string, typeof current>();
  for (const version of versions) if (version.effectiveFrom > today) future.set(version.effectiveFrom, version);
  for (const version of [current, ...future.values()]) if (version?.policyId)
    await validatePolicyAssignment(version.policyId, version.effectiveFrom, branchIds, session);
}
export async function seedPayrollPolicy() {
  const existing = await AttendanceDeductionPolicy.findOne({ singletonKey: "company" }).sort({ version: -1 });
  if (existing) return existing;
  // A unique singleton/version key makes concurrent first requests safe. Never update existing rules.
  try { return await AttendanceDeductionPolicy.findOneAndUpdate({ singletonKey: "company", version: 1 },
    { $setOnInsert: { singletonKey: "company", version: 1, effectiveFrom: INITIAL_POLICY.effectiveFrom, rules: INITIAL_POLICY } }, { upsert: true, new: true }); }
  catch (error) { if ((error as { code?: number }).code !== 11000) throw error; return AttendanceDeductionPolicy.findOne({ singletonKey: "company", version: 1 }); }
}
export async function savePolicy(input: PayrollPolicy, audit: AuditActorContext) {
  const rules = policySchema.parse(input); await seedPayrollPolicy();
  return transaction(async (session) => {
    const latest = await AttendanceDeductionPolicy.findOne({ singletonKey: "company" }).sort({ version: -1 }).session(session);
    const root = await AttendanceDeductionPolicy.findOne({ singletonKey: "company", version: 1 }).session(session);
    if (!root) throw ApiError.notFound("Company payroll policy not found");
    await AttendanceDeductionPolicy.updateOne({ _id: root._id }, { $inc: { assignmentRevision: 1 } }, { session });
    const configured = { ...rules,
      allowanceProrationMode: rules.allowanceProrationMode ?? latest?.rules.allowanceProrationMode ?? "full",
      allowanceChangeMode: rules.allowanceChangeMode ?? latest?.rules.allowanceChangeMode ?? "review" };
    const [policy] = await AttendanceDeductionPolicy.create([{ singletonKey: "company", policyId: root._id, name: latest?.name ?? "Company default", allBranches: true, branchIds: [], version: (latest?.version ?? 0) + 1,
      effectiveFrom: rules.effectiveFrom, rules: configured, createdBy: audit.actorUserId }], { session });
    await invalidatePayroll(undefined, session);
    await recordAudit({ context: audit, action: "payroll.policy.created", entityType: "AttendanceDeductionPolicy", entityId: policy._id,
      changes: { version: policy.version, effectiveFrom: rules.effectiveFrom, enabled: rules.enabled } }, session);
    return policy;
  });
}
async function calculateInSession(employeeId: Types.ObjectId, month: string, session: ClientSession, audit: AuditActorContext, rejectFinalized = true) {
  let summary = await MonthlyPayrollSummary.findOne({ employeeId, month }).session(session);
  if (summary?.status === "finalized") {
    if (rejectFinalized) throw ApiError.conflict("Finalized payroll is immutable", "PAYROLL_FINALIZED");
    return summary;
  }
  if (!summary) [summary] = await MonthlyPayrollSummary.create([{ employeeId, month, status: "draft", revision: 0 }], { session });
  // All source changes also write this document, so snapshot reads cannot finalize stale data.
  await MonthlyPayrollSummary.updateOne({ _id: summary._id, status: "draft" }, { $inc: { revision: 1 } }, { session });
  const sources = await loadPayrollSources(employeeId, month, session);
  const fingerprint = createHash("sha256").update(JSON.stringify(sources.sources)).digest("hex");
  if (summary.sourceFingerprint === fingerprint) {
    await MonthlyPayrollSummary.updateOne({ _id: summary._id }, { $inc: { revision: -1 } }, { session });
    return summary;
  }
  const result = calculatePayroll(sources.days, sources.basicMonthlyMinor, sources.allowanceMinor);
  // Adjustments are durable review decisions. A changed source invalidates them instead of silently reusing them.
  const adjusted = await EmployeeDeduction.find({ employeeId, month, adjustment: { $exists: true } }).session(session).lean();
  for (const old of adjusted) {
    const line = result.lines.find((l) => l.key === old.key);
    if (line) { line.adjustment = old.adjustment ? { ...old.adjustment, stale: true } : undefined; line.review.push("SOURCE_CHANGED_AFTER_ADJUSTMENT"); result.totals.review.push(`${line.date}:SOURCE_CHANGED_AFTER_ADJUSTMENT`); }
  }
  await EmployeeDeduction.deleteMany({ employeeId, month }).session(session);
  await EmployeeDeduction.insertMany(result.lines.map((line) => ({ ...line, employeeId, month,
    approvalStatus: line.review.length ? "REVIEW" : "APPROVED", revision: summary.revision + 1 })), { session });
  summary.totals = result.totals; summary.policySnapshots = sources.policies; summary.salarySnapshots = sources.salaries; summary.earningsSnapshot = sources.earningsSnapshot;
  summary.sourceFingerprint = fingerprint; summary.calculatedAt = new Date(); summary.revision++;
  // updateOne above already advanced the persisted revision; avoid a second increment.
  await MonthlyPayrollSummary.updateOne({ _id: summary._id, status: "draft" }, { $set: {
    totals: summary.totals, earningsSnapshot: summary.earningsSnapshot, policySnapshots: summary.policySnapshots, salarySnapshots: summary.salarySnapshots,
    sourceFingerprint: fingerprint, calculatedAt: summary.calculatedAt } }, { session });
  await recordAudit({ context: audit, action: "payroll.recalculated", entityType: "MonthlyPayrollSummary", entityId: summary._id,
    changes: { month, revision: summary.revision } }, session);
  return summary;
}
export async function recalculatePayroll(employeeId: string, month: string, audit: AuditActorContext = { actorType: "system" }, rejectFinalized = true) {
  await seedPayrollPolicy();
  if (!await Employee.exists({ _id: employeeId })) throw ApiError.notFound("Employee not found");
  try { return await transaction((session) => calculateInSession(new Types.ObjectId(employeeId), month, session, audit, rejectFinalized)); }
  catch (error) {
    // Two first-time calculations can race to insert the unique employee/month row.
    if ((error as { code?: number }).code !== 11000) throw error;
    return transaction((session) => calculateInSession(new Types.ObjectId(employeeId), month, session, audit, rejectFinalized));
  }
}
export async function finalizePayroll(employeeId: string, month: string, expectedRevision: number, audit: AuditActorContext) {
  if (month >= currentSystemDate().slice(0, 7)) throw ApiError.conflict("Only completed local calendar months can be finalized");
  return transaction(async (session) => {
    const summary = await MonthlyPayrollSummary.findOne({ employeeId, month }).session(session);
    if (!summary || summary.status !== "draft" || summary.revision !== expectedRevision || !summary.sourceFingerprint)
      throw ApiError.conflict("Reload and recalculate the draft before finalizing", "PAYROLL_REVISION_CONFLICT");
    const sources = await loadPayrollSources(summary.employeeId, month, session);
    const fingerprint = createHash("sha256").update(JSON.stringify(sources.sources)).digest("hex");
    if (fingerprint !== summary.sourceFingerprint) throw ApiError.conflict("Payroll sources changed; recalculate first");
    if (summary.totals?.review.length || !summary.totals || sources.days.some((d) => !d.policy.enabled)) throw ApiError.conflict("Resolve payroll reviews and approve applicable policy before finalizing");
    summary.status = "finalized"; summary.finalizedAt = new Date(); summary.finalizedBy = new Types.ObjectId(String(audit.actorUserId)); summary.revision++;
    await summary.save({ session });
    await recordAudit({ context: audit, action: "payroll.finalized", entityType: "MonthlyPayrollSummary", entityId: summary._id, changes: { month } }, session);
    return summary;
  });
}
export async function adjustDeduction(id: string, input: { basicMinor: number; allowanceMinor: number; fineMinor: number; reason: string; expectedRevision: number }, audit: AuditActorContext) {
  return transaction(async (session) => {
    const line = await EmployeeDeduction.findById(id).session(session);
    if (!line) throw ApiError.notFound("Deduction not found");
    const summary = await MonthlyPayrollSummary.findOne({ employeeId: line.employeeId, month: line.month }).session(session);
    if (!summary || summary.status !== "draft" || summary.revision !== input.expectedRevision || !summary.sourceFingerprint || !summary.totals)
      throw ApiError.conflict("Reload and recalculate the draft before adjusting", "PAYROLL_REVISION_CONFLICT");
    const before = { basicMinor: line.basicMinor, allowanceMinor: line.allowanceMinor, fineMinor: line.fineMinor, review: line.review };
    const sources = await loadPayrollSources(summary.employeeId, summary.month, session);
    if (createHash("sha256").update(JSON.stringify(sources.sources)).digest("hex") !== summary.sourceFingerprint)
      throw ApiError.conflict("Payroll sources changed; recalculate before adjusting");
    const sourceBlockers = new Set(["UNAPPROVED_ATTENDANCE", "UNAPPROVED_LEAVE", "OPEN_ATTENDANCE", "SHIFT_NOT_FINISHED", "MISSING_COMPENSATION", "MISSING_POLICY", "POLICY_SCOPE_REVIEW", "MID_MONTH_SALARY_POLICY_REVIEW", "MID_MONTH_ALLOWANCE_CHANGE_REVIEW", "MID_MONTH_ALLOWANCE_POLICY_REVIEW"]);
    if (line.review.some((r) => sourceBlockers.has(r)))
      throw ApiError.conflict("Resolve missing shifts, source approvals and absences in the source module first");
    const existing = await EmployeeDeduction.find({ employeeId: line.employeeId, month: line.month }).session(session);
    const overrides: Record<string, PayrollOverride> = {};
    for (const item of existing) if (item.adjustment && !item.adjustment.stale) overrides[item.key] = { basicMinor: item.basicMinor,
      allowanceMinor: item.allowanceMinor, fineMinor: item.fineMinor, ...item.adjustment };
    overrides[line.key] = { ...input, actorUserId: String(audit.actorUserId), at: new Date() };
    for (const day of sources.days) if (overrides[day.date]) day.review = [];
    let result;
    try { result = calculatePayroll(sources.days, sources.basicMonthlyMinor, sources.allowanceMinor, overrides); }
    catch (error) { if (error instanceof RangeError) throw ApiError.badRequest(error.message); throw error; }
    summary.totals = result.totals; summary.revision++; summary.markModified("totals");
    for (const calculated of result.lines) {
      await EmployeeDeduction.updateOne({ employeeId: line.employeeId, month: line.month, key: calculated.key },
        { $set: { ...calculated, approvalStatus: calculated.review.length ? "REVIEW" : "APPROVED", revision: summary.revision } }, { session });
    }
    await summary.save({ session });
    await recordAudit({ context: audit, action: "payroll.deduction.adjusted", entityType: "EmployeeDeduction", entityId: line._id,
      changes: { before, after: input } }, session);
    return EmployeeDeduction.findById(id).session(session);
  });
}
export async function refreshDraftPayroll() {
  const drafts = MonthlyPayrollSummary.find({ status: "draft" }).select("employeeId month").cursor();
  for await (const draft of drafts) await recalculatePayroll(String(draft.employeeId), draft.month, { actorType: "system" }, false);
}
