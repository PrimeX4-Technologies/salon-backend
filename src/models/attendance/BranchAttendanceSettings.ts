import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";
import { ATTENDANCE_DEFAULTS } from "../../config/attendance.js";

export interface IBranchAttendanceSettings {
  branchId: Types.ObjectId;
  latitude?: number;
  longitude?: number;
  revision: number;
  radiusMeters: number;
  maximumAccuracyMeters: number;
  enabled: boolean;
  requireLocation: boolean;
  requireApprovedDevice: boolean;
  requireAdminApproval: boolean;
  maxApprovedDevices: number;
  earlyCheckInMinutes: number;
  lateGraceMinutes: number;
  checkoutGraceMinutes: number;
  overtimeAfterMinutes: number;
  holidayDates: string[];
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IBranchAttendanceSettings>({
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true },
  latitude: { type: Number, required(this: IBranchAttendanceSettings): boolean { return this.requireLocation; }, min: -90, max: 90 },
  longitude: { type: Number, required(this: IBranchAttendanceSettings): boolean { return this.requireLocation; }, min: -180, max: 180 },
  revision: { type: Number, default: 0, required: true, min: 0, validate: Number.isSafeInteger },
  radiusMeters: { type: Number, required: true, default: ATTENDANCE_DEFAULTS.radiusMeters, min: 20, max: 5000 },
  maximumAccuracyMeters: { type: Number, required: true, default: ATTENDANCE_DEFAULTS.maximumAccuracyMeters, min: 5, max: 500 },
  enabled: { type: Boolean, default: false },
  requireLocation: { type: Boolean, default: true },
  requireApprovedDevice: { type: Boolean, default: true },
  requireAdminApproval: { type: Boolean, default: false },
  maxApprovedDevices: { type: Number, default: ATTENDANCE_DEFAULTS.maxApprovedDevices, min: 1, max: 10 },
  earlyCheckInMinutes: { type: Number, default: ATTENDANCE_DEFAULTS.earlyCheckInMinutes, min: 0, max: 240 },
  lateGraceMinutes: { type: Number, default: 15, min: 0, max: 120 },
  checkoutGraceMinutes: { type: Number, default: ATTENDANCE_DEFAULTS.checkoutGraceMinutes, min: 0, max: 120 },
  overtimeAfterMinutes: { type: Number, default: ATTENDANCE_DEFAULTS.overtimeAfterMinutes, min: 0, max: 240 },
  holidayDates: { type: [String], default: [] },
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ branchId: 1 }, { unique: true });
export default getOrCreateModel<IBranchAttendanceSettings>("BranchAttendanceSettings", schema);
