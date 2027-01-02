import type { Compensation, PayrollPolicy } from "../validation/payroll.schemas.js";
import type { DeductionLine, PayrollTotals } from "../models/payroll/index.js";
export interface PayrollDay { date: string; policy: PayrollPolicy & { policyId?: string; version?: number; name?: string; policySource?: "company" | "policy" }; salary: Compensation; divisor: number;
  sourceIds: string[]; scheduledMinutes: number; unpaidMinutes: number; paidMinutes: number;
  delayMinutes: number; graceMinutes: number; absentApproved: boolean; review: string[] }
// Half-up rounding of nonnegative rational amounts, including accumulated basic deductions.
export const roundRatio = (n: bigint, d: bigint): number => Number((n * 2n + d) / (2n * d));
const gcd = (a: bigint, b: bigint): bigint => b ? gcd(b, a % b) : a;
export interface PayrollOverride { basicMinor: number; allowanceMinor: number; fineMinor: number; reason: string; actorUserId: string; at: Date }
export function calculatePayroll(days: PayrollDay[], basicMonthlyMinor: number, allowanceMinor: number, overrides: Record<string, PayrollOverride> = {}) {
  let remaining = allowanceMinor, excuses = 0, basicN = 0n, basicD = 1n, basicTotal = 0, basicRounded = 0, fineTotal = 0;
  const lines: DeductionLine[] = [], review = new Set<string>();
  for (const day of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    const p = day.policy, before = remaining;
    day.review.forEach((r) => review.add(`${day.date}:${r}`));
    let basic = 0, allowance = 0, fine = 0, excuseUsed = false, kind = "NONE";
    const consumeExcuse = () => { if (excuses < p.monthlyLateExcuses) { excuses++; excuseUsed = true; return true; } return false; };
    if (p.enabled && day.salary.deductionEligible && !day.review.length && day.scheduledMinutes > 0) {
      let rateBps = 0, fractionN = 1, fractionD = 1;
      if (day.unpaidMinutes > 0 || day.absentApproved) {
        kind = day.absentApproved ? "NO_PAY" : "UNPAID_LEAVE";
        fractionN = day.absentApproved ? day.scheduledMinutes - day.paidMinutes : day.unpaidMinutes;
        fractionD = day.scheduledMinutes;
        rateBps = p.fullDayBasicBps;
        allowance = roundRatio(BigInt(remaining) * BigInt(p.fullDayAllowanceBps) * BigInt(fractionN), 10000n * BigInt(fractionD));
      } else if (day.paidMinutes < day.scheduledMinutes && day.delayMinutes > p.halfDayThresholdMinutes) {
        kind = "HALF_DAY"; rateBps = p.halfDayBasicBps;
        allowance = roundRatio(BigInt(remaining) * BigInt(p.halfDayAllowanceBps), 10000n);
        if (p.halfDayConsumesExcuse) consumeExcuse();
        if (p.halfDayAdditionalFine) fine = p.halfDayFineMinor;
      } else if (day.paidMinutes < day.scheduledMinutes && day.delayMinutes > 0) {
        if (day.delayMinutes <= day.graceMinutes) { kind = "GRACE"; if (p.graceConsumesExcuse) consumeExcuse(); }
        else { kind = "LATE"; const tier = p.lateTiers.find((t) => day.delayMinutes > t.overMinutes && day.delayMinutes <= t.throughMinutes); if (tier && !consumeExcuse()) fine = tier.fineMinor; }
      }
      if (rateBps && fractionN > 0) {
        const n = BigInt(day.salary.basicMonthlyMinor) * BigInt(rateBps) * BigInt(fractionN);
        const d = BigInt(day.divisor) * 10000n * BigInt(fractionD);
        basicN = basicN * d + n * basicD; basicD *= d;
        const factor = gcd(basicN, basicD); basicN /= factor; basicD /= factor;
        const rounded = roundRatio(basicN, basicD); basic = rounded - basicRounded; basicRounded = rounded;
      }
    }
    const override = overrides[day.date];
    if (override) {
      if (override.allowanceMinor > remaining) throw new RangeError("Adjusted allowance deduction exceeds remaining balance");
      basic = override.basicMinor; allowance = override.allowanceMinor; fine = override.fineMinor;
    }
    remaining -= allowance; fineTotal += fine; basicTotal += basic;
    lines.push({ key: day.date, date: day.date, kind, sourceIds: [...new Set(day.sourceIds)].sort(), review: day.review,
      basicMinor: basic, allowanceMinor: allowance, fineMinor: fine, allowanceBeforeMinor: before, allowanceAfterMinor: remaining,
      graceMinutes: day.graceMinutes, scheduledMinutes: day.scheduledMinutes, unpaidMinutes: day.unpaidMinutes, paidMinutes: day.paidMinutes,
      delayMinutes: day.delayMinutes, excuseUsed, policySnapshot: p, salarySnapshot: day.salary,
      ...(override ? { adjustment: { reason: override.reason, actorUserId: override.actorUserId, at: override.at } } : {}) });
  }
  const total = basicTotal + allowanceMinor - remaining + fineTotal;
  const totals: PayrollTotals = { basicMonthlyMinor, allowanceMinor, basicDeductionMinor: basicTotal,
    allowanceDeductionMinor: allowanceMinor - remaining, fineMinor: fineTotal, totalDeductionMinor: total,
    remainingAllowanceMinor: remaining, adjustedSalaryMinor: basicMonthlyMinor + allowanceMinor - total,
    lateExcusesUsed: excuses, lateExcusesRemaining: Math.max(0, (days.at(-1)?.policy.monthlyLateExcuses ?? 0) - excuses), review: [...review].sort() };
  return { lines, totals };
}
