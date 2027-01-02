import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";
import type { CompensationRecord } from "./EmployeeCompensation.js";
import type { PolicyRecord } from "./AttendanceDeductionPolicy.js";
export interface PayrollTotals { basicMonthlyMinor: number; allowanceMinor: number; basicDeductionMinor: number;
  allowanceDeductionMinor: number; fineMinor: number; totalDeductionMinor: number; remainingAllowanceMinor: number;
  adjustedSalaryMinor: number; lateExcusesUsed: number; lateExcusesRemaining: number; review: string[] }
export interface EarningsSnapshot {
  hireDate: string | null; terminationDate: string | null; employmentStartKnown: boolean;
  calendarDays: number; eligibleDays: number;
  allowanceProrationMode: "full" | "calendar_days"; allowanceChangeMode: "review" | "weighted";
  contractualRates: Array<{ from: string; through: string; compensationEffectiveFrom: string | null;
    basicMonthlyMinor: number | null; attendanceAllowanceMinor: number; allowanceSource: "employee" | "company" | "policy"; policyId?: string; policyVersion?: number; policyName?: string }>;
}
export interface SummaryRecord { employeeId: Types.ObjectId; month: string; status: "draft" | "finalized";
  revision: number; totals?: PayrollTotals; policySnapshots: PolicyRecord[]; salarySnapshots: CompensationRecord[];
  earningsSnapshot?: EarningsSnapshot;
  calculatedAt?: Date; finalizedAt?: Date; finalizedBy?: Types.ObjectId; sourceFingerprint?: string }
const summary = new Schema<SummaryRecord>({ employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true }, month: { type: String, required: true },
  status: { type: String, enum: ["draft", "finalized"], default: "draft" }, revision: { type: Number, default: 0 },
  totals: Schema.Types.Mixed, earningsSnapshot: Schema.Types.Mixed, policySnapshots: [Schema.Types.Mixed], salarySnapshots: [Schema.Types.Mixed], calculatedAt: Date,
  finalizedAt: Date, finalizedBy: Schema.Types.ObjectId, sourceFingerprint: String }, { timestamps: true, optimisticConcurrency: true });
summary.index({ employeeId: 1, month: 1 }, { unique: true });
summary.index({ month: 1, status: 1 });
export const MonthlyPayrollSummary = getOrCreateModel<SummaryRecord>("MonthlyPayrollSummary", summary);
