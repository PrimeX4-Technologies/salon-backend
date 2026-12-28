import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createHash } from "node:crypto";
import mongoose, { Types } from "mongoose";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../config/env.js";
import { ATTENDANCE_DEFAULTS } from "../../config/attendance.js";
import User, { type UserRole } from "../../models/auth/User.js";
import StaffAccess, { type StaffPermission } from "../../models/access/StaffAccess.js";
import Branch from "../../models/business/Branch.js";
import BranchAttendanceSettings, { type IBranchAttendanceSettings } from "../../models/attendance/BranchAttendanceSettings.js";
import AttendanceRecord from "../../models/attendance/AttendanceRecord.js";
import AttendanceDevice from "../../models/attendance/AttendanceDevice.js";
import Employee from "../../models/staff/Employee.js";
import AuditLog from "../../models/audit/AuditLog.js";
import { MonthlyPayrollSummary } from "../../models/payroll/index.js";
import { tokenService, type AuthSession } from "../../services/token.service.js";
import { redisService } from "../../services/redis.service.js";
import { attendanceService } from "../../services/attendance.service.js";
import { errorHandler } from "../middlewares/error.middleware.js";
import { adminAttendanceRouter, employeeAttendanceRouter } from "./attendance.routes.js";
import { openApiDocument } from "../../docs/openapi.js";

type HttpResponse = Omit<request.Response, "body"> & { body: { data: Omit<IBranchAttendanceSettings, "branchId"> & { branchId: string }; error: { code: string } } };
const typed = (response: request.Response) => response as HttpResponse;
const minimal = { lateGraceMinutes: 12, enabled: true, requireLocation: false, requireApprovedDevice: true, requireAdminApproval: false };
const uri = process.env.PAYROLL_TEST_MONGO_URI;
// Reuse the existing opt-in disposable replica-set setup, never application MONGO_URI.
describe.skipIf(!uri)("attendance settings HTTP and MongoDB contracts", () => {
  const app = express(); app.use(express.json());
  app.use("/api/v1/admin/attendance", adminAttendanceRouter);
  app.use("/api/v1/employees/me/attendance", employeeAttendanceRouter);
  app.use(errorHandler);
  const path = "/api/v1/admin/attendance/branches/{branchId}/settings";
  const branchId = new Types.ObjectId(), otherBranch = new Types.ObjectId(), adminId = new Types.ObjectId();
  const url = `/api/v1/admin/attendance/branches/${String(branchId)}/settings`;
  const sessions = new Map<string, AuthSession>();
  const models = [User, StaffAccess, Branch, BranchAttendanceSettings, AttendanceRecord, AttendanceDevice, Employee, AuditLog, MonthlyPayrollSummary];
  let admin: string;
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `attendance_settings_test_${process.pid}` });
    for (const model of models) await model.createIndexes();
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  async function identity(role: UserRole, permissions: StaffPermission[] = [], branches?: Types.ObjectId[], userId = new Types.ObjectId()) {
    const user = await User.create({ _id: userId, name: "Attendance Test", email: `${String(userId)}@example.test`, role, authMethods: ["local"], passwordChangedAt: new Date() });
    await StaffAccess.create({ userId, permissions, status: "active", allBranches: !branches, branchIds: branches ?? [] });
    const sessionId = String(new Types.ObjectId());
    sessions.set(sessionId, { userId: String(userId), role, tokenVersion: user.tokenVersion, familyId: sessionId, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() });
    return jwt.sign({ type: "access", role, tokenVersion: user.tokenVersion }, config.JWT_ACCESS_SECRET,
      { algorithm: "HS256", subject: String(userId), jwtid: sessionId, issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, expiresIn: 60 });
  }
  beforeEach(async () => {
    for (const model of models) await model.collection.deleteMany({});
    sessions.clear();
    vi.spyOn(tokenService, "getActiveSession").mockImplementation((id) => Promise.resolve(sessions.get(id) ?? null));
    admin = await identity("admin", ["manage_attendance_settings", "manage_attendance"], undefined, adminId);
    await Branch.create([{ _id: branchId, name: "Main Salon", code: "MAIN" }, { _id: otherBranch, name: "Other Salon", code: "OTHER" }]);
  });
  const put = (body: object, token = admin, target = url) => request(app).put(target).auth(token, { type: "bearer" }).send(body).then(typed);
  const get = (token = admin) => request(app).get(url).auth(token, { type: "bearer" }).then(typed);
  function dereference(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(dereference);
    if (!value || typeof value !== "object") return value;
    const object = value as Record<string, unknown>;
    if (typeof object.$ref === "string") {
      let target: unknown = openApiDocument;
      for (const key of object.$ref.slice(2).split("/")) target = (target as Record<string, unknown>)[key];
      return dereference(target);
    }
    return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, dereference(child)]));
  }
  function contract(method: "get" | "put", response: HttpResponse) {
    const operation = openApiDocument.paths[path][method] as { responses: Record<string, { content: Record<string, { schema: unknown }> }> };
    const schema = dereference(operation.responses[String(response.status)].content["application/json"].schema);
    const result = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(response.body);
    expect(result.success, JSON.stringify(result.error?.issues)).toBe(true);
  }
  it("returns null before setup then initializes minimal input, defaults, revision and audited envelope", async () => {
    const missing = await get(); expect(missing.status).toBe(200); expect(missing.body.data).toBeNull(); contract("get", missing);
    const initialized = await put({ ...minimal, expectedRevision: 0 });
    expect(initialized.status).toBe(200); contract("put", initialized);
    expect(initialized.body.data).toMatchObject({ ...minimal, ...ATTENDANCE_DEFAULTS, revision: 1, holidayDates: [], branchId: String(branchId) });
    expect(initialized.body.data).not.toHaveProperty("latitude"); expect(initialized.body.data).not.toHaveProperty("longitude");
    const saved = await get(); contract("get", saved); expect(saved.body.data).toEqual(initialized.body.data);
    expect(await AuditLog.countDocuments({ action: "attendance.settings.updated" })).toBe(1);
  });
  it("rejects missing initial policy choices, invalid fields and empty patches without creating data", async () => {
    for (const key of Object.keys(minimal)) {
      const body: Record<string, unknown> = { ...minimal }; delete body[key];
      const result = await put(body); expect(result.status, key).toBe(400); contract("put", result);
    }
    for (const body of [{}, { expectedRevision: 0 }, { ...minimal, latitude: null }, { ...minimal, radiusMeters: 0 }]) expect((await put(body)).status).toBe(400);
    expect(await BranchAttendanceSettings.countDocuments()).toBe(0);
    expect(await AuditLog.countDocuments({ action: "attendance.settings.updated" })).toBe(0);
  });
  it("validates the merged location config; optional coordinates remain absent until explicitly provided", async () => {
    expect((await put({ ...minimal, requireLocation: true })).status).toBe(400);
    await put(minimal);
    expect((await put({ requireLocation: true, expectedRevision: 1 })).status).toBe(400);
    expect((await get()).body.data.revision).toBe(1);
    expect((await put({ latitude: 7, expectedRevision: 1 })).status).toBe(200);
    expect((await put({ requireLocation: true, expectedRevision: 2 })).status).toBe(400);
    const enabled = await put({ longitude: 80, requireLocation: true, expectedRevision: 2 });
    expect(enabled.status).toBe(200); contract("put", enabled);
    expect(enabled.body.data).toMatchObject({ latitude: 7, longitude: 80, requireLocation: true, revision: 3 });
    expect((await put({ latitude: 91, expectedRevision: 3 })).status).toBe(400);
    expect((await put({ requireLocation: false, expectedRevision: 3 })).body.data).toMatchObject({ latitude: 7, longitude: 80, revision: 4 });
  });
  it("preserves omitted numeric settings, holidays, flags and explicit zero/false values", async () => {
    await put({ ...minimal, radiusMeters: 333, maxApprovedDevices: 4, holidayDates: ["2026-12-25"] });
    const changed = await put({ lateGraceMinutes: 0, enabled: false, expectedRevision: 1 });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({ lateGraceMinutes: 0, enabled: false, radiusMeters: 333, maxApprovedDevices: 4, holidayDates: ["2026-12-25"], requireApprovedDevice: true, revision: 2 });
    const last = await AuditLog.findOne({ action: "attendance.settings.updated" }).select("+changes").sort({ _id: -1 }).lean();
    expect(last?.changes).toHaveProperty("after.revision", 2);
  });
  it("supports legacy full clients and revisionless records without a migration or changing coordinates", async () => {
    await put({ ...minimal, latitude: 0, longitude: 0, requireLocation: true });
    await BranchAttendanceSettings.collection.updateOne({ branchId }, { $unset: { revision: "" } });
    const legacy = await get(); expect(legacy.body.data.revision).toBe(0); contract("get", legacy);
    expect((await put({ lateGraceMinutes: 19, expectedRevision: 0 })).body.data).toMatchObject({ revision: 1, latitude: 0, longitude: 0, requireLocation: true });
    const oldClient = await put({ ...minimal, ...ATTENDANCE_DEFAULTS, latitude: 0, longitude: 0, requireLocation: true, holidayDates: [] });
    expect(oldClient.status).toBe(200); expect(oldClient.body.data.revision).toBe(2);
  });
  it("atomically rejects concurrent same-revision updates without duplicate audits", async () => {
    await put(minimal);
    const responses = await Promise.all([put({ lateGraceMinutes: 21, expectedRevision: 1 }), put({ lateGraceMinutes: 22, expectedRevision: 1 })]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const conflict = responses.find((r) => r.status === 409)!;
    expect(conflict.body.error.code).toBe("ATTENDANCE_SETTINGS_REVISION_CONFLICT"); contract("put", conflict);
    expect((await get()).body.data.revision).toBe(2);
    expect(await AuditLog.countDocuments({ action: "attendance.settings.updated" })).toBe(2);
  });
  it("guards concurrent initialization with the unique branch index and a revision precondition", async () => {
    const responses = await Promise.all([put({ ...minimal, expectedRevision: 0 }), put({ ...minimal, expectedRevision: 0 })]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await BranchAttendanceSettings.countDocuments({ branchId })).toBe(1);
    expect(await AuditLog.countDocuments({ action: "attendance.settings.updated" })).toBe(1);
  });
  it("preserves both nonoverlapping concurrent legacy partial updates", async () => {
    await put(minimal);
    const responses = await Promise.all([put({ lateGraceMinutes: 23 }), put({ radiusMeters: 444 })]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect((await get()).body.data).toMatchObject({ lateGraceMinutes: 23, radiusMeters: 444, revision: 3 });
  });
  it("enforces authentication, permission, branch scope and active branch checks", async () => {
    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).put(url).send(minimal)).status).toBe(401);
    for (const role of ["admin", "customer"] as const) {
      const token = await identity(role);
      expect((await get(token)).status).toBe(403); expect((await put(minimal, token)).status).toBe(403);
    }
    const limited = await identity("employee", ["manage_attendance_settings"], [otherBranch]);
    expect((await get(limited)).status).toBe(403); expect((await put(minimal, limited)).status).toBe(403);
    expect((await put(minimal, limited, `/api/v1/admin/attendance/branches/${String(otherBranch)}/settings`)).status).toBe(200);
    await Branch.updateOne({ _id: branchId }, { $set: { isActive: false } });
    expect((await put(minimal)).status).toBe(404);
    expect(await BranchAttendanceSettings.countDocuments({ branchId })).toBe(0);
  });
  it("fails closed for invalid persisted geofences and validates merged persisted values", async () => {
    await put(minimal);
    await BranchAttendanceSettings.collection.updateOne({ branchId }, { $set: { requireLocation: true, radiusMeters: 0 } });
    expect((await put({ lateGraceMinutes: 20, expectedRevision: 1 })).status).toBe(400);
    expect((await get()).body.data.revision).toBe(1);
    const employeeUser = new Types.ObjectId();
    await StaffAccess.create({ userId: employeeUser, permissions: ["view_own_attendance"], allBranches: true, status: "active" });
    const employee = await Employee.create({ userId: employeeUser, employeeCode: "GEO", name: "Location Test", branchIds: [branchId], status: "active" });
    vi.spyOn(redisService, "acquireLock").mockResolvedValue("test-lock"); vi.spyOn(redisService, "releaseLock").mockResolvedValue(true);
    await expect(attendanceService.mutateOwn(String(employeeUser), "check-in", { branchId: String(branchId), deviceId: "test-device-000000", deviceSecret: "s".repeat(32) }, "test-key-00000000", { actorUserId: employeeUser })).rejects.toMatchObject({ code: "ATTENDANCE_LOCATION_UNCONFIGURED" });
    expect(await AttendanceRecord.countDocuments({ employeeId: employee._id })).toBe(0);
  });
  it("allows location-disabled self check-in/out without coordinates while retaining device and approval checks", async () => {
    await put({ ...minimal, requireAdminApproval: true });
    const employeeUser = new Types.ObjectId();
    const token = await identity("employee", ["view_own_attendance"], [branchId], employeeUser);
    const employee = await Employee.create({ userId: employeeUser, employeeCode: "NO-GEO", name: "No GPS Test", branchIds: [branchId], status: "active" });
    const secret = "s".repeat(32), deviceId = "test-device-0000000000000000000000";
    await AttendanceDevice.create({ employeeId: employee._id, deviceId, secretHash: createHash("sha256").update(secret).digest("hex"), label: "Test browser", status: "pending" });
    vi.spyOn(redisService, "acquireLock").mockResolvedValue("test-lock"); vi.spyOn(redisService, "releaseLock").mockResolvedValue(true);
    vi.spyOn(redisService, "get").mockResolvedValue(null);
    vi.spyOn(redisService, "incrementWithExpiry").mockResolvedValue({ count: 1, ttlSeconds: 60 });
    const body = { branchId: String(branchId), deviceId, deviceSecret: secret };
    const action = (mode: string, key: string) => request(app).post(`/api/v1/employees/me/attendance/${mode}`).auth(token, { type: "bearer" }).set("Idempotency-Key", key).send(body).then(typed);
    expect((await action("check-in", "pending-device-0000")).status).toBe(403);
    await AttendanceDevice.updateOne({ deviceId }, { $set: { status: "approved" } });
    const result = await action("check-in", "location-disabled-0000"); expect(result.status).toBe(201);
    expect(result.body.data).toMatchObject({ status: "OPEN", approvalStatus: "PENDING" });
    expect(result.body.data).not.toHaveProperty("checkInLocation");
    const checkout = await action("check-out", "location-disabled-out"); expect(checkout.status).toBe(200);
    expect(checkout.body.data).toMatchObject({ status: "COMPLETED", approvalStatus: "PENDING" });
    expect(checkout.body.data).not.toHaveProperty("checkOutLocation");
    expect(await AuditLog.countDocuments({ action: { $in: ["attendance.check_in", "attendance.check_out"] } })).toBe(2);
  });
  it("enforces location evidence when enabled and does not create records for missing or outside GPS", async () => {
    await put({ ...minimal, requireLocation: true, latitude: 7, longitude: 80 });
    const employeeUser = new Types.ObjectId();
    await identity("employee", ["view_own_attendance"], [branchId], employeeUser);
    const employee = await Employee.create({ userId: employeeUser, employeeCode: "GPS-ON", name: "GPS Required", branchIds: [branchId], status: "active" });
    const secret = "s".repeat(32), deviceId = "test-location-enabled-device-0000";
    await AttendanceDevice.create({ employeeId: employee._id, deviceId, secretHash: createHash("sha256").update(secret).digest("hex"), label: "GPS browser", status: "approved" });
    vi.spyOn(redisService, "acquireLock").mockResolvedValue("test-lock"); vi.spyOn(redisService, "releaseLock").mockResolvedValue(true);
    vi.spyOn(redisService, "get").mockResolvedValue(null);
    vi.spyOn(redisService, "incrementWithExpiry").mockResolvedValue({ count: 1, ttlSeconds: 60 });
    const body = { branchId: String(branchId), deviceId, deviceSecret: secret };
    const audit = { actorUserId: employeeUser };
    await expect(attendanceService.mutateOwn(String(employeeUser), "check-in", body, "gps-required-0000", audit)).rejects.toMatchObject({ code: "LOCATION_REQUIRED" });
    const location = { latitude: 8, longitude: 80, accuracy: 10, capturedAt: new Date().toISOString() };
    await expect(attendanceService.mutateOwn(String(employeeUser), "check-in", { ...body, location }, "gps-outside-0000", audit)).rejects.toMatchObject({ code: "OUTSIDE_GEOFENCE" });
    expect(await AttendanceRecord.countDocuments()).toBe(0);
    const result = await attendanceService.mutateOwn(String(employeeUser), "check-in", { ...body, location: { ...location, latitude: 7 } }, "gps-inside-0000", audit);
    expect(result.checkInLocation).toMatchObject({ latitude: 7, longitude: 80, verified: true, distanceMeters: 0 });
  });
  it("preserves administrator QR attendance without coordinates and logs both scans", async () => {
    await put({ ...minimal, requireAdminApproval: true });
    const employeeUser = new Types.ObjectId();
    await identity("employee", ["view_own_attendance"], [branchId], employeeUser);
    await Employee.create({ userId: employeeUser, employeeCode: "QR-ONLY", name: "QR Test", branchIds: [branchId], status: "active" });
    vi.spyOn(redisService, "acquireLock").mockResolvedValue("test-lock"); vi.spyOn(redisService, "releaseLock").mockResolvedValue(true);
    const audit = { actorUserId: adminId };
    const qr = await attendanceService.createQr(String(employeeUser), { mode: "check-in" });
    const record = await attendanceService.scanQr(String(adminId), qr.token, "Test scanner", audit);
    expect(record).toMatchObject({ source: "ADMIN_QR_SCAN", status: "OPEN", approvalStatus: "PENDING" });
    const out = await attendanceService.createQr(String(employeeUser), { mode: "check-out" });
    expect(await attendanceService.scanQr(String(adminId), out.token, "Test scanner", audit)).toMatchObject({ status: "COMPLETED" });
    expect(await AuditLog.countDocuments({ action: { $in: ["attendance.qr_check_in", "attendance.qr_check_out"] } })).toBe(2);
  });
  it("invalidates draft payroll in the same save while leaving finalized snapshots unchanged", async () => {
    const employeeId = new Types.ObjectId();
    await MonthlyPayrollSummary.create([
      { employeeId, month: "2026-10", status: "draft", revision: 4, sourceFingerprint: "draft-source" },
      { employeeId, month: "2026-09", status: "finalized", revision: 8, sourceFingerprint: "final-source", totals: { adjustedSalaryMinor: 123456 } },
    ]);
    const finalized = await MonthlyPayrollSummary.findOne({ employeeId, month: "2026-09" }).lean();
    expect((await put(minimal)).status).toBe(200);
    const draft = await MonthlyPayrollSummary.findOne({ employeeId, month: "2026-10" }).lean();
    expect(draft?.revision).toBe(5); expect(draft?.sourceFingerprint).toBeUndefined();
    expect(await MonthlyPayrollSummary.findOne({ employeeId, month: "2026-09" }).lean()).toEqual(finalized);
  });
});
