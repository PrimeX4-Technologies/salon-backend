import mongoose, { Types, type ClientSession } from "mongoose";
import type { z } from "zod";
import { AttendanceDeductionPolicy, EmployeeCompensation, MonthlyPayrollSummary } from "../models/payroll/index.js";
import type { PolicyRecord } from "../models/payroll/AttendanceDeductionPolicy.js";
import Branch from "../models/business/Branch.js";
import { ApiError } from "../utils/ApiError.js";
import { namedPolicyCreateSchema, namedPolicyUpdateSchema } from "../validation/payroll.schemas.js";
import { recordAudit, type AuditActorContext } from "./audit.service.js";
import { invalidatePayroll } from "./payroll-invalidation.js";

type StoredPolicy = PolicyRecord & { _id: Types.ObjectId };
export function policyResponse(record: StoredPolicy, rootId: Types.ObjectId) {
  return { ...record, policyId: rootId, name: record.name ?? "Company default", allBranches: record.allBranches ?? true, branchIds: record.branchIds ?? [] };
}
export async function policyRoot(id: string, session?: ClientSession) {
  const root = await AttendanceDeductionPolicy.findById(id).session(session ?? null).lean();
  if (!root || root.version !== 1 || (root.singletonKey !== "company" && !root.policyId?.equals(new Types.ObjectId(id))))
    throw ApiError.notFound("Deduction policy not found", "PAYROLL_POLICY_NOT_FOUND");
  return root;
}
export function assertPolicyBranches(policy: Pick<PolicyRecord, "allBranches" | "branchIds">, branches: readonly { toString(): string }[]) {
  if (policy.allBranches !== false) return;
  const allowed = new Set(policy.branchIds?.map(String));
  if (!branches.length || branches.some(branch => !allowed.has(String(branch))))
    throw ApiError.forbidden("Deduction policy must cover every employee branch", "PAYROLL_POLICY_SCOPE_FORBIDDEN");
}
export async function validatePolicyAssignment(id: string, effectiveFrom: string, branches: readonly Types.ObjectId[], session: ClientSession) {
  const root = await policyRoot(id, session);
  assertPolicyBranches(root, branches);
  if (!await AttendanceDeductionPolicy.exists({ singletonKey: root.singletonKey, effectiveFrom: { $lte: effectiveFrom } }).session(session))
    throw ApiError.badRequest("Policy has no version effective on the compensation date", "PAYROLL_POLICY_NOT_EFFECTIVE");
  // Serialize assignments with policy edits, even when an employee has no draft yet.
  await AttendanceDeductionPolicy.updateOne({ _id: root._id }, { $inc: { assignmentRevision: 1 } }, { session });
}
export async function createNamedPolicy(input: z.input<typeof namedPolicyCreateSchema>, audit: AuditActorContext) {
  const value = namedPolicyCreateSchema.parse(input);
  return mongoose.connection.transaction(async session => {
    for (const branchId of value.branchIds) if (!await Branch.exists({ _id: branchId }).session(session)) throw ApiError.badRequest("Policy branch does not exist");
    const policyId = new Types.ObjectId();
    const [record] = await AttendanceDeductionPolicy.create([{ ...value, _id: policyId, policyId, singletonKey: `policy:${String(policyId)}`, version: 1, effectiveFrom: value.rules.effectiveFrom, createdBy: audit.actorUserId }], { session });
    await recordAudit({ context: audit, action: "payroll.policy.created", entityType: "AttendanceDeductionPolicy", entityId: record._id, changes: { policyId: String(policyId), version: 1, name: value.name } }, session);
    return policyResponse(record.toObject(), policyId);
  });
}
export async function updateNamedPolicy(id: string, input: z.input<typeof namedPolicyUpdateSchema>, audit: AuditActorContext) {
  const value = namedPolicyUpdateSchema.parse(input);
  return mongoose.connection.transaction(async session => {
    const root = await policyRoot(id, session);
    const latest = await AttendanceDeductionPolicy.findOne({ singletonKey: root.singletonKey }).sort({ version: -1 }).session(session);
    if (!latest || latest.version !== value.expectedVersion) throw ApiError.conflict("Reload the latest policy version", "PAYROLL_POLICY_REVISION_CONFLICT");
    await AttendanceDeductionPolicy.updateOne({ _id: root._id }, { $inc: { assignmentRevision: 1 } }, { session });
    const rules = { ...value.rules, allowanceProrationMode: value.rules.allowanceProrationMode ?? latest.rules.allowanceProrationMode ?? "full" as const,
      allowanceChangeMode: value.rules.allowanceChangeMode ?? latest.rules.allowanceChangeMode ?? "review" as const };
    const [record] = await AttendanceDeductionPolicy.create([{ policyId: root._id, singletonKey: root.singletonKey, name: value.name ?? latest.name ?? "Company default", allBranches: root.allBranches ?? true, branchIds: root.branchIds ?? [], version: latest.version + 1, effectiveFrom: rules.effectiveFrom, rules, createdBy: audit.actorUserId }], { session });
    if (root.singletonKey === "company") await invalidatePayroll(undefined, session);
    else {
      const employees = await EmployeeCompensation.distinct("employeeId", { policyId: String(root._id) }).session(session);
      await MonthlyPayrollSummary.updateMany({ employeeId: { $in: employees }, status: "draft" }, { $inc: { revision: 1 }, $unset: { sourceFingerprint: 1 } }, { session });
    }
    await recordAudit({ context: audit, action: "payroll.policy.created", entityType: "AttendanceDeductionPolicy", entityId: record._id, changes: { policyId: id, version: record.version, effectiveFrom: record.effectiveFrom } }, session);
    return policyResponse(record.toObject(), root._id);
  });
}
