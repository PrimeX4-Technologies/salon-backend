import type { EarningsSnapshot } from "../models/payroll/index.js";
import { roundRatio, type PayrollDay } from "./payroll-calculation.js";
import type { PayrollPolicy } from "../validation/payroll.schemas.js";

/** Resolve a single allowance pool before chronological attendance deductions. */
export function allowanceEarnings(days: PayrollDay[], calendarDays: number, emptyPolicy?: PayrollPolicy) {
  const policy = days[0]?.policy ?? emptyPolicy;
  const proration = policy?.allowanceProrationMode ?? "full";
  const changes = policy?.allowanceChangeMode ?? "review";
  const rates = days.map((day) => day.salary.attendanceAllowanceMinor ?? day.policy.attendanceAllowanceMinor);
  const review: string[] = [];
  if (days.some((day) => (day.policy.allowanceProrationMode ?? "full") !== proration ||
    (day.policy.allowanceChangeMode ?? "review") !== changes)) review.push("MID_MONTH_ALLOWANCE_POLICY_REVIEW");
  if (changes === "review" && rates.some((amount) => amount !== rates[0])) review.push("MID_MONTH_ALLOWANCE_CHANGE_REVIEW");
  const numerator = changes === "weighted" ? rates.reduce((sum, rate) => sum + BigInt(rate), 0n) : BigInt(rates[0] ?? 0) * BigInt(days.length);
  const denominator = proration === "calendar_days" ? calendarDays : days.length;
  const allowanceMinor = denominator ? roundRatio(numerator, BigInt(denominator)) : 0;
  const contractualRates: EarningsSnapshot["contractualRates"] = [];
  for (const day of days) {
    const missing = day.review.includes("MISSING_COMPENSATION");
    const rate = { compensationEffectiveFrom: missing ? null : day.salary.effectiveFrom,
      basicMonthlyMinor: missing ? null : day.salary.basicMonthlyMinor,
      attendanceAllowanceMinor: day.salary.attendanceAllowanceMinor ?? day.policy.attendanceAllowanceMinor,
      allowanceSource: day.salary.attendanceAllowanceMinor === undefined ? day.policy.policySource ?? "company" as const : "employee" as const,
      ...(day.policy.policyId ? { policyId: day.policy.policyId, policyVersion: day.policy.version, policyName: day.policy.name } : {}) };
    const previous = contractualRates.at(-1);
    if (previous && previous.compensationEffectiveFrom === rate.compensationEffectiveFrom && previous.basicMonthlyMinor === rate.basicMonthlyMinor &&
      previous.attendanceAllowanceMinor === rate.attendanceAllowanceMinor && previous.allowanceSource === rate.allowanceSource && previous.policyId === rate.policyId && previous.policyVersion === rate.policyVersion) previous.through = day.date;
    else contractualRates.push({ from: day.date, through: day.date, ...rate });
  }
  return { allowanceMinor, review, allowanceProrationMode: proration, allowanceChangeMode: changes, contractualRates };
}
