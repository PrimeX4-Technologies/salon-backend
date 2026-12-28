import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import mongoose, { Types, type ClientSession } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../config/env.js";
import User, { type UserRole } from "../../models/auth/User.js";
import StaffAccess, { type StaffPermission } from "../../models/access/StaffAccess.js";
import BusinessProfile from "../../models/business/BusinessProfile.js";
import BusinessSettings from "../../models/business/BusinessSettings.js";
import Branch from "../../models/business/Branch.js";
import BranchHours from "../../models/scheduling/BranchHours.js";
import BranchAttendanceSettings from "../../models/attendance/BranchAttendanceSettings.js";
import AuditLog from "../../models/audit/AuditLog.js";
import { tokenService, type AuthSession } from "../../services/token.service.js";
import { bootstrapBusiness } from "../../services/business.service.js";
import { errorHandler } from "../middlewares/error.middleware.js";
import { adminBusinessRouter } from "./business.routes.js";

const uri = process.env.PAYROLL_TEST_MONGO_URI;
const input = { profile: { name: "Bootstrap Test", slug: "bootstrap-test" }, primaryBranch: { name: "Test Branch", code: "TEST" } };
// Only opt-in disposable infrastructure; never connect using application MONGO_URI.
describe.skipIf(!uri)("business bootstrap replica-set regression", () => {
  const database = `business_bootstrap_test_${process.pid}`;
  const app = express(); app.use(express.json()); app.use("/api/v1/admin", adminBusinessRouter); app.use(errorHandler);
  const models = [User, StaffAccess, BusinessProfile, BusinessSettings, Branch, BranchHours, BranchAttendanceSettings, AuditLog];
  const sessions = new Map<string, AuthSession>();
  const transactionSessions: ClientSession[] = [];
  const activeCommands = new Map<number, string>();
  const inFlight = new Map<string, number>();
  let maximumOverlap = 0;
  let admin: string;
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: database, monitorCommands: true });
    const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
    expect(hello.setName).toBeTruthy();
    for (const model of models) await model.createIndexes();
    const client = mongoose.connection.getClient();
    client.on("commandStarted", (event) => {
      if (event.command.autocommit !== false) return;
      const id = JSON.stringify(event.command.lsid);
      activeCommands.set(event.requestId, id);
      const count = (inFlight.get(id) ?? 0) + 1;
      inFlight.set(id, count); maximumOverlap = Math.max(maximumOverlap, count);
    });
    const completed = (event: { requestId: number }) => {
      const id = activeCommands.get(event.requestId); if (!id) return;
      activeCommands.delete(event.requestId); inFlight.set(id, (inFlight.get(id) ?? 1) - 1);
    };
    client.on("commandSucceeded", completed); client.on("commandFailed", completed);
  });
  afterAll(async () => {
    if (mongoose.connection.name !== database || !/^business_bootstrap_test_\d+$/.test(database)) throw new Error("Unsafe test database cleanup");
    await mongoose.connection.dropDatabase(); await mongoose.disconnect();
  });
  async function identity(role: UserRole, permissions: StaffPermission[], allBranches = true) {
    const user = await User.create({ name: "Test Admin", email: `${String(new Types.ObjectId())}@example.test`, role, authMethods: ["local"], passwordChangedAt: new Date() });
    await StaffAccess.create({ userId: user._id, status: "active", permissions, allBranches, branchIds: allBranches ? [] : [new Types.ObjectId()] });
    const id = String(new Types.ObjectId());
    sessions.set(id, { userId: String(user._id), role, tokenVersion: user.tokenVersion, familyId: id, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() });
    return jwt.sign({ type: "access", role, tokenVersion: user.tokenVersion }, config.JWT_ACCESS_SECRET, { algorithm: "HS256", subject: String(user._id), jwtid: id, issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, expiresIn: 60 });
  }
  beforeEach(async () => {
    for (const model of models) await model.collection.deleteMany({});
    sessions.clear(); transactionSessions.length = 0; maximumOverlap = 0;
    vi.spyOn(tokenService, "getActiveSession").mockImplementation((id) => Promise.resolve(sessions.get(id) ?? null));
    const start = mongoose.connection.startSession.bind(mongoose.connection);
    vi.spyOn(mongoose.connection, "startSession").mockImplementation(async (options) => {
      const session = await start(options); transactionSessions.push(session); return session;
    });
    admin = await identity("admin", ["manage_business"]);
  });
  const post = (body: object = input, token = admin) => request(app).post("/api/v1/admin/business/bootstrap").auth(token, { type: "bearer" }).send(body);
  const counts = async () => [await BusinessProfile.countDocuments(), await Branch.countDocuments(), await BusinessSettings.countDocuments(), await AuditLog.countDocuments({ action: "business.bootstrapped" })];
  it("commits HTTP bootstrap with serialized session commands and ends its session", async () => {
    const response = await post(); expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(await counts()).toEqual([1, 1, 1, 1]);
    const settings = await BusinessSettings.findOne().lean(), branch = await Branch.findOne().lean();
    expect(String(settings?.primaryBranchId)).toBe(String(branch?._id));
    expect(maximumOverlap).toBe(1);
    expect(transactionSessions).toHaveLength(1);
    expect(transactionSessions.every((session) => session.hasEnded && !session.inTransaction())).toBe(true);
  });
  it("rolls back profile, branch, settings and audit if the final audit insert fails", async () => {
    const error = new Error("Injected audit failure");
    vi.spyOn(AuditLog.collection, "insertOne").mockRejectedValueOnce(error);
    await expect(bootstrapBusiness(input, {})).rejects.toThrow(error);
    expect(await counts()).toEqual([0, 0, 0, 0]);
    expect(transactionSessions.every((session) => session.hasEnded)).toBe(true);
    expect((await post()).status).toBe(201);
    expect(await counts()).toEqual([1, 1, 1, 1]);
  });
  it("does not rerun code 20 errors outside a transaction or poison the next session", async () => {
    const error = Object.assign(new Error("Only servers in a sharded cluster can start a new transaction at the active transaction number"), { code: 20, codeName: "IllegalOperation" });
    const insert = vi.spyOn(AuditLog.collection, "insertOne").mockRejectedValueOnce(error);
    await expect(bootstrapBusiness(input, {})).rejects.toThrow(error);
    expect(insert).toHaveBeenCalledTimes(1); expect(await counts()).toEqual([0, 0, 0, 0]);
    expect((await post()).status).toBe(201);
    expect(await counts()).toEqual([1, 1, 1, 1]);
    expect(transactionSessions).toHaveLength(2);
    expect(transactionSessions.every((session) => session.hasEnded)).toBe(true);
  });
  it("rejects repeated and concurrent bootstrap without duplicate records", async () => {
    const responses = await Promise.all([post(), post()]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect((await post()).status).toBe(409); expect(await counts()).toEqual([1, 1, 1, 1]);
    expect(maximumOverlap).toBe(1);
    expect(transactionSessions.every((session) => session.hasEnded)).toBe(true);
  });
  it("retries a transient transaction failure atomically without duplicate audits", async () => {
    const error = new mongoose.mongo.MongoServerError({ message: "Injected write conflict", code: 112, errorLabels: ["TransientTransactionError"] });
    vi.spyOn(AuditLog.collection, "insertOne").mockRejectedValueOnce(error);
    expect((await post()).status).toBe(201);
    expect(await counts()).toEqual([1, 1, 1, 1]);
    expect(maximumOverlap).toBe(1);
    expect(transactionSessions).toHaveLength(1);
    expect(transactionSessions[0]?.hasEnded).toBe(true);
  });
  it("completes a branch-only bootstrap without changing or duplicating its primary branch", async () => {
    const branch = await Branch.create({ name: "Existing Branch", code: "EXISTING", isPrimary: true, phone: "+94771234567" });
    const original = branch.toObject();
    const response = await post();
    expect(response.status).toBe(201); expect(await counts()).toEqual([1, 1, 1, 1]);
    expect((await Branch.findById(branch._id))?.toObject()).toEqual(original);
    expect(String((await BusinessSettings.findOne())?.primaryBranchId)).toBe(String(branch._id));
  });
  it("rejects ambiguous non-primary branches and orphan settings with 422, without changing them", async () => {
    const branch = await Branch.create({ name: "Existing Branch", code: "EXISTING", isPrimary: false });
    expect((await post()).status).toBe(422); expect(await counts()).toEqual([0, 1, 0, 0]);
    await BusinessSettings.create({ primaryBranchId: branch._id }); await Branch.deleteMany({});
    expect((await post()).status).toBe(422); expect(await counts()).toEqual([0, 0, 1, 0]);
  });
  async function seedPartial() {
    const branch = await Branch.create({ name: "Existing Salon", code: "EXISTING", isPrimary: true, phone: "+94771234567" });
    await BusinessSettings.create({ primaryBranchId: branch._id, currency: "USD", locale: "en-US", booking: { minimumNoticeMinutes: 177, requireCustomerPhone: false }, reminders: { enabled: false, leadMinutes: [90], channels: ["sms"] } });
    await BranchHours.create({ branchId: branch._id, name: "Saved Hours", effectiveFrom: "2026-01-01", status: "active", days: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isClosed: true, intervals: [] })) });
    return branch;
  }
  async function existingSnapshots() {
    return { branches: await Branch.collection.find({}).toArray(), settings: await BusinessSettings.collection.find({}).toArray(), hours: await BranchHours.collection.find({}).toArray() };
  }
  it("completes the confirmed missing-profile state and preserves settings, hours, IDs and references exactly", async () => {
    const branch = await seedPartial(), before = await existingSnapshots();
    const missing = await request(app).get("/api/v1/admin/business/profile").auth(admin, { type: "bearer" });
    expect(missing.status).toBe(404); expect(missing.body).toMatchObject({ error: { code: "PROFILE_NOT_CONFIGURED" } });
    const response = await post({ ...input, settings: { currency: "LKR", booking: { minimumNoticeMinutes: 1 } } });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body).toMatchObject({ success: true, data: { branch: { _id: String(branch._id), name: branch.name }, settings: { primaryBranchId: String(branch._id), currency: "USD", booking: { minimumNoticeMinutes: 177, requireCustomerPhone: false } } } });
    expect(await existingSnapshots()).toEqual(before); expect(await counts()).toEqual([1, 1, 1, 1]);
    expect(await BranchAttendanceSettings.countDocuments()).toBe(0);
    expect((await request(app).get("/api/v1/admin/business/profile").auth(admin, { type: "bearer" })).status).toBe(200);
    const audit = await AuditLog.findOne({ action: "business.bootstrapped" }).select("+changes").lean();
    expect(audit?.changes).toMatchObject({ createdRecords: ["profile"], reusedRecords: ["branch", "settings"] });
    expect(maximumOverlap).toBe(1);
  });
  it("preserves an existing profile while creating its missing branch and settings", async () => {
    await BusinessProfile.create({ name: "Saved Profile", slug: "saved-profile", status: "inactive", email: "saved@example.test" });
    const before = await BusinessProfile.collection.find({}).toArray();
    expect((await post({ ...input, settings: { currency: "USD" } })).status).toBe(201);
    expect(await BusinessProfile.collection.find({}).toArray()).toEqual(before);
    expect(await counts()).toEqual([1, 1, 1, 1]); expect((await BusinessSettings.findOne())?.currency).toBe("USD");
  });
  it("preserves an existing profile and primary branch while initializing only settings", async () => {
    await BusinessProfile.create(input.profile);
    await Branch.create({ name: "Saved Primary", code: "SAVED", isPrimary: true });
    const profile = await BusinessProfile.collection.find({}).toArray(), branches = await Branch.collection.find({}).toArray();
    expect((await post({ ...input, settings: { booking: { minimumNoticeMinutes: 45 } } })).status).toBe(201);
    expect(await BusinessProfile.collection.find({}).toArray()).toEqual(profile);
    expect(await Branch.collection.find({}).toArray()).toEqual(branches);
    expect((await BusinessSettings.findOne())?.booking.minimumNoticeMinutes).toBe(45);
    expect(await counts()).toEqual([1, 1, 1, 1]);
  });
  it("returns 409 only after all records exist and their primary reference agrees", async () => {
    await seedPartial(); await BusinessProfile.create(input.profile);
    const before = await existingSnapshots(), profiles = await BusinessProfile.collection.find({}).toArray();
    const response = await post(); expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: "BUSINESS_ALREADY_BOOTSTRAPPED" } });
    expect(await existingSnapshots()).toEqual(before); expect(await BusinessProfile.collection.find({}).toArray()).toEqual(profiles);
    expect(await counts()).toEqual([1, 1, 1, 0]);
  });
  it("serializes concurrent partial completion and retains exactly one profile and audit", async () => {
    await seedPartial(); const before = await existingSnapshots();
    const responses = await Promise.all([post(), post(), post()]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409, 409]);
    for (const response of responses.filter((response) => response.status === 409)) expect(response.body).toMatchObject({ error: { code: "BUSINESS_ALREADY_BOOTSTRAPPED" } });
    expect(await existingSnapshots()).toEqual(before); expect(await counts()).toEqual([1, 1, 1, 1]);
    expect(maximumOverlap).toBe(1); expect(transactionSessions.every((session) => session.hasEnded)).toBe(true);
  });
  it("rolls back partial completion when audit fails, preserving all earlier records", async () => {
    await seedPartial(); const before = await existingSnapshots();
    const error = new Error("Injected partial completion failure");
    vi.spyOn(AuditLog.collection, "insertOne").mockRejectedValueOnce(error);
    await expect(bootstrapBusiness(input, {})).rejects.toThrow(error);
    expect(await existingSnapshots()).toEqual(before); expect(await counts()).toEqual([0, 1, 1, 0]);
    expect((await post()).status).toBe(201); expect(await counts()).toEqual([1, 1, 1, 1]);
  });
  it("rejects mismatched and dangling primary references without creating records", async () => {
    await seedPartial();
    await BusinessSettings.collection.updateOne({}, { $set: { primaryBranchId: new Types.ObjectId() } });
    const before = await existingSnapshots();
    const response = await post(); expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ error: { code: "BUSINESS_BOOTSTRAP_INCONSISTENT", details: { reason: "PRIMARY_BRANCH_REFERENCE_CONFLICT" } } });
    expect(await existingSnapshots()).toEqual(before); expect(await counts()).toEqual([0, 1, 1, 0]);
  });
  it("rejects inactive primary branches without enabling them or creating replacements", async () => {
    const branch = await seedPartial();
    await Branch.collection.updateOne({ _id: branch._id }, { $set: { isActive: false, bookingsEnabled: false } });
    const before = await existingSnapshots();
    expect((await post()).status).toBe(422); expect(await existingSnapshots()).toEqual(before);
    expect(await counts()).toEqual([0, 1, 1, 0]);
  });
  it("does not hide legacy singleton keys with hydration defaults or insert duplicate singletons", async () => {
    await seedPartial();
    await BusinessSettings.collection.updateOne({}, { $unset: { singletonKey: "" } });
    const before = await existingSnapshots();
    const response = await post(); expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ error: { details: { reason: "SETTINGS_SINGLETON_CONFLICT" } } });
    expect(await existingSnapshots()).toEqual(before); expect(await counts()).toEqual([0, 1, 1, 0]);
  });
  it("rejects extra legacy singleton records without selecting one arbitrarily", async () => {
    await seedPartial(); await BusinessProfile.create(input.profile);
    await mongoose.connection.db!.collection("businessprofiles").insertOne({ singletonKey: "legacy", name: "Legacy", slug: "legacy" });
    const before = await BusinessProfile.collection.find({}).toArray();
    expect((await post()).status).toBe(422); expect(await BusinessProfile.collection.find({}).toArray()).toEqual(before);
    expect(await counts()).toEqual([2, 1, 1, 0]);
  });
  it("preserves multiple-branch settings and reuses the named primary rather than another branch", async () => {
    const primary = await seedPartial();
    await BusinessSettings.collection.updateOne({}, { $set: { branchMode: "multiple" } });
    await Branch.create({ name: "Other", code: "OTHER" }); const before = await existingSnapshots();
    const response = await post(); expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ data: { branch: { _id: String(primary._id) } } });
    expect(await existingSnapshots()).toEqual(before); expect(await counts()).toEqual([1, 2, 1, 1]);
  });
  it("requires a compatible branch mode when initializing missing settings for multiple active branches", async () => {
    await Branch.create({ name: "Saved Primary", code: "SAVED", isPrimary: true }); await Branch.create({ name: "Other", code: "OTHER" });
    expect((await post()).status).toBe(422); expect(await counts()).toEqual([0, 2, 0, 0]);
    expect((await post({ ...input, settings: { branchMode: "multiple" } })).status).toBe(201);
    expect(await counts()).toEqual([1, 2, 1, 1]);
  });
  it("preserves authorization and validation before starting a transaction", async () => {
    expect((await request(app).post("/api/v1/admin/business/bootstrap").send(input)).status).toBe(401);
    for (const token of [await identity("admin", []), await identity("admin", ["manage_business"], false), await identity("employee", ["manage_business"])]) expect((await post(input, token)).status).toBe(403);
    expect((await post({ profile: input.profile })).status).toBe(400);
    expect(await counts()).toEqual([0, 0, 0, 0]); expect(transactionSessions).toHaveLength(0);
  });
});
