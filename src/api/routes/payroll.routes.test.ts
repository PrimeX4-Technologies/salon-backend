import express from "express";
import request from "supertest";
import { Types } from "mongoose";
import { describe, expect, it } from "vitest";
import { adminPayrollRouter, employeePayrollRouter } from "./payroll.routes.js";
import { assertPayrollEmployeeScope } from "../controllers/payroll.controller.js";
import { errorHandler } from "../middlewares/error.middleware.js";
describe("payroll authorization", () => {
  const app = express(); app.use("/admin/payroll", adminPayrollRouter); app.use("/employees/me/payroll", employeePayrollRouter); app.use(errorHandler);
  it.each(["/admin/payroll/policy", "/admin/payroll/monthly", "/admin/payroll/export", "/employees/me/payroll/summary", "/employees/me/payroll/deductions", "/employees/me/payroll/history"])("rejects unauthenticated payroll access at %s", async (path) => {
    expect((await request(app).get(path)).status).toBe(401);
  });
  it("requires every branch when accessing a shared employee's salary", () => {
    const a = new Types.ObjectId(), b = new Types.ObjectId();
    expect(() => assertPayrollEmployeeScope({ allBranches: false, branchIds: [a] }, [a, b])).toThrow("every employee branch");
    expect(() => assertPayrollEmployeeScope({ allBranches: false, branchIds: [a] }, [])).toThrow();
    expect(() => assertPayrollEmployeeScope({ allBranches: false, branchIds: [a, b] }, [a, b])).not.toThrow();
    expect(() => assertPayrollEmployeeScope({ allBranches: true, branchIds: [] }, [a, b])).not.toThrow();
  });
});
