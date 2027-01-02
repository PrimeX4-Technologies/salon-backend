import { z } from "zod";
import { isValidLocalDate } from "../models/core/shared.js";
import { objectIdSchema } from "./common.schemas.js";
const money = z.number().int().min(0).max(1_000_000_000_000);
const date = z.string().refine(isValidLocalDate, "Use a real YYYY-MM-DD date").describe("Real local calendar date in YYYY-MM-DD format; invalid dates are rejected");
const percent = z.number().int().min(0).max(10000);
export const compensationSchema = z.object({ policyId: objectIdSchema.nullable().optional().describe("Stable deduction policy ID. Explicit null selects company default; omitted on a compensation write preserves the assignment effective at effectiveFrom. Legacy absence means company default."), effectiveFrom: date, basicMonthlyMinor: money,
  attendanceAllowanceMinor: money.optional(), deductionEligible: z.boolean() }).strict();
export const policySchema = z.object({ effectiveFrom: date, enabled: z.boolean(), attendanceAllowanceMinor: money,
  allowanceProrationMode: z.enum(["full", "calendar_days"]).optional().describe("Omitted legacy setting means full allowance for any eligible employment days; calendar_days weights by eligible days over all calendar days"),
  allowanceChangeMode: z.enum(["review", "weighted"]).optional().describe("Omitted means review: rate changes during employment block finalization. weighted blends effective daily rates; never resets the remaining allowance"),
  salaryProrationMode: z.enum(["calendar_days", "month_start"]), halfDayFineMinor: money,
  divisorMode: z.enum(["fixed", "scheduled"]), fixedDays: z.number().int().min(1).max(366),
  fullDayBasicBps: percent, fullDayAllowanceBps: percent, halfDayBasicBps: percent, halfDayAllowanceBps: percent,
  monthlyLateExcuses: z.number().int().min(0).max(1000), halfDayThresholdMinutes: z.number().int().min(1).max(1440),
  graceConsumesExcuse: z.boolean(), halfDayConsumesExcuse: z.boolean(), halfDayAdditionalFine: z.boolean(),
  lateTiers: z.array(z.object({ overMinutes: z.number().int().min(0).max(1440),
    throughMinutes: z.number().int().min(1).max(1440), fineMinor: money }).strict()).max(100),
}).strict().superRefine((v, ctx) => {
  for (let i = 0; i < v.lateTiers.length; i++) {
    const t = v.lateTiers[i];
    if (t.throughMinutes <= t.overMinutes || t.throughMinutes > v.halfDayThresholdMinutes ||
      (i > 0 && t.overMinutes < v.lateTiers[i - 1].throughMinutes))
      ctx.addIssue({ code: "custom", path: ["lateTiers", i], message: "Tiers must be ordered, non-overlapping and within half-day threshold" });
  }
});
export const namedPolicyCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  allBranches: z.boolean().default(true),
  branchIds: z.array(objectIdSchema).max(100).default([]),
  rules: policySchema,
}).strict().superRefine((value, ctx) => {
  if (value.allBranches ? value.branchIds.length > 0 : value.branchIds.length === 0)
    ctx.addIssue({ code: "custom", path: ["branchIds"], message: "All-branch policies require empty branchIds; scoped policies require branches" });
  if (new Set(value.branchIds).size !== value.branchIds.length)
    ctx.addIssue({ code: "custom", path: ["branchIds"], message: "Duplicate branches are not allowed" });
});
export const namedPolicyUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(), rules: policySchema,
  expectedVersion: z.number().int().min(1).describe("Latest appended policy version, including future-dated versions. Stale edits return 409 PAYROLL_POLICY_REVISION_CONFLICT."),
}).strict();
export const policyListQuerySchema = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) }).strict();
export const payrollQuerySchema = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  employeeId: objectIdSchema.optional(), page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25) }).strict();
export const recalculateSchema = z.object({ employeeId: objectIdSchema, month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).strict();
export const finalizeSchema = recalculateSchema.extend({ expectedRevision: z.number().int().min(0).describe("Current calculated draft summary revision; stale or finalized records return 409 PAYROLL_REVISION_CONFLICT") });
export const adjustmentSchema = z.object({ basicMinor: money, allowanceMinor: money, fineMinor: money,
  reason: z.string().trim().min(3).max(1000), expectedRevision: z.number().int().min(0).describe("Current calculated draft summary revision; stale or finalized records return 409 PAYROLL_REVISION_CONFLICT") }).strict();
export type PayrollPolicy = z.infer<typeof policySchema>;
export type Compensation = z.infer<typeof compensationSchema>;
export type PayrollQuery = z.infer<typeof payrollQuerySchema>;
export const INITIAL_POLICY: PayrollPolicy = { effectiveFrom: "1970-01-01", enabled: false,
  attendanceAllowanceMinor: 500000, salaryProrationMode: "calendar_days", halfDayFineMinor: 0, divisorMode: "fixed", fixedDays: 26,
  fullDayBasicBps: 10000, fullDayAllowanceBps: 5000, halfDayBasicBps: 5000, halfDayAllowanceBps: 2500,
  monthlyLateExcuses: 2, halfDayThresholdMinutes: 90, graceConsumesExcuse: false,
  halfDayConsumesExcuse: false, halfDayAdditionalFine: false,
  lateTiers: [{ overMinutes: 15, throughMinutes: 30, fineMinor: 5000 },
    { overMinutes: 30, throughMinutes: 45, fineMinor: 10000 },
    { overMinutes: 45, throughMinutes: 60, fineMinor: 15000 },
    { overMinutes: 60, throughMinutes: 90, fineMinor: 20000 }] };
