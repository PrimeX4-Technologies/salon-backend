import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";
import type { PayrollPolicy } from "../../validation/payroll.schemas.js";
export interface PolicyRecord { singletonKey: string; version: number; effectiveFrom: string; rules: PayrollPolicy; createdBy?: Types.ObjectId }
const policy = new Schema<PolicyRecord>({ singletonKey: { type: String, required: true }, version: { type: Number, required: true },
  effectiveFrom: { type: String, required: true }, rules: { type: Schema.Types.Mixed, required: true }, createdBy: Schema.Types.ObjectId }, { timestamps: true });
policy.index({ singletonKey: 1, version: 1 }, { unique: true });
policy.index({ effectiveFrom: 1, version: -1 });
export const AttendanceDeductionPolicy = getOrCreateModel<PolicyRecord>("AttendanceDeductionPolicy", policy);
