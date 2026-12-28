import type { ClientSession, Types } from "mongoose";
import AttendanceRecord from "../models/attendance/AttendanceRecord.js";
import BranchAttendanceSettings from "../models/attendance/BranchAttendanceSettings.js";
import EmployeeSchedule from "../models/scheduling/EmployeeSchedule.js";
import TimeOff from "../models/scheduling/TimeOff.js";
import CalendarBlock from "../models/scheduling/CalendarBlock.js";
import { AttendanceDeductionPolicy, EmployeeCompensation } from "../models/payroll/index.js";
import { addLocalDays, currentSystemDate, localDateTimeToDate, systemDayOfWeek } from "../utils/dateTime.js";
import { INITIAL_POLICY } from "../validation/payroll.schemas.js";
import type { PayrollDay } from "./payroll-calculation.js";
import Employee from "../models/staff/Employee.js";
import { ApiError } from "../utils/ApiError.js";
import { roundRatio } from "./payroll-calculation.js";
import { allowanceEarnings } from "./payroll-earnings.js";
import type { EarningsSnapshot } from "../models/payroll/index.js";
export type Span = [number, number];
export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [start, end] of [...spans].filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1); if (last && start <= last[1]) last[1] = Math.max(last[1], end); else out.push([start, end]);
  }
  return out;
}
export function subtractSpans(base: Span[], cuts: Span[]): Span[] {
  let result = mergeSpans(base);
  for (const [a, b] of mergeSpans(cuts)) result = result.flatMap(([s, e]): Span[] => b <= s || a >= e ? [[s, e]] : [[s, Math.min(a, e)], [Math.max(b, s), e]].filter(([x, y]) => y > x) as Span[]);
  return result;
}
const duration = (spans: Span[]) => mergeSpans(spans).reduce((n, [a, b]) => n + b - a, 0);
const intersection = (a: Span[], b: Span[]) => mergeSpans(a.flatMap(([s, e]) => b.map(([x, y]): Span => [Math.max(s, x), Math.min(e, y)])));
export async function loadPayrollSources(employeeId: Types.ObjectId, month: string, session: ClientSession) {
  const first = `${month}-01`, next = addLocalDays(first, 32).slice(0, 7) + "-01";
  const start = localDateTimeToDate(first, "00:00"), end = localDateTimeToDate(next, "00:00");
  // Sequential reads are deliberate: MongoDB sessions do not support parallel transaction operations.
  const employee = await Employee.findById(employeeId).select("hireDate terminationDate").session(session).lean();
  if (!employee) throw ApiError.notFound("Employee not found");
  const employment = { hireDate: employee.hireDate ?? null, terminationDate: employee.terminationDate ?? null };
  const calendarDays = Number(addLocalDays(next, -1).slice(-2));
  const policies = await AttendanceDeductionPolicy.find({ effectiveFrom: { $lt: next } }).sort({ effectiveFrom: 1, version: 1 }).session(session).lean();
  const salaries = await EmployeeCompensation.find({ employeeId, effectiveFrom: { $lt: next } }).sort({ effectiveFrom: 1, version: 1 }).session(session).lean();
  const records = await AttendanceRecord.find({ employeeId, attendanceDate: { $gte: first, $lt: next } }).sort({ attendanceDate: 1, branchId: 1, _id: 1 }).session(session).lean();
  const schedules = await EmployeeSchedule.find({ employeeId, status: { $ne: "draft" }, effectiveFrom: { $lt: next } }).sort({ effectiveFrom: -1, branchId: 1, _id: 1 }).session(session).lean();
  const settings = await BranchAttendanceSettings.find().sort({ branchId: 1 }).session(session).lean();
  const leaves = await TimeOff.find({ employeeId, startAt: { $lt: end }, endAt: { $gt: start }, status: { $in: ["approved", "requested", "rejected"] } }).sort({ startAt: 1, _id: 1 }).session(session).lean();
  const holidays = await CalendarBlock.find({ source: "holiday", status: "active", startAt: { $lt: end }, endAt: { $gt: start } }).sort({ startAt: 1, _id: 1 }).session(session).lean();
  const today = currentSystemDate(), now = Date.now();
  const days: PayrollDay[] = [];
  let baseSum = 0n, scheduledDays = 0;
  for (let date = first; date < next; date = addLocalDays(date, 1)) {
    // Explicit inclusive employment bounds only. createdAt is not employment.
    const eligible = !(employee.hireDate && date < employee.hireDate) && !(employee.terminationDate && date > employee.terminationDate);
    const applicablePolicy = policies.filter((p) => p.effectiveFrom <= date).at(-1);
    const policy = applicablePolicy?.rules ?? INITIAL_POLICY;
    const salary = salaries.filter((s) => s.effectiveFrom <= date).at(-1);
    const review: string[] = []; if (!salary) review.push("MISSING_COMPENSATION");
    const compensation = salary ?? { effectiveFrom: date, basicMonthlyMinor: 0, deductionEligible: false };
    if (eligible) baseSum += BigInt(compensation.basicMonthlyMinor);
    const entries = records.filter((r) => r.attendanceDate === date);
    const selectedSchedules = new Map<string, typeof schedules[number]>();
    for (const s of schedules) if (s.effectiveFrom <= date && (!s.effectiveUntil || s.effectiveUntil >= date) && !selectedSchedules.has(String(s.branchId))) selectedSchedules.set(String(s.branchId), s);
    const branchIds = new Set([...selectedSchedules.keys(), ...entries.map((r) => String(r.branchId))]);
    const work: Span[] = [], paid: Span[] = [], unpaid: Span[] = [], sourceIds: string[] = [];
    let delayMinutes = 0, graceMinutes = 0, absentApproved = false, paidLateOverlap = false;
    for (const branchId of branchIds) {
      const branch = settings.find((s) => String(s.branchId) === branchId);
      if (branch?.holidayDates.includes(date)) continue;
      const entry = entries.find((r) => String(r.branchId) === branchId);
      const schedule = selectedSchedules.get(branchId), part = schedule?.days.find((d) => d.dayOfWeek === systemDayOfWeek(date));
      let spans: Span[] = [], breaks: Span[] = [];
      if (entry?.shift) {
        spans = [[entry.shift.startAt.getTime(), entry.shift.endAt.getTime()]];
        breaks = (entry.shift.breaks ?? []).map((b): Span => [b.startAt.getTime(), b.endAt.getTime()]);
        if (entry.shift.breakMinutes > 0 && !entry.shift.breaks?.length) review.push("UNRESOLVED_BREAK_SNAPSHOT");
        const sourceSchedule = schedules.find((s) => entry.shift?.scheduleId?.equals(s._id));
        const historicalDay = sourceSchedule?.days.find((d) => d.dayOfWeek === systemDayOfWeek(date));
        if (!entry.shift.breaks && historicalDay?.breaks.length) review.push("UNRESOLVED_BREAK_SNAPSHOT");
        if (historicalDay && historicalDay.shifts.length > 1) review.push("MULTIPLE_SHIFT_REVIEW");
        sourceIds.push(`attendance:${String(entry._id)}`);
      } else if (part?.shifts.length) {
        // Never infer a historical shift from a schedule subsequently edited.
        if (entry && schedule && schedule.updatedAt > entry.createdAt) review.push("UNRESOLVED_HISTORICAL_SHIFT");
        spans = part.shifts.map((s): Span => [localDateTimeToDate(date, s.start).getTime(), localDateTimeToDate(date, s.end).getTime()]);
        breaks = part.breaks.map((s): Span => [localDateTimeToDate(date, s.start).getTime(), localDateTimeToDate(date, s.end).getTime()]);
        if (schedule) sourceIds.push(`schedule:${String(schedule._id)}`);
      } else if (entry) review.push("UNRESOLVED_HISTORICAL_SHIFT");
      if (spans.some(([s, e]) => e <= s)) review.push("INVALID_SHIFT_SNAPSHOT");
      const branchHolidays = holidays.filter((h) => String(h.branchId) === branchId && (!h.employeeId || h.employeeId.equals(employeeId)));
      spans = subtractSpans(spans, [...breaks, ...branchHolidays.map((h): Span => [h.startAt.getTime(), h.endAt.getTime()])]);
      work.push(...spans);
      const applicable = leaves.filter((l) => l.allBranches || l.branchIds.some((b) => String(b) === branchId));
      for (const l of applicable) {
        const overlap = intersection(spans, [[l.startAt.getTime(), l.endAt.getTime()]]);
        if (!overlap.length) continue;
        sourceIds.push(`leave:${String(l._id)}`);
        if (l.status !== "approved") { review.push("UNAPPROVED_LEAVE"); continue; }
        (l.type === "unpaid" ? unpaid : paid).push(...overlap);
        if (l.type !== "unpaid" && entry?.checkInAt && duration(intersection(overlap, [[spans[0][0], entry.checkInAt.getTime()]])) > 0) paidLateOverlap = true;
      }
      if (!spans.length || date > today) continue;
      if (spans.some(([, e]) => e > now)) { review.push("SHIFT_NOT_FINISHED"); continue; }
      if (!entry) {
        const covered = intersection(spans, [...paid, ...unpaid]);
        if (duration(covered) < duration(spans)) review.push("UNREVIEWED_ABSENCE");
      } else {
        if (entry.approvalStatus !== "APPROVED") review.push("UNAPPROVED_ATTENDANCE");
        if (entry.status === "OPEN") review.push("OPEN_ATTENDANCE");
        if (entry.status === "COMPLETED" && !entry.checkInAt) review.push("MISSING_CHECK_IN");
        if (entry.status === "ON_LEAVE" && duration(intersection(spans, [...paid, ...unpaid])) < duration(spans)) review.push("UNREVIEWED_ABSENCE");
        if (entry.status === "MISSED" && entry.approvalStatus === "APPROVED") absentApproved = true;
        if (entry.checkInAt && spans.length) delayMinutes = Math.max(delayMinutes, Math.max(0, (entry.checkInAt.getTime() - spans[0][0]) / 60000));
        if (!branch) review.push("MISSING_BRANCH_GRACE");
        graceMinutes = Math.max(graceMinutes, branch?.lateGraceMinutes ?? 0);
      }
    }
    if (graceMinutes > policy.halfDayThresholdMinutes) review.push("BRANCH_GRACE_EXCEEDS_HALF_DAY_THRESHOLD");
    if (branchIds.size > 1 && (delayMinutes > 0 || absentApproved || unpaid.length)) review.push("MULTI_BRANCH_REVIEW");
    const scheduledMinutes = duration(work) / 60000;
    // Preserve the existing full-month scheduled divisor. Non-employment dates
    // contribute no earnings, ledger entries, deductions or review flags.
    if (scheduledMinutes > 0) scheduledDays++;
    if (!eligible) continue;
    const paidMinutes = duration(intersection(work, paid)) / 60000;
    const unpaidMinutes = duration(subtractSpans(intersection(work, unpaid), paid)) / 60000;
    if (paidLateOverlap && paidMinutes < scheduledMinutes && delayMinutes > graceMinutes) review.push("PARTIAL_PAID_LEAVE_LATENESS_REVIEW");
    if ([scheduledMinutes, paidMinutes, unpaidMinutes].some((v) => !Number.isInteger(v))) review.push("SUB_MINUTE_WORKING_TIME_REVIEW");
    if (branchIds.size === 0 && entries.length) review.push("UNRESOLVED_SCHEDULE");
    if (!applicablePolicy) review.push("MISSING_POLICY");
    if (date > today) { delayMinutes = 0; absentApproved = false; }
    days.push({ date, policy, salary: compensation, sourceIds, scheduledMinutes, paidMinutes,
      unpaidMinutes: date > today ? 0 : unpaidMinutes, delayMinutes, graceMinutes, absentApproved,
      divisor: policy.fixedDays, review: [...new Set(review)] });
  }
  for (const day of days) if (day.policy.divisorMode === "scheduled") { day.divisor = scheduledDays || 1; if (!scheduledDays) day.review.push("NO_SCHEDULED_DIVISOR"); }
  const monthStartPolicy = policies.filter((p) => p.effectiveFrom <= first).at(-1)?.rules ?? INITIAL_POLICY;
  const allowance = allowanceEarnings(days, calendarDays, monthStartPolicy);
  if (days[0]) days[0].review.push(...allowance.review);
  const monthStartSalary = salaries.filter((s) => s.effectiveFrom <= first).at(-1);
  const earningsSnapshot: EarningsSnapshot = { ...employment, employmentStartKnown: !!employee.hireDate, calendarDays, eligibleDays: days.length,
    allowanceProrationMode: allowance.allowanceProrationMode, allowanceChangeMode: allowance.allowanceChangeMode, contractualRates: allowance.contractualRates };
  return { days, basicMonthlyMinor: monthStartPolicy.salaryProrationMode === "calendar_days" ? roundRatio(baseSum, BigInt(calendarDays)) :
    (days[0]?.date === first ? monthStartSalary?.basicMonthlyMinor ?? 0 : 0), allowanceMinor: allowance.allowanceMinor, policies, salaries, earningsSnapshot,
    sources: { employment, records, schedules, settings, leaves, holidays, policies, salaries, asOfDate: month >= today.slice(0, 7) ? today : next, completedShifts: days.map((d) => ({ date: d.date, unfinished: d.review.includes("SHIFT_NOT_FINISHED") })) } };
}
