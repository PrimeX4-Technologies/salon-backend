import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";
import type { Compensation, PayrollPolicy } from "../../validation/payroll.schemas.js";
export interface DeductionLine { key: string; date: string; kind: string; sourceIds: string[]; review: string[];
  basicMinor: number; allowanceMinor: number; fineMinor: number; allowanceBeforeMinor: number; allowanceAfterMinor: number;
  graceMinutes: number; scheduledMinutes: number; unpaidMinutes: number; paidMinutes: number;
  delayMinutes: number; excuseUsed: boolean; policySnapshot: PayrollPolicy; salarySnapshot: Compensation;
  adjustment?: { reason: string; actorUserId: string; at: Date; stale?: boolean } }
export interface DeductionRecord extends DeductionLine { employeeId: Types.ObjectId; month: string; approvalStatus: "REVIEW" | "APPROVED"; revision: number }
const deduction = new Schema<DeductionRecord>({ employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
  month: { type: String, required: true }, key: { type: String, required: true }, date: String, kind: String, sourceIds: [String], review: [String],
  basicMinor: Number, allowanceMinor: Number, fineMinor: Number, allowanceBeforeMinor: Number, allowanceAfterMinor: Number,
  graceMinutes: Number, scheduledMinutes: Number, unpaidMinutes: Number, paidMinutes: Number,
  delayMinutes: Number, excuseUsed: Boolean, policySnapshot: Schema.Types.Mixed, salarySnapshot: Schema.Types.Mixed,
  adjustment: Schema.Types.Mixed, approvalStatus: { type: String, enum: ["REVIEW", "APPROVED"] }, revision: Number }, { timestamps: true });
deduction.index({ employeeId: 1, month: 1, key: 1 }, { unique: true });
export const EmployeeDeduction = getOrCreateModel<DeductionRecord>("EmployeeDeduction", deduction);
