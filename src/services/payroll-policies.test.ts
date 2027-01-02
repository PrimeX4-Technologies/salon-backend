import { describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { compensationSchema, INITIAL_POLICY, namedPolicyCreateSchema, namedPolicyUpdateSchema } from "../validation/payroll.schemas.js";
import { assertPolicyBranches } from "./payroll-policies.js";

describe("named payroll policy validation", () => {
  it("keeps company fallback explicit and preserves zero employee allowances", () => {
    const input = { effectiveFrom: "2026-01-01", basicMonthlyMinor: 0, attendanceAllowanceMinor: 0, deductionEligible: false };
    expect(compensationSchema.parse(input)).not.toHaveProperty("policyId");
    expect(compensationSchema.parse({ ...input, policyId: null }).policyId).toBeNull();
    expect(compensationSchema.parse({ ...input, policyId: String(new Types.ObjectId()) }).attendanceAllowanceMinor).toBe(0);
    expect(compensationSchema.safeParse({ ...input, policyId: "missing" }).success).toBe(false);
  });
  it("requires named scoped policies to define real branch coverage without altering existing rule constraints", () => {
    const branch = String(new Types.ObjectId());
    const body = { name: "Plan", rules: INITIAL_POLICY };
    expect(namedPolicyCreateSchema.parse(body)).toMatchObject({ allBranches: true, branchIds: [] });
    for (const patch of [{ name: " " }, { allBranches: false }, { branchIds: [branch] }, { allBranches: false, branchIds: [branch, branch] }, { rules: { ...INITIAL_POLICY, fixedDays: 0 } }])
      expect(namedPolicyCreateSchema.safeParse({ ...body, ...patch }).success).toBe(false);
    expect(namedPolicyUpdateSchema.safeParse({ rules: INITIAL_POLICY }).success).toBe(false);
    expect(namedPolicyUpdateSchema.safeParse({ rules: INITIAL_POLICY, expectedVersion: 1, allBranches: false }).success).toBe(false);
    expect(namedPolicyUpdateSchema.parse({ rules: INITIAL_POLICY, expectedVersion: 1 }).rules).toEqual(INITIAL_POLICY);
  });
  it("requires a policy to cover every branch including multi-branch employees", () => {
    const a = new Types.ObjectId(), b = new Types.ObjectId();
    const policy = { allBranches: false, branchIds: [a] };
    expect(() => assertPolicyBranches(policy, [a])).not.toThrow();
    expect(() => assertPolicyBranches(policy, [a, b])).toThrow("every employee branch");
    expect(() => assertPolicyBranches(policy, [])).toThrow();
    expect(() => assertPolicyBranches({ allBranches: true }, [a, b])).not.toThrow();
  });
});
