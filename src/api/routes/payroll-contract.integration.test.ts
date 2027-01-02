import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import mongoose, { Types } from "mongoose";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../config/env.js";
import { openApiDocument } from "../../docs/openapi.js";
import User, { type UserRole } from "../../models/auth/User.js";
import StaffAccess, { type StaffPermission, type IStaffAccess } from "../../models/access/StaffAccess.js";
import Employee from "../../models/staff/Employee.js";
import AttendanceRecord from "../../models/attendance/AttendanceRecord.js";
import BranchAttendanceSettings from "../../models/attendance/BranchAttendanceSettings.js";
import { AttendanceDeductionPolicy, EmployeeCompensation, EmployeeDeduction, MonthlyPayrollSummary } from "../../models/payroll/index.js";
import type { SummaryRecord, PayrollTotals } from "../../models/payroll/MonthlyPayrollSummary.js";
import type { DeductionRecord } from "../../models/payroll/EmployeeDeduction.js";
import { appendCompensation, recalculatePayroll, savePolicy } from "../../services/payroll.service.js";
import { tokenService, type AuthSession } from "../../services/token.service.js";
import { INITIAL_POLICY } from "../../validation/payroll.schemas.js";
import { errorHandler } from "../middlewares/error.middleware.js";
import authRouter from "./auth.routes.js";
import { adminPayrollRouter, employeePayrollRouter } from "./payroll.routes.js";

type JsonValue<T> = T extends Date | Types.ObjectId ? string : T extends (infer U)[] ? JsonValue<U>[] : T extends object ? { [K in keyof T]: JsonValue<T[K]> } : T;
type SummaryJson = JsonValue<SummaryRecord> & { _id: string; totals: PayrollTotals };
type LedgerJson = JsonValue<DeductionRecord> & { _id: string };
type SelfAccessJson = { access: JsonValue<IStaffAccess> | null };
type HttpResponse<T> = Omit<request.Response, "body"> & { body: { data: T; meta: { pagination: { page: number; limit: number; total: number; totalPages: number; hasNextPage: boolean; hasPreviousPage: boolean } }; error: { code: string } } };
// The OpenAPI validator checks the actual unmodified HTTP body; this assertion
// supplies TypeScript types for assertions on Supertest's otherwise untyped body.
const typedResponse = <T>(response: request.Response) => response as HttpResponse<T>;

// Resolve the generated OpenAPI response itself; no parallel handwritten response contract.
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
function validator(path: string, method = "get", status = 200) {
  const operation = openApiDocument.paths[path][method] as { responses: Record<string, { content: Record<string, { schema: unknown }> }> };
  const schema = dereference(operation.responses[String(status)].content["application/json"].schema);
  return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
}
function contract(path: string, body: unknown, method = "get", status = 200) {
  const result = validator(path, method, status).safeParse(body);
  expect(result.success, JSON.stringify(result.error?.issues)).toBe(true);
}
describe("payroll generated contract metadata", () => {
  const root = "/api/v1/admin/payroll", own = "/api/v1/employees/me/payroll";
  it("attaches every accepted GET query and declares list pagination and CSV media type", () => {
    for (const path of [`${root}/monthly`, `${root}/monthly/{employeeId}`, `${root}/deductions`, `${root}/export`, `${own}/summary`, `${own}/deductions`, `${own}/history`]) {
      const operation = openApiDocument.paths[path].get as { parameters: { name?: string; in?: string }[]; responses: Record<string, { content: Record<string, unknown> }> };
      expect(operation.parameters.filter((p) => p.in === "query").map((p) => p.name)).toEqual(["month", "employeeId", "page", "limit"]);
      if (path.endsWith("/export")) expect(Object.keys(operation.responses["200"].content)).toEqual(["text/csv"]);
      else if (path.endsWith("/monthly") || path.endsWith("/deductions") || path.endsWith("/history")) {
        const schema = dereference(operation.responses["200"].content["application/json"]) as { schema: { required: string[]; properties: { data: { type: string } } } };
        expect(schema.schema.properties.data.type).toBe("array"); expect(schema.schema.required).toContain("meta");
      }
    }
  });
});

const uri = process.env.PAYROLL_TEST_MONGO_URI;
// Only the explicitly supplied disposable replica set is used, never application MONGO_URI.
describe.skipIf(!uri)("payroll HTTP/OpenAPI contracts on MongoDB", () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/auth", authRouter);
  app.use("/api/v1/admin/payroll", adminPayrollRouter);
  app.use("/api/v1/employees/me/payroll", employeePayrollRouter);
  app.use(errorHandler);
  const root = "/api/v1/admin/payroll", own = "/api/v1/employees/me/payroll";
  const branchA = new Types.ObjectId(), branchB = new Types.ObjectId();
  const employeeId = new Types.ObjectId(), otherId = new Types.ObjectId(), sharedId = new Types.ObjectId();
  const sessions = new Map<string, AuthSession>();
  let admin: string, limited: string, employee: string, unprivileged: string, customer: string;
  let employeeUserId: string;
  const audit = { actorUserId: new Types.ObjectId() };
  const models = [AttendanceDeductionPolicy, EmployeeCompensation, EmployeeDeduction, MonthlyPayrollSummary,
    Employee, StaffAccess, User, AttendanceRecord, BranchAttendanceSettings];
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `payroll_http_test_${process.pid}` });
    for (const model of models) await model.createIndexes();
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  async function identity(role: UserRole, permissions?: StaffPermission[], branches?: Types.ObjectId[]) {
    const user = await User.create({ name: "Contract User", email: `${String(new Types.ObjectId())}@example.test`, role,
      authMethods: ["local"], passwordChangedAt: new Date() });
    const sessionId = String(new Types.ObjectId());
    sessions.set(sessionId, { userId: String(user._id), role, tokenVersion: user.tokenVersion, familyId: sessionId,
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() });
    if (permissions) await StaffAccess.create({ userId: user._id, permissions, status: "active",
      allBranches: !branches, branchIds: branches ?? [] });
    return { userId: String(user._id), token: jwt.sign({ type: "access", role, tokenVersion: user.tokenVersion }, config.JWT_ACCESS_SECRET,
      { algorithm: "HS256", subject: String(user._id), jwtid: sessionId, issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE, expiresIn: 60 }) };
  }
  beforeEach(async () => {
    for (const model of models) await model.collection.deleteMany({});
    sessions.clear();
    // Isolate only the Redis session store. JWT verification, persisted users, roles,
    // granular permissions, branch checks, routes, controllers and payroll services are real.
    vi.spyOn(tokenService, "getActiveSession").mockImplementation((id) => Promise.resolve(sessions.get(id) ?? null));
    admin = (await identity("admin", ["view_payroll", "manage_payroll", "finalize_payroll", "adjust_payroll", "export_payroll", "manage_payroll_policy", "manage_compensation"])).token;
    limited = (await identity("admin", ["view_payroll", "export_payroll"], [branchA])).token;
    const me = await identity("employee", ["view_own_payroll"], [branchA]); employee = me.token; employeeUserId = me.userId;
    unprivileged = (await identity("admin")).token;
    customer = (await identity("customer")).token;
    await Employee.create([
      { _id: employeeId, userId: employeeUserId, employeeCode: "HTTP-OWN", name: "Own Employee", branchIds: [branchA] },
      { _id: otherId, employeeCode: "HTTP-OTHER", name: "Other Employee", branchIds: [branchB] },
      { _id: sharedId, employeeCode: "HTTP-SHARED", name: "Shared Employee", branchIds: [branchA, branchB] },
    ]);
    await savePolicy({ ...INITIAL_POLICY, enabled: true }, audit);
    for (const id of [employeeId, otherId, sharedId]) {
      await mongoose.connection.transaction((session) => appendCompensation(id,
        { effectiveFrom: "2025-01-01", basicMonthlyMinor: 4000000, deductionEligible: true }, audit, session));
      await recalculatePayroll(String(id), "2026-01");
    }
    await recalculatePayroll(String(employeeId), "2026-02");
  }, 30000);
  const get = <T = SummaryJson[]>(path: string, token = admin) => request(app).get(path).auth(token, { type: "bearer" }).then(typedResponse<T>);
  const post = <T = SummaryJson>(path: string, body: object) => request(app).post(path).auth(admin, { type: "bearer" }).send(body).then(typedResponse<T>);

  it("validates monthly list and single summaries, filtering and pagination against OpenAPI", async () => {
    const response = await get(`${root}/monthly?month=2026-01&page=2&limit=1`);
    expect(response.status).toBe(200); contract(`${root}/monthly`, response.body);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.meta.pagination).toMatchObject({ page: 2, limit: 1, total: 3, totalPages: 3, hasNextPage: true, hasPreviousPage: true });
    const filtered = await get(`${root}/monthly?month=2026-02&employeeId=${String(employeeId)}`);
    contract(`${root}/monthly`, filtered.body); expect(filtered.body.data.map((x: { month: string }) => x.month)).toEqual(["2026-02"]);
    expect((await get(`${root}/monthly?month=2026-03`)).body.data).toEqual([]);
    for (const [path, url, token] of [[`${root}/monthly/{employeeId}`, `${root}/monthly/${String(employeeId)}?month=2026-01`, admin],
      [`${own}/summary`, `${own}/summary?month=2026-02`, employee]]) {
      const result = await get<SummaryJson>(url, token); expect(result.status).toBe(200); contract(path, result.body);
      expect(result.body.data.totals.review).toEqual([]);
      const missing = structuredClone(result.body); Reflect.deleteProperty(missing.data, "revision");
      expect(validator(path).safeParse(missing).success).toBe(false);
      missing.data.revision = result.body.data.revision;
      Reflect.deleteProperty(missing.data.totals, "fineMinor");
      expect(validator(path).safeParse(missing).success).toBe(false);
    }
  });

  it("retrieves the complete chronological ledger across pages and selects months", async () => {
    const rows: { _id: string; date: string; employeeId: string }[] = [];
    for (let page = 1; ; page++) {
      const response = await get<LedgerJson[]>(`${own}/deductions?month=2026-01&page=${page}&limit=7`, employee);
      expect(response.status).toBe(200); contract(`${own}/deductions`, response.body);
      rows.push(...response.body.data);
      if (!response.body.meta.pagination.hasNextPage) break;
    }
    expect(rows).toHaveLength(31); expect(new Set(rows.map((x) => x._id)).size).toBe(31);
    expect(rows.map((x) => x.date)).toEqual([...rows.map((x) => x.date)].sort());
    expect(rows.every((x) => x.employeeId === String(employeeId))).toBe(true);
    const adminRows = await get<LedgerJson[]>(`${root}/deductions?month=2026-02&employeeId=${String(employeeId)}&limit=100`);
    contract(`${root}/deductions`, adminRows.body); expect(adminRows.body.data).toHaveLength(28);
    expect(adminRows.body.data.every((x: { date: string }) => x.date.startsWith("2026-02"))).toBe(true);
    const broken = structuredClone(adminRows.body); Reflect.deleteProperty(broken.data[0], "_id");
    expect(validator(`${root}/deductions`).safeParse(broken).success).toBe(false);
  });

  it("returns historical finalized records unchanged after policy updates and rejects edits", async () => {
    const draft = await get<SummaryJson>(`${own}/summary?month=2026-01`, employee);
    const body = { employeeId: String(employeeId), month: "2026-01", expectedRevision: draft.body.data.revision };
    const stale = await post(`${root}/monthly/finalize`, { ...body, expectedRevision: body.expectedRevision + 1 });
    expect(stale.status).toBe(409); contract(`${root}/monthly/finalize`, stale.body, "post", 409);
    const finalized = await post(`${root}/monthly/finalize`, body);
    expect(finalized.status).toBe(200); contract(`${root}/monthly/finalize`, finalized.body, "post");
    await savePolicy({ ...INITIAL_POLICY, enabled: true, fullDayBasicBps: 9000 }, audit);
    await mongoose.connection.transaction((session) => appendCompensation(employeeId,
      { effectiveFrom: "2025-12-01", basicMonthlyMinor: 8000000, deductionEligible: true }, audit, session));
    const historical = await get<SummaryJson>(`${own}/summary?month=2026-01`, employee);
    expect(historical.body.data).toEqual(finalized.body.data); contract(`${own}/summary`, historical.body);
    const history = await get(`${own}/history?limit=1`, employee);
    contract(`${own}/history`, history.body); expect(history.body.data[0].month).toBe("2026-02"); expect(history.body.meta.pagination.total).toBe(2);
    const selected = await get(`${own}/history?month=2026-01`, employee);
    contract(`${own}/history`, selected.body); expect(selected.body.data).toEqual([finalized.body.data]);
    const recalc = await post(`${root}/recalculate`, { employeeId: body.employeeId, month: body.month });
    expect(recalc.status).toBe(409); expect(recalc.body.error.code).toBe("PAYROLL_FINALIZED");
    const line = await EmployeeDeduction.findOne({ employeeId, month: "2026-01" });
    const adjusted = await post<LedgerJson>(`${root}/deductions/${String(line!._id)}/adjust`, { expectedRevision: finalized.body.data.revision, basicMinor: 0, allowanceMinor: 0, fineMinor: 0, reason: "Finalized immutable" });
    expect(adjusted.status).toBe(409); expect(adjusted.body.error.code).toBe("PAYROLL_REVISION_CONFLICT");
  });

  it("filters CSV by month, employee and branch without truncating for pagination", async () => {
    const csv = await get(`${root}/export?month=2026-01&limit=1`);
    expect(csv.status).toBe(200); expect(csv.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(csv.headers["content-disposition"]).toBe('attachment; filename="payroll-2026-01.csv"');
    expect(csv.text.trim().split("\r\n")).toHaveLength(4);
    const selected = await get(`${root}/export?month=2026-02&employeeId=${String(employeeId)}`);
    expect(selected.text.trim().split("\r\n")).toHaveLength(2); expect(selected.text).toContain(`${String(employeeId)},2026-02,draft`);
    const scoped = await get(`${root}/export?month=2026-01`, limited);
    expect(scoped.text).toContain(String(employeeId)); expect(scoped.text).not.toContain(String(otherId)); expect(scoped.text).not.toContain(String(sharedId));
    expect((await get(`${root}/export?month=2026-01&employeeId=${String(otherId)}`, limited)).status).toBe(403);
    await MonthlyPayrollSummary.create({ employeeId, month: "2026-03" });
    const missing = await get(`${root}/export?month=2026-03`);
    expect(missing.text).toContain(`${String(employeeId)},2026-03,draft,,,,,,,`);
    const uncalculated = await get(`${root}/monthly?month=2026-03`);
    contract(`${root}/monthly`, uncalculated.body); expect(uncalculated.body.data[0]).not.toHaveProperty("totals");
  });

  it("exposes only own active staff access without staff-management permission", async () => {
    const path = "/api/v1/auth/me/staff-access";
    const response = await get<SelfAccessJson>(path, employee); expect(response.status).toBe(200); contract(path, response.body);
    expect(response.body.data.access).toMatchObject({ userId: employeeUserId, permissions: ["view_own_payroll"], allBranches: false, branchIds: [String(branchA)], status: "active" });
    expect(response.body.data.access).not.toHaveProperty("__v");
    const noGrant = await get<SelfAccessJson>(path, unprivileged); contract(path, noGrant.body); expect(noGrant.body.data.access).toBeNull();
    await StaffAccess.updateOne({ userId: employeeUserId }, { $set: { status: "revoked" } });
    expect((await get<SelfAccessJson>(path, employee)).body.data.access).toBeNull();
    expect((await get(`${own}/history`, employee)).status).toBe(403);
    expect((await get<SelfAccessJson>(path, customer)).status).toBe(403);
    expect((await request(app).get(path)).status).toBe(401);
    sessions.clear(); expect((await get<SelfAccessJson>(path, admin)).status).toBe(401);
  });

  it("enforces identity, full employee branch scope and granular permissions", async () => {
    expect((await get(`${root}/monthly`, employee)).status).toBe(403);
    expect((await get(`${root}/monthly`, unprivileged)).status).toBe(403);
    for (const endpoint of ["summary", "deductions", "history"]) expect((await get(`${own}/${endpoint}?employeeId=${String(otherId)}`, employee)).status).toBe(403);
    const scoped = await get(`${root}/monthly?month=2026-01`, limited);
    expect(scoped.body.data.map((x: { employeeId: string }) => x.employeeId)).toEqual([String(employeeId)]);
    for (const id of [otherId, sharedId]) expect((await get(`${root}/monthly/${String(id)}?month=2026-01`, limited)).status).toBe(403);
  });

  it("validates adjustment and version-list responses and rejects stale revisions", async () => {
    const policies = await get(`${root}/policy`); expect(policies.status).toBe(200); contract(`${root}/policy`, policies.body);
    const salaries = await get(`${root}/employees/${String(employeeId)}/compensation`);
    contract(`${root}/employees/{employeeId}/compensation`, salaries.body);
    const draft = await get<SummaryJson>(`${own}/summary?month=2026-01`, employee);
    const line = await EmployeeDeduction.findOne({ employeeId, date: "2026-01-02" });
    const body = { expectedRevision: draft.body.data.revision, basicMinor: 100, allowanceMinor: 100, fineMinor: 0, reason: "Reviewed ledger exception" };
    const adjusted = await post<LedgerJson>(`${root}/deductions/${String(line!._id)}/adjust`, body);
    expect(adjusted.status).toBe(200); contract(`${root}/deductions/{id}/adjust`, adjusted.body, "post");
    expect(adjusted.body.data.revision).toBe(body.expectedRevision + 1);
    expect(adjusted.body.data.adjustment!.reason).toBe(body.reason);
    const stale = await post<LedgerJson>(`${root}/deductions/${String(line!._id)}/adjust`, body);
    expect(stale.status).toBe(409); expect(stale.body.error.code).toBe("PAYROLL_REVISION_CONFLICT");
  });

  it("represents missing compensation through reviews and empty stored snapshots", async () => {
    await EmployeeCompensation.deleteMany({ employeeId: otherId });
    const response = await get<SummaryJson>(`${root}/monthly/${String(otherId)}?month=2026-01`);
    expect(response.status).toBe(200); contract(`${root}/monthly/{employeeId}`, response.body);
    expect(response.body.data.salarySnapshots).toEqual([]);
    expect(response.body.data.totals.review).toContain("2026-01-01:MISSING_COMPENSATION");
    const ledger = await get<LedgerJson[]>(`${root}/deductions?month=2026-01&employeeId=${String(otherId)}`);
    contract(`${root}/deductions`, ledger.body);
    expect(ledger.body.data[0].review).toContain("MISSING_COMPENSATION");
    expect(ledger.body.data[0].salarySnapshot).toMatchObject({ deductionEligible: false, basicMonthlyMinor: 0 });
  });

  it("enforces documented query, policy and review requirements over HTTP", async () => {
    for (const query of ["month=2026-13", "page=0", "limit=101", "employeeId=invalid", "status=finalized"]) {
      const invalid = await get(`${root}/monthly?${query}`); expect(invalid.status).toBe(400); contract(`${root}/monthly`, invalid.body, "get", 400);
    }
    const invalidPolicy = await request(app).put(`${root}/policy`).auth(admin, { type: "bearer" }).send({ ...INITIAL_POLICY, lateTiers: [{ overMinutes: 30, throughMinutes: 20, fineMinor: 0 }] });
    expect(invalidPolicy.status).toBe(400);
    await AttendanceRecord.create({ employeeId, branchId: branchA, attendanceDate: "2026-01-02", status: "MISSED", approvalStatus: "PENDING", source: "SYSTEM",
      shift: { startAt: new Date("2026-01-02T03:30:00Z"), endAt: new Date("2026-01-02T12:30:00Z"), breakMinutes: 0, breaks: [] } });
    const draft = await post(`${root}/recalculate`, { employeeId: String(employeeId), month: "2026-01" });
    expect(draft.status).toBe(200); contract(`${root}/recalculate`, draft.body, "post");
    expect(draft.body.data.totals.review).toContain("2026-01-02:UNAPPROVED_ATTENDANCE");
    const blocked = await post(`${root}/monthly/finalize`, { employeeId: String(employeeId), month: "2026-01", expectedRevision: draft.body.data.revision });
    expect(blocked.status).toBe(409);
    const line = await EmployeeDeduction.findOne({ employeeId, date: "2026-01-02" });
    const adjust = await post<LedgerJson>(`${root}/deductions/${String(line!._id)}/adjust`, { expectedRevision: draft.body.data.revision, basicMinor: 0, allowanceMinor: 0, fineMinor: 0, reason: "Cannot override source approval" });
    expect(adjust.status).toBe(409);
  });
  it("documents named policy CRUD, paginated history and assignment responses exactly", async () => {
    const created = await request(app).post(`${root}/policies`).auth(admin, { type: "bearer" }).send({ name: "HTTP Policy", rules: { ...INITIAL_POLICY, enabled: true } });
    expect(created.status).toBe(200); contract(`${root}/policies`, created.body, "post");
    const policy = typedResponse<{ policyId: string; rules: typeof INITIAL_POLICY }>(created).body.data;
    const list = await get(`${root}/policies?limit=1&page=2`); expect(list.status).toBe(200); contract(`${root}/policies`, list.body); expect(list.body.data).toHaveLength(1);
    const update = await request(app).put(`${root}/policies/${policy.policyId}`).auth(admin, { type: "bearer" }).send({ expectedVersion: 1, rules: { ...policy.rules, effectiveFrom: "2026-01-15" } });
    expect(update.status).toBe(200); contract(`${root}/policies/{policyId}`, update.body, "put");
    const detail = await get(`${root}/policies/${policy.policyId}`); contract(`${root}/policies/{policyId}`, detail.body);
    const history = await get(`${root}/policies/${policy.policyId}/history?limit=1`); contract(`${root}/policies/{policyId}/history`, history.body); expect(history.body.meta.pagination.total).toBe(2);
    const salary = await request(app).put(`${root}/employees/${String(employeeId)}/compensation`).auth(admin, { type: "bearer" }).send({ policyId: policy.policyId, effectiveFrom: "2026-01-01", basicMonthlyMinor: 4500000, attendanceAllowanceMinor: 0, deductionEligible: true });
    expect(salary.status).toBe(200); contract(`${root}/employees/{employeeId}/compensation`, salary.body, "put");
    const legacy = await get(`${root}/policy`); expect(legacy.body.data).toHaveLength(2);
    expect((await get(`${root}/policies`, employee)).status).toBe(403);
    expect((await get(`${root}/policies`, unprivileged)).status).toBe(403);
    const scoped = await identity("admin", ["manage_payroll_policy"], [branchA]);
    expect((await get(`${root}/policies`, scoped.token)).status).toBe(403);
  });

});
