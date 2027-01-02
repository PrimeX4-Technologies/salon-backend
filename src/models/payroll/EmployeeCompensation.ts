import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";
import type { Compensation } from "../../validation/payroll.schemas.js";
export interface CompensationRecord extends Compensation { version: number; employeeId: Types.ObjectId; createdBy?: Types.ObjectId }
const compensation = new Schema<CompensationRecord>({ policyId: { type: String, default: undefined }, employeeId: { type: Schema.Types.ObjectId, required: true, ref: "Employee" },
  version: { type: Number, required: true }, effectiveFrom: { type: String, required: true }, basicMonthlyMinor: { type: Number, required: true, min: 0 },
  attendanceAllowanceMinor: { type: Number, min: 0 }, deductionEligible: { type: Boolean, required: true }, createdBy: Schema.Types.ObjectId }, { timestamps: true, optimisticConcurrency: true });
compensation.index({ employeeId: 1, version: 1 }, { unique: true });
compensation.index({ policyId: 1, employeeId: 1 });
compensation.index({ employeeId: 1, effectiveFrom: 1, version: -1 });
export const EmployeeCompensation = getOrCreateModel<CompensationRecord>("EmployeeCompensation", compensation);
