import { describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { ATTENDANCE_DEFAULTS } from "../config/attendance.js";
import BranchAttendanceSettings from "../models/attendance/BranchAttendanceSettings.js";
import { attendanceSettingsConfigurationSchema, branchAttendanceSettingsSchema } from "./attendance.schemas.js";
import { openApiDocument } from "../docs/openapi.js";

const minimal = { lateGraceMinutes: 12, enabled: true, requireLocation: false, requireApprovedDevice: true, requireAdminApproval: false };
describe("attendance settings validation", () => {
  it("initializes with five explicit fields and shared defaults without coordinates", () => {
    expect(branchAttendanceSettingsSchema.parse(minimal)).toEqual(minimal);
    const result = attendanceSettingsConfigurationSchema.parse(minimal);
    expect(result).toEqual({ ...minimal, ...ATTENDANCE_DEFAULTS, holidayDates: [] });
    expect(result).not.toHaveProperty("latitude"); expect(result).not.toHaveProperty("longitude");
    for (const key of Object.keys(minimal)) {
      const missing: Record<string, unknown> = { ...minimal }; delete missing[key];
      expect(attendanceSettingsConfigurationSchema.safeParse(missing).success, key).toBe(false);
    }
  });
  it("keeps omissions out of partial requests, including holidays and false/zero values", () => {
    expect(branchAttendanceSettingsSchema.parse({ lateGraceMinutes: 0, enabled: false })).toEqual({ lateGraceMinutes: 0, enabled: false });
    expect(branchAttendanceSettingsSchema.safeParse({}).success).toBe(false);
    expect(branchAttendanceSettingsSchema.safeParse({ expectedRevision: 0 }).success).toBe(false);
    for (const patch of [{ latitude: null }, { radiusMeters: 0 }, { radiusMeters: 20.5 }, { maximumAccuracyMeters: 501 }, { lateGraceMinutes: 121 }, { expectedRevision: -1 }, { expectedRevision: 1.5 }, { holidayDates: ["2026-02-30"] }, { revision: 1 }]) {
      expect(branchAttendanceSettingsSchema.safeParse(patch).success).toBe(false);
    }
  });
  it("requires valid coordinates only for location enforcement and allows real zero coordinates", () => {
    const enabled = { ...minimal, requireLocation: true };
    expect(attendanceSettingsConfigurationSchema.safeParse(enabled).success).toBe(false);
    expect(attendanceSettingsConfigurationSchema.safeParse({ ...enabled, latitude: 7 }).success).toBe(false);
    for (const patch of [{ latitude: 91, longitude: 80 }, { latitude: 7, longitude: Infinity }, { latitude: NaN, longitude: 80 }, { latitude: 7, longitude: 80, radiusMeters: 0 }]) {
      expect(attendanceSettingsConfigurationSchema.safeParse({ ...enabled, ...patch }).success).toBe(false);
    }
    expect(attendanceSettingsConfigurationSchema.parse({ ...enabled, latitude: 0, longitude: 0 })).toMatchObject({ latitude: 0, longitude: 0 });
  });
  it("validates absent coordinates conditionally in the database model", async () => {
    const model = new BranchAttendanceSettings({ branchId: new Types.ObjectId(), ...minimal });
    await expect(model.validate()).resolves.toBeUndefined();
    expect(model.latitude).toBeUndefined(); expect(model.radiusMeters).toBe(ATTENDANCE_DEFAULTS.radiusMeters);
    model.requireLocation = true;
    await expect(model.validate()).rejects.toThrow(/latitude|longitude/);
    model.latitude = 7; model.longitude = 80;
    await expect(model.validate()).resolves.toBeUndefined();
  });
  it("documents partial input, initial defaults, conditional location and required response revision", () => {
    const schemas = openApiDocument.components.schemas as Record<string, Record<string, unknown>>;
    expect(schemas.AttendanceSettingsInput.required).toBeUndefined();
    expect(schemas.AttendanceSettingsInput).toHaveProperty("anyOf");
    expect(schemas.AttendanceSettingsConfiguration.anyOf).toContainEqual({ properties: { requireLocation: { const: true } }, required: ["requireLocation", "latitude", "longitude"] });
    const initial = schemas.AttendanceSettingsConfiguration.properties as Record<string, { default?: unknown }>;
    for (const [key, value] of Object.entries(ATTENDANCE_DEFAULTS)) expect(initial[key].default).toBe(value);
    expect(schemas.AttendanceSettings.required).toContain("revision");
    expect(schemas.AttendanceSettings.required).not.toContain("latitude");
    expect(schemas.AttendanceSettings.required).not.toContain("longitude");
  });
});
