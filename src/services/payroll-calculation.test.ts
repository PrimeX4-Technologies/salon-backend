import { describe, expect, it } from "vitest";
import { calculatePayroll, type PayrollDay } from "./payroll-calculation.js";
import { INITIAL_POLICY, policySchema } from "../validation/payroll.schemas.js";
import { mergeSpans, subtractSpans } from "./payroll-sources.js";
const day = (index: number, changes: Partial<PayrollDay> = {}): PayrollDay => ({ date: `2026-01-${String(index).padStart(2, "0")}`,
  policy: { ...INITIAL_POLICY, enabled: true }, salary: { effectiveFrom: "2025-01-01", basicMonthlyMinor: 4000000, deductionEligible: true },
  divisor: 26, sourceIds: [], scheduledMinutes: 480, unpaidMinutes: 0, paidMinutes: 0,
  delayMinutes: 0, graceMinutes: 15, absentApproved: false, review: [], ...changes });
describe("configuration-driven payroll", () => {
  it("halves the remaining allowance chronologically and rounds cumulative basic once", () => {
    const result = calculatePayroll([day(3, { absentApproved: true }), day(1, { absentApproved: true }), day(2, { absentApproved: true })], 4000000, 500000);
    expect(result.lines.map((l) => l.allowanceAfterMinor)).toEqual([250000, 125000, 62500]);
    expect(result.totals.remainingAllowanceMinor).toBe(62500);
  });
  it("matches the acceptance example exactly", () => {
    const result = calculatePayroll([day(1, { absentApproved: true }), day(2, { absentApproved: true }),
      ...[20, 20, 70, 70, 20].map((delayMinutes, i) => day(i + 3, { delayMinutes }))], 4000000, 500000);
    expect(result.totals).toMatchObject({ basicDeductionMinor: 307692, allowanceDeductionMinor: 375000,
      remainingAllowanceMinor: 125000, fineMinor: 45000, totalDeductionMinor: 727692, adjustedSalaryMinor: 3772308 });
  });
  it.each([[0, 0, "NONE"], [15, 0, "GRACE"], [15.001, 5000, "LATE"], [30, 5000, "LATE"],
    [30.001, 10000, "LATE"], [45, 10000, "LATE"], [45.001, 15000, "LATE"], [60, 15000, "LATE"],
    [60.001, 20000, "LATE"], [90, 20000, "LATE"], [90.001, 0, "HALF_DAY"]])("uses exact delay %s boundaries", (delayMinutes, fineMinor, kind) => {
    const d = day(1, { delayMinutes }); d.policy.monthlyLateExcuses = 0;
    const result = calculatePayroll([d], 4000000, 500000);
    expect(result.lines[0]).toMatchObject({ fineMinor, kind });
    if (kind === "HALF_DAY") expect(result.lines[0]).toMatchObject({ basicMinor: 76923, allowanceMinor: 125000 });
  });
  it("uses exactly the first two qualifying excuses, excluding grace and half days", () => {
    const result = calculatePayroll([15, 20, 100, 30, 31].map((delayMinutes, i) => day(i + 1, { delayMinutes })), 4000000, 500000);
    expect(result.lines.map((l) => l.excuseUsed)).toEqual([false, true, false, true, false]);
    expect(result.totals).toMatchObject({ lateExcusesUsed: 2, lateExcusesRemaining: 0, fineMinor: 10000 });
  });
  it("consumes non-default policy values rather than seeded constants", () => {
    const d = day(1, { absentApproved: true, divisor: 20 });
    d.policy = { ...d.policy, attendanceAllowanceMinor: 90000, fullDayBasicBps: 7500, fullDayAllowanceBps: 1000, halfDayThresholdMinutes: 120,
      monthlyLateExcuses: 0, lateTiers: [{ overMinutes: 7, throughMinutes: 120, fineMinor: 1234 }] };
    const late = day(2, { policy: d.policy, delayMinutes: 42, graceMinutes: 7 });
    const r = calculatePayroll([d, late], 4000000, 90000);
    expect(r.totals).toMatchObject({ basicDeductionMinor: 150000, allowanceDeductionMinor: 9000, fineMinor: 1234, remainingAllowanceMinor: 81000 });
  });
  it("uses configured half-day fine and grace/half-day excuse flags", () => {
    const policy = { ...INITIAL_POLICY, enabled: true, halfDayAdditionalFine: true, halfDayFineMinor: 12345, halfDayConsumesExcuse: true, graceConsumesExcuse: true };
    const r = calculatePayroll([day(1, { policy, delayMinutes: 5 }), day(2, { policy, delayMinutes: 100 })], 4000000, 500000);
    expect(r.totals.lateExcusesUsed).toBe(2); expect(r.totals.fineMinor).toBe(12345);
  });
  it("uses partial unpaid working-time overlap without adding late or half-day deductions", () => {
    const d = day(1, { unpaidMinutes: 120, paidMinutes: 120, delayMinutes: 100 });
    const result = calculatePayroll([d], 4000000, 500000);
    expect(result.lines[0]).toMatchObject({ kind: "UNPAID_LEAVE", basicMinor: 38462, allowanceMinor: 62500, fineMinor: 0 });
  });
  it("excludes holidays, full paid leave, disabled policy, ineligible salary and review events", () => {
    for (const d of [day(1, { scheduledMinutes: 0, absentApproved: true }), day(1, { paidMinutes: 480, delayMinutes: 100 }),
      day(1, { policy: { ...INITIAL_POLICY, enabled: false }, absentApproved: true }),
      day(1, { salary: { effectiveFrom: "2026-01-01", basicMonthlyMinor: 4000000, deductionEligible: false }, absentApproved: true }),
      day(1, { review: ["UNAPPROVED_ATTENDANCE"], absentApproved: true })]) {
      expect(calculatePayroll([d], 4000000, 500000).totals.totalDeductionMinor).toBe(0);
    }
  });
  it("resets allowance and excuses between months and is deterministic without mutating input", () => {
    const days = [day(2, { delayMinutes: 20 }), day(1, { absentApproved: true })]; const saved = structuredClone(days);
    const a = calculatePayroll(days, 4000000, 500000), b = calculatePayroll(days, 4000000, 500000);
    expect(a).toEqual(b); expect(days).toEqual(saved); expect(b.lines[0].allowanceBeforeMinor).toBe(500000);
    expect(b.totals.lateExcusesUsed).toBe(1);
  });
  it("uses effective salary and policy snapshots per day", () => {
    const a = day(1, { absentApproved: true, divisor: 20 });
    const b = day(2, { absentApproved: true, divisor: 20, salary: { effectiveFrom: "2026-01-02", basicMonthlyMinor: 6000000, deductionEligible: true } });
    b.policy = { ...b.policy, fullDayAllowanceBps: 2000 };
    const r = calculatePayroll([a, b], 5000000, 500000);
    expect(r.totals.basicDeductionMinor).toBe(500000); expect(r.totals.remainingAllowanceMinor).toBe(200000);
    expect(r.lines[1].salarySnapshot.basicMonthlyMinor).toBe(6000000);
  });
  it("never allows a negative allowance after many absences", () => {
    const r = calculatePayroll(Array.from({ length: 31 }, (_, i) => day(i + 1, { absentApproved: true })), 4000000, 500000);
    expect(r.lines.every((l) => l.allowanceAfterMinor >= 0)).toBe(true);
  });
  it("merges duplicate branch/leave spans and excludes breaks", () => {
    expect(mergeSpans([[0, 60], [0, 60], [30, 90]])).toEqual([[0, 90]]);
    expect(subtractSpans([[0, 480], [0, 480]], [[120, 180], [150, 180]])).toEqual([[0, 120], [180, 480]]);
  });
  it("replays downstream allowance balances after a reviewed adjustment", () => {
    const r = calculatePayroll([day(1, { absentApproved: true }), day(2, { absentApproved: true })], 4000000, 500000,
      { "2026-01-01": { basicMinor: 10000, allowanceMinor: 100000, fineMinor: 50, reason: "Approved exception", actorUserId: "admin", at: new Date(0) } });
    expect(r.lines.map((l) => l.allowanceAfterMinor)).toEqual([400000, 200000]);
    expect(r.totals.basicDeductionMinor).toBe(163846);
    expect(() => calculatePayroll([day(1)], 4000000, 100, { "2026-01-01": { basicMinor: 0, allowanceMinor: 101, fineMinor: 0, reason: "Invalid", actorUserId: "admin", at: new Date(0) } })).toThrow("remaining balance");
  });
  it("rejects overlapping tiers, invalid money, percentages and divisor settings", () => {
    expect(policySchema.safeParse(INITIAL_POLICY).success).toBe(true);
    for (const patch of [{ fixedDays: 0 }, { attendanceAllowanceMinor: -1 }, { halfDayBasicBps: 10001 },
      { lateTiers: [{ overMinutes: 15, throughMinutes: 50, fineMinor: 100 }, { overMinutes: 30, throughMinutes: 90, fineMinor: 200 }] },
      { halfDayThresholdMinutes: 80 }]) expect(policySchema.safeParse({ ...INITIAL_POLICY, ...patch }).success).toBe(false);
  });
});
