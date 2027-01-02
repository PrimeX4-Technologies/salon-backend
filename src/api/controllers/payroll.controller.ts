import { createNamedPolicy, updateNamedPolicy, policyRoot, policyResponse } from "../../services/payroll-policies.js";
import { policyListQuerySchema, namedPolicyCreateSchema, namedPolicyUpdateSchema } from "../../validation/payroll.schemas.js";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import type { IStaffAccess } from "../../models/access/StaffAccess.js";
import Employee from "../../models/staff/Employee.js";
import { AttendanceDeductionPolicy, EmployeeCompensation, EmployeeDeduction, MonthlyPayrollSummary } from "../../models/payroll/index.js";
import { ApiError } from "../../utils/ApiError.js";
import { catchAsync } from "../../utils/catchAsync.js";
import { sendPaginated, sendSuccess } from "../../utils/httpResponse.js";
import { currentSystemDate } from "../../utils/dateTime.js";
import { policySchema, compensationSchema, recalculateSchema, finalizeSchema, adjustmentSchema } from "../../validation/payroll.schemas.js";
import type { PayrollQuery } from "../../validation/payroll.schemas.js";
import { appendCompensation, adjustDeduction, finalizePayroll, recalculatePayroll, savePolicy, seedPayrollPolicy } from "../../services/payroll.service.js";
import { recordAudit } from "../../services/audit.service.js";
import { getAuditContext, getValidatedParam } from "./request-audit-context.js";
const scope = (res: Response) => res.locals.staffAccess as IStaffAccess;
const companyScope = (res: Response) => { if (!scope(res).allBranches) throw ApiError.forbidden("Company payroll policy requires all-branch access"); };
const query = (req: Request) => req.query as unknown as PayrollQuery;
const month = (req: Request) => query(req).month ?? currentSystemDate().slice(0, 7);
export function assertPayrollEmployeeScope(access: Pick<IStaffAccess, "allBranches" | "branchIds">, branches: readonly { toString(): string }[]) {
  const allowed = new Set(access.branchIds.map(String));
  if (!access.allBranches && (!branches.length || branches.some((id) => !allowed.has(String(id)))))
    throw ApiError.forbidden("Payroll requires access to every employee branch", "PAYROLL_BRANCH_FORBIDDEN");
}
async function employee(req: Request, res: Response, id?: string, own = false) {
  const value = own ? await Employee.findOne({ userId: req.auth?.userId }).lean() : await Employee.findById(id).lean();
  if (!value) throw ApiError.notFound("Employee not found");
  if (!own) assertPayrollEmployeeScope(scope(res), value.branchIds);
  if (own && query(req).employeeId && query(req).employeeId !== String(value._id)) throw ApiError.forbidden("Only your own payroll is accessible");
  return value;
}
async function employeeFilter(req: Request, res: Response, own = false) {
  if (own || query(req).employeeId) return { employeeId: (await employee(req, res, query(req).employeeId, own))._id };
  const access = scope(res);
  const employees = await Employee.find(access.allBranches ? {} : { "branchIds.0": { $exists: true }, branchIds: { $not: { $elemMatch: { $nin: access.branchIds } } } }).select("_id").lean();
  return { employeeId: { $in: employees.map((e) => e._id) } };
}
const pagination = (q: PayrollQuery, total: number) => ({ page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit), hasNextPage: q.page * q.limit < total, hasPreviousPage: q.page > 1 });
export const getPolicy = catchAsync(async (_req, res) => { companyScope(res); await seedPayrollPolicy(); sendSuccess(res, await AttendanceDeductionPolicy.find({ singletonKey: "company" }).sort({ version: -1 }).lean()); });
export const putPolicy = catchAsync(async (req, res) => { companyScope(res); sendSuccess(res, await savePolicy(policySchema.parse(req.body), getAuditContext(req, res))); });
export const getCompensation = catchAsync(async (req, res) => { const e = await employee(req, res, getValidatedParam(req, "employeeId")); sendSuccess(res, await EmployeeCompensation.find({ employeeId: e._id }).sort({ effectiveFrom: -1, version: -1 }).lean()); });
export const putCompensation = catchAsync(async (req, res) => {
  const e = await employee(req, res, getValidatedParam(req, "employeeId"));
  const result = await mongoose.connection.transaction((session) => appendCompensation(e._id, compensationSchema.parse(req.body), getAuditContext(req, res), session));
  sendSuccess(res, result);
});
export const monthly = catchAsync(async (req, res) => {
  const filter = { ...await employeeFilter(req, res), month: month(req) }, q = query(req);
  const [items, total] = await Promise.all([MonthlyPayrollSummary.find(filter).sort({ employeeId: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), MonthlyPayrollSummary.countDocuments(filter)]);
  sendPaginated(res, items, pagination(q, total));
});
export const monthlyEmployee = (own = false) => catchAsync(async (req, res) => {
  const e = await employee(req, res, own ? undefined : getValidatedParam(req, "employeeId"), own);
  sendSuccess(res, await recalculatePayroll(String(e._id), month(req), getAuditContext(req, res), false));
});
export const deductions = (own = false) => catchAsync(async (req, res) => {
  const filter = { ...await employeeFilter(req, res, own), month: month(req) }, q = query(req);
  const [items, total] = await Promise.all([EmployeeDeduction.find(filter).sort({ date: 1, employeeId: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), EmployeeDeduction.countDocuments(filter)]);
  sendPaginated(res, items, pagination(q, total));
});
export const history = catchAsync(async (req, res) => {
  const q = query(req), filter = { ...await employeeFilter(req, res, true), ...(q.month ? { month: q.month } : {}) };
  const [items, total] = await Promise.all([MonthlyPayrollSummary.find(filter).sort({ month: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), MonthlyPayrollSummary.countDocuments(filter)]);
  sendPaginated(res, items, pagination(q, total));
});
export const recalculate = catchAsync(async (req, res) => { const input = recalculateSchema.parse(req.body); const e = await employee(req, res, input.employeeId); sendSuccess(res, await recalculatePayroll(String(e._id), input.month, getAuditContext(req, res))); });
export const finalize = catchAsync(async (req, res) => { const input = finalizeSchema.parse(req.body); const e = await employee(req, res, input.employeeId); sendSuccess(res, await finalizePayroll(String(e._id), input.month, input.expectedRevision, getAuditContext(req, res))); });
export const adjust = catchAsync(async (req, res) => {
  const line = await EmployeeDeduction.findById(getValidatedParam(req, "id")).lean(); if (!line) throw ApiError.notFound("Deduction not found");
  await employee(req, res, String(line.employeeId)); sendSuccess(res, await adjustDeduction(String(line._id), adjustmentSchema.parse(req.body), getAuditContext(req, res)));
});
export const exportPayroll = catchAsync(async (req, res) => {
  const filter = { ...await employeeFilter(req, res), month: month(req) };
  await recordAudit({ context: getAuditContext(req, res), action: "payroll.exported", entityType: "MonthlyPayrollSummary", changes: { month: month(req), employeeId: query(req).employeeId } });
  res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", `attachment; filename="payroll-${month(req)}.csv"`);
  res.write("employeeId,month,status,basicMinor,allowanceMinor,basicDeductionMinor,allowanceDeductionMinor,fineMinor,totalDeductionMinor,adjustedSalaryMinor\r\n");
  for await (const row of MonthlyPayrollSummary.find(filter).sort({ employeeId: 1 }).cursor()) {
    const t = row.totals; res.write([row.employeeId, row.month, row.status, t?.basicMonthlyMinor, t?.allowanceMinor,
      t?.basicDeductionMinor, t?.allowanceDeductionMinor, t?.fineMinor, t?.totalDeductionMinor, t?.adjustedSalaryMinor].join(",") + "\r\n");
  }
  res.end();
});

export const listPolicies = catchAsync(async (req, res) => {
  companyScope(res); await seedPayrollPolicy();
  const q = policyListQuerySchema.parse(req.query);
  const roots = await AttendanceDeductionPolicy.find({ version: 1 }).sort({ _id: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean();
  const items = [];
  for (const root of roots) {
    const latest = await AttendanceDeductionPolicy.findOne({ singletonKey: root.singletonKey }).sort({ version: -1 }).lean();
    if (latest) items.push(policyResponse(latest, root._id));
  }
  const total = await AttendanceDeductionPolicy.countDocuments({ version: 1 });
  sendPaginated(res, items, pagination({ ...q }, total));
});
export const createPolicy = catchAsync(async (req, res) => { companyScope(res); sendSuccess(res, await createNamedPolicy(namedPolicyCreateSchema.parse(req.body), getAuditContext(req, res))); });
export const updatePolicy = catchAsync(async (req, res) => { companyScope(res); sendSuccess(res, await updateNamedPolicy(getValidatedParam(req, "policyId"), namedPolicyUpdateSchema.parse(req.body), getAuditContext(req, res))); });
export const policyDetail = (history = false) => catchAsync(async (req, res) => {
  companyScope(res); const root = await policyRoot(getValidatedParam(req, "policyId"));
  const filter = { singletonKey: root.singletonKey };
  if (history) {
    const q = policyListQuerySchema.parse(req.query);
    const records = await AttendanceDeductionPolicy.find(filter).sort({ version: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean();
    const total = await AttendanceDeductionPolicy.countDocuments(filter);
    sendPaginated(res, records.map(record => policyResponse(record, root._id)), pagination(q, total));
  } else {
    const latest = await AttendanceDeductionPolicy.findOne(filter).sort({ version: -1 }).lean();
    if (!latest) throw ApiError.notFound("Deduction policy not found");
    sendSuccess(res, policyResponse(latest, root._id));
  }
});
