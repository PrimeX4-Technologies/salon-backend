import { z } from "zod";
import { isValidLocalDate } from "../models/core/shared.js";
import { ATTENDANCE_DEFAULTS } from "../config/attendance.js";

const id = z.string().regex(/^[0-9a-fA-F]{24}$/);
const date = z.string().refine(isValidLocalDate, "Use a valid YYYY-MM-DD date");
const instant = z.iso.datetime({ offset: true });
export const attendanceIdParams = z.strictObject({ id });
export const attendanceBranchParams = z.strictObject({ branchId: id });
export const attendanceDeviceParams = z.strictObject({ id });
export const attendanceActionSchema = z.strictObject({
  branchId: id,
  deviceId: z.string().min(16).max(128),
  deviceSecret: z.string().min(32).max(256),
  location: z.strictObject({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    accuracy: z.number().finite().positive().max(10_000),
    capturedAt: instant,
  }).optional(),
  note: z.string().trim().max(1000).optional(),
});
export const attendanceQrSchema = z.strictObject({
  mode: z.enum(["check-in", "check-out"]),
});
export const attendanceScanSchema = z.strictObject({
  token: z.string().trim().min(32).max(2048),
});
export const deviceRegisterSchema = z.strictObject({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  label: z.string().trim().min(2).max(80),
  browser: z.string().trim().max(80).optional(),
  os: z.string().trim().max(80).optional(),
});
export const deviceUpdateSchema = z.strictObject({
  status: z.enum(["approved", "rejected", "revoked"]).optional(),
  label: z.string().trim().min(2).max(80).optional(),
}).refine((value) => value.status || value.label, "Provide a status or label");
export const ownDeviceUpdateSchema = z.strictObject({
  status: z.literal("revoked").optional(),
  label: z.string().trim().min(2).max(80).optional(),
}).refine((value) => value.status || value.label, "Provide a status or label");
const attendanceSettingsFields = z.strictObject({
  latitude: z.number().finite().min(-90).max(90).optional(),
  longitude: z.number().finite().min(-180).max(180).optional(),
  radiusMeters: z.number().int().min(20).max(5000),
  maximumAccuracyMeters: z.number().int().min(5).max(500),
  enabled: z.boolean(),
  requireLocation: z.boolean(),
  requireApprovedDevice: z.boolean(),
  requireAdminApproval: z.boolean(),
  maxApprovedDevices: z.number().int().min(1).max(10),
  earlyCheckInMinutes: z.number().int().min(0).max(240),
  lateGraceMinutes: z.number().int().min(0).max(120),
  checkoutGraceMinutes: z.number().int().min(0).max(120),
  overtimeAfterMinutes: z.number().int().min(0).max(240),
  holidayDates: z.array(date).max(366),
});
export const attendanceSettingsConfigurationSchema = attendanceSettingsFields.extend({
  radiusMeters: attendanceSettingsFields.shape.radiusMeters.default(ATTENDANCE_DEFAULTS.radiusMeters),
  maximumAccuracyMeters: attendanceSettingsFields.shape.maximumAccuracyMeters.default(ATTENDANCE_DEFAULTS.maximumAccuracyMeters),
  maxApprovedDevices: attendanceSettingsFields.shape.maxApprovedDevices.default(ATTENDANCE_DEFAULTS.maxApprovedDevices),
  earlyCheckInMinutes: attendanceSettingsFields.shape.earlyCheckInMinutes.default(ATTENDANCE_DEFAULTS.earlyCheckInMinutes),
  checkoutGraceMinutes: attendanceSettingsFields.shape.checkoutGraceMinutes.default(ATTENDANCE_DEFAULTS.checkoutGraceMinutes),
  overtimeAfterMinutes: attendanceSettingsFields.shape.overtimeAfterMinutes.default(ATTENDANCE_DEFAULTS.overtimeAfterMinutes),
  holidayDates: attendanceSettingsFields.shape.holidayDates.default([]),
}).superRefine((settings, context) => {
  if (settings.requireLocation) {
    for (const key of ["latitude", "longitude"] as const) {
      if (settings[key] === undefined) context.addIssue({ code: "custom", path: [key], message: "Coordinates are required when location enforcement is enabled" });
    }
  }
});
// Do not apply defaults to a partial request: omission must preserve stored values.
export const branchAttendanceSettingsSchema = attendanceSettingsFields.partial().extend({
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
    .describe("Optional optimistic concurrency precondition. Use the GET revision; 0 represents unconfigured or legacy settings. Stale writes return 409 ATTENDANCE_SETTINGS_REVISION_CONFLICT."),
}).refine((input) => Object.keys(input).some((key) => key !== "expectedRevision"), "Provide at least one setting");
export const attendanceListSchema = z.strictObject({
  from: date.optional(), to: date.optional(),
  branchId: id.optional(), employeeId: id.optional(),
  status: z.enum(["OPEN", "COMPLETED", "MISSED", "ON_LEAVE"]).optional(),
  approvalStatus: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
  risk: z.enum(["yes", "no"]).optional(),
  deviceId: id.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).refine((q) => !q.from || !q.to || q.from <= q.to, "from must precede to");
export const attendanceManualSchema = z.strictObject({
  employeeId: id, branchId: id, attendanceDate: date,
  checkInAt: instant, checkOutAt: instant.optional(),
  reason: z.string().trim().min(10).max(1000),
  adminNote: z.string().trim().max(2000).optional(),
}).refine((b) => !b.checkOutAt || b.checkOutAt > b.checkInAt, "Checkout must be after check-in");
export const attendanceCorrectionSchema = z.strictObject({
  checkInAt: instant.optional(), checkOutAt: instant.nullable().optional(),
  reason: z.string().trim().min(10).max(1000),
  adminNote: z.string().trim().max(2000).optional(),
});
export const attendanceDecisionSchema = z.strictObject({
  decision: z.enum(["APPROVED", "REJECTED", "CORRECTION_REQUESTED"]),
  remark: z.string().trim().min(3).max(2000),
});
export const attendanceBulkDecisionSchema = z.strictObject({
  ids: z.array(id).min(1).max(100),
  decision: z.enum(["APPROVED", "REJECTED"]),
  remark: z.string().trim().min(3).max(2000),
});
export const attendanceExportSchema = attendanceListSchema.safeExtend({
  format: z.enum(["csv", "xlsx"]).default("csv"),
  layout: z.enum(["detailed", "matrix"]).default("detailed"),
});
export const attendanceDeviceListSchema = z.strictObject({
  branchId: id.optional(), employeeId: id.optional(),
  status: z.enum(["pending", "approved", "rejected", "revoked"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type AttendanceAction = z.infer<typeof attendanceActionSchema>;
export type AttendanceQr = z.infer<typeof attendanceQrSchema>;
export type AttendanceList = z.infer<typeof attendanceListSchema>;
export type AttendanceManual = z.infer<typeof attendanceManualSchema>;
export type AttendanceCorrection = z.infer<typeof attendanceCorrectionSchema>;
export type AttendanceDecision = z.infer<typeof attendanceDecisionSchema>;
export type AttendanceSettingsInput = z.infer<typeof branchAttendanceSettingsSchema>;
