import express from "express";
import request from "supertest";
import { Types } from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import User from "../../models/auth/User.js";
import StaffAccess from "../../models/access/StaffAccess.js";
import Employee from "../../models/staff/Employee.js";
const stubs = vi.hoisted(() => ({ recalculate: vi.fn() }));
vi.mock("../../services/payroll.service.js", () => ({ recalculatePayroll: stubs.recalculate }));
vi.mock("../middlewares/auth.middleware.js", () => ({ authenticate: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  const userId = "507f1f77bcf86cd799439011";
  const role = req.get("test-role") === "admin" ? "admin" : "employee";
  req.auth = { userId, role, sessionId: "test-session", tokenVersion: 0 };
  req.user = User.hydrate({ _id: new Types.ObjectId(userId), name: "Test User", role, isActive: true });
  next();
} }));
import { adminPayrollRouter, employeePayrollRouter } from "./payroll.routes.js";
import { errorHandler } from "../middlewares/error.middleware.js";
const createApp = () => { const app = express(); app.use(express.json()); app.use("/admin/payroll", adminPayrollRouter); app.use("/employees/me/payroll", employeePayrollRouter); app.use(errorHandler); return app; };
afterEach(() => vi.restoreAllMocks());
describe("payroll role and identity isolation", () => {
  it("denies employee access to the admin payroll subtree", async () => {
    expect((await request(createApp()).get("/admin/payroll/monthly")).status).toBe(403);
  });
  it("denies admin access without granular payroll permission", async () => {
    vi.spyOn(StaffAccess, "findOne").mockResolvedValue(StaffAccess.hydrate({ permissions: [], allBranches: true, status: "active" }));
    const response = await request(createApp()).get("/admin/payroll/monthly").set("test-role", "admin");
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: "PERMISSION_FORBIDDEN" } });
  });
  it("rejects another employee's requested payroll identity", async () => {
    vi.spyOn(StaffAccess, "findOne").mockResolvedValue(StaffAccess.hydrate({ permissions: ["view_own_payroll"], allBranches: true, status: "active" }));
    vi.spyOn(Employee, "findOne").mockReturnValue({ lean: () => Promise.resolve({ _id: new Types.ObjectId("507f1f77bcf86cd799439022"), branchIds: [] }) } as unknown as ReturnType<typeof Employee.findOne>);
    const response = await request(createApp()).get("/employees/me/payroll/summary?employeeId=507f1f77bcf86cd799439033");
    expect(response.status).toBe(403); expect(stubs.recalculate).not.toHaveBeenCalled();
  });
  it("resolves the employee from the authenticated user rather than client input", async () => {
    vi.spyOn(StaffAccess, "findOne").mockResolvedValue(StaffAccess.hydrate({ permissions: ["view_own_payroll"], allBranches: true, status: "active" }));
    const lookup = vi.spyOn(Employee, "findOne").mockReturnValue({ lean: () => Promise.resolve({ _id: new Types.ObjectId("507f1f77bcf86cd799439022"), branchIds: [] }) } as unknown as ReturnType<typeof Employee.findOne>);
    stubs.recalculate.mockResolvedValue({ month: "2026-01", status: "draft" });
    const response = await request(createApp()).get("/employees/me/payroll/summary?month=2026-01");
    expect(response.status).toBe(200);
    expect(lookup).toHaveBeenCalledWith({ userId: "507f1f77bcf86cd799439011" });
    expect(stubs.recalculate).toHaveBeenCalledWith("507f1f77bcf86cd799439022", "2026-01", expect.any(Object), false);
    expect(response.headers["cache-control"]).toBe("private, no-store");
  });
});
