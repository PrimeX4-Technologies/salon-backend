import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";
import type { PayrollPolicy } from "../../validation/payroll.schemas.js";
export interface PolicyRecord { singletonKey: string; policyId?: Types.ObjectId; name?: string; allBranches?: boolean; branchIds?: Types.ObjectId[]; assignmentRevision?: number; version: number; effectiveFrom: string; rules: PayrollPolicy; createdBy?: Types.ObjectId }
const policy = new Schema<PolicyRecord>({ policyId: Schema.Types.ObjectId, name: String, allBranches: Boolean, branchIds: { type: [Schema.Types.ObjectId], default: undefined }, assignmentRevision: { type: Number, select: false }, singletonKey: { type: String, required: true }, version: { type: Number, required: true },
  effectiveFrom: { type: String, required: true }, rules: { type: Schema.Types.Mixed, required: true }, createdBy: Schema.Types.ObjectId }, { timestamps: true });
policy.index({ singletonKey: 1, version: 1 }, { unique: true });
policy.index({ policyId: 1, effectiveFrom: 1, version: -1 });
policy.index({ effectiveFrom: 1, version: -1 });
export const AttendanceDeductionPolicy = getOrCreateModel<PolicyRecord>("AttendanceDeductionPolicy", policy);
