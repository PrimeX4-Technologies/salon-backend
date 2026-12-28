import { describe, expect, it } from "vitest";
import { allowanceEarnings } from "./payroll-earnings.js";
import { INITIAL_POLICY, policySchema } from "../validation/payroll.schemas.js";
import type { PayrollDay } from "./payroll-calculation.js";
const days = (count: number, allowance: number | undefined = 1000000): PayrollDay[] => Array.from({ length: count }, (_, i) => ({
  date: `2026-12-${String(32 - count + i).padStart(2, "0")}`, policy: { ...INITIAL_POLICY },
  salary: { effectiveFrom: "2026-12-01", basicMonthlyMinor: 4500000, deductionEligible: true, ...(allowance === undefined ? {} : { attendanceAllowanceMinor: allowance }) },
  divisor: 26, sourceIds: [], scheduledMinutes: 0, unpaidMinutes: 0, paidMinutes: 0, delayMinutes: 0, graceMinutes: 0, absentApproved: false, review: [],
}));
describe("employment-eligible allowance earnings", () => {
  it("pays a new joiner's full employee allowance without reading pre-employment company defaults", () => {
    const result = allowanceEarnings(days(4), 31);
    expect(result.allowanceMinor).toBe(1000000); expect(result.review).toEqual([]);
    expect(result.contractualRates).toEqual([{ from: "2026-12-28", through: "2026-12-31", compensationEffectiveFrom: "2026-12-01", basicMonthlyMinor: 4500000, attendanceAllowanceMinor: 1000000, allowanceSource: "employee" }]);
  });
  it("prorates against all calendar days, rounding once to minor units", () => {
    const input = days(4); input.forEach((day) => { day.policy.allowanceProrationMode = "calendar_days"; });
    expect(allowanceEarnings(input, 31).allowanceMinor).toBe(129032);
  });
  it("honors zero employee overrides and uses company defaults only when absent", () => {
    expect(allowanceEarnings(days(31, 0), 31).allowanceMinor).toBe(0);
    const input = days(31); input.forEach((day) => { delete day.salary.attendanceAllowanceMinor; day.policy.attendanceAllowanceMinor = 765432; });
    expect(allowanceEarnings(input, 31).allowanceMinor).toBe(765432);
  });
  it("ignores company rate changes when an employee override remains applicable", () => {
    const input = days(31); input[15].policy.attendanceAllowanceMinor = 987654;
    expect(allowanceEarnings(input, 31)).toMatchObject({ allowanceMinor: 1000000, review: [] });
  });
  it("retains legacy review behavior and never silently resets a pool at a mid-month change", () => {
    const input = days(31); input[15].salary.attendanceAllowanceMinor = 2000000;
    expect(allowanceEarnings(input, 31)).toMatchObject({ allowanceMinor: 1000000, review: ["MID_MONTH_ALLOWANCE_CHANGE_REVIEW"] });
  });
  it.each([["full", 1500000], ["calendar_days", 774194]] as const)("weights effective rates using %s proration", (mode, expected) => {
    const input = days(16); input.forEach((day, i) => { day.policy.allowanceChangeMode = "weighted"; day.policy.allowanceProrationMode = mode; day.salary.attendanceAllowanceMinor = i < 8 ? 1000000 : 2000000; });
    expect(allowanceEarnings(input, 31)).toMatchObject({ allowanceMinor: expected, review: [] });
  });
  it("blocks ambiguous mid-month proration/change-policy switches even in weighted mode", () => {
    const input = days(31); input.forEach((day) => { day.policy.allowanceChangeMode = "weighted"; });
    input[15].policy.allowanceProrationMode = "calendar_days";
    expect(allowanceEarnings(input, 31).review).toContain("MID_MONTH_ALLOWANCE_POLICY_REVIEW");
  });
  it("handles no employment dates without paying an allowance or inventing a contract", () => {
    expect(allowanceEarnings([], 31, { ...INITIAL_POLICY, allowanceProrationMode: "calendar_days" })).toMatchObject({ allowanceMinor: 0, review: [], contractualRates: [], allowanceProrationMode: "calendar_days" });
  });
  it("reports missing contractual basic as null rather than fabricated zero", () => {
    const input = days(4); input[0].review.push("MISSING_COMPENSATION");
    expect(allowanceEarnings(input, 31).contractualRates[0]).toMatchObject({ basicMonthlyMinor: null, compensationEffectiveFrom: null });
  });
  it("validates configurable modes while accepting existing policy payloads", () => {
    expect(policySchema.safeParse(INITIAL_POLICY).success).toBe(true);
    for (const patch of [{ allowanceProrationMode: "automatic" }, { allowanceChangeMode: "reset" }]) expect(policySchema.safeParse({ ...INITIAL_POLICY, ...patch }).success).toBe(false);
  });
});
