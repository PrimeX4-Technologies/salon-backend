import { redisService } from "./redis.service.js";
import { createNamedPolicy, updateNamedPolicy } from "./payroll-policies.js";
import Branch from "../models/business/Branch.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose, { Types } from "mongoose";
import { AttendanceDeductionPolicy, EmployeeCompensation, EmployeeDeduction, MonthlyPayrollSummary } from "../models/payroll/index.js";
import AttendanceRecord from "../models/attendance/AttendanceRecord.js";
import BranchAttendanceSettings from "../models/attendance/BranchAttendanceSettings.js";
import Employee from "../models/staff/Employee.js";
import TimeOff from "../models/scheduling/TimeOff.js";
import CalendarBlock from "../models/scheduling/CalendarBlock.js";
import EmployeeSchedule from "../models/scheduling/EmployeeSchedule.js";
import AuditLog from "../models/audit/AuditLog.js";
import { adjustDeduction, appendCompensation, finalizePayroll, recalculatePayroll, savePolicy, seedPayrollPolicy } from "./payroll.service.js";
import { invalidatePayroll } from "./payroll-invalidation.js";
import { INITIAL_POLICY } from "../validation/payroll.schemas.js";
import { attendanceService } from "./attendance.service.js";
import { employeeService } from "./employee.service.js";
import StaffAccess from "../models/access/StaffAccess.js";
import { createEmployeeBodySchema } from "../validation/staff.schemas.js";
import { localDateTimeToDate } from "../utils/dateTime.js";
const uri = process.env.PAYROLL_TEST_MONGO_URI;
// Use only an explicitly supplied disposable replica-set database, never application MONGO_URI.
describe.skipIf(!uri)("payroll MongoDB transactions", () => {
  const employeeId = new Types.ObjectId(), branchId = new Types.ObjectId(), actorUserId = new Types.ObjectId();
  const audit = { actorUserId };
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `payroll_test_${process.pid}` });
    for (const model of [AttendanceDeductionPolicy, EmployeeCompensation, EmployeeDeduction, MonthlyPayrollSummary,
      AttendanceRecord, BranchAttendanceSettings, Employee, TimeOff, CalendarBlock, EmployeeSchedule, AuditLog]) await model.createIndexes();
  });
  afterAll(async () => { await mongoose.disconnect(); });
  beforeEach(async () => {
    for (const model of [AttendanceDeductionPolicy, EmployeeCompensation, EmployeeDeduction, MonthlyPayrollSummary,
      AttendanceRecord, BranchAttendanceSettings, Employee, TimeOff, CalendarBlock, EmployeeSchedule, AuditLog, StaffAccess, Branch]) await model.collection.deleteMany({});
    await Employee.create({ _id: employeeId, employeeCode: "PAYROLLTEST", name: "Payroll Test", branchIds: [branchId], status: "active" });
    await BranchAttendanceSettings.create({ branchId, latitude: 0, longitude: 0, radiusMeters: 100, maximumAccuracyMeters: 100, lateGraceMinutes: 15 });
    await savePolicy({ ...INITIAL_POLICY, enabled: true }, audit);
    await mongoose.connection.transaction((session) => appendCompensation(employeeId, { effectiveFrom: "2025-01-01", basicMonthlyMinor: 4000000, deductionEligible: true }, audit, session));
  });
  const attendance = async (date: string, status: "MISSED" | "COMPLETED" = "MISSED", approvalStatus: "PENDING" | "APPROVED" = "APPROVED") => AttendanceRecord.create({
    employeeId, branchId, attendanceDate: date, shift: { startAt: localDateTimeToDate(date, "09:00"), endAt: localDateTimeToDate(date, "18:00"),
      breakMinutes: 60, breaks: [{ startAt: localDateTimeToDate(date, "12:00"), endAt: localDateTimeToDate(date, "13:00") }] },
    ...(status === "COMPLETED" ? { checkInAt: localDateTimeToDate(date, "09:20"), checkOutAt: localDateTimeToDate(date, "18:00") } : {}), status, approvalStatus, source: "SYSTEM" });
  it("recalculates idempotently and survives concurrent updates without duplicate deductions", async () => {
    await attendance("2026-01-02"); await attendance("2026-01-03");
    const first = await recalculatePayroll(String(employeeId), "2026-01");
    const repeats = await Promise.all([recalculatePayroll(String(employeeId), "2026-01"), recalculatePayroll(String(employeeId), "2026-01")]);
    expect(repeats.every((s) => s.revision === first.revision)).toBe(true);
    expect(await EmployeeDeduction.countDocuments({ employeeId, month: "2026-01" })).toBe(31);
    expect(first.totals?.basicDeductionMinor).toBe(307692);
  });
  it("preserves finalized snapshots after policy and salary changes, rejecting ordinary edits", async () => {
    await attendance("2026-01-02");
    const draft = await recalculatePayroll(String(employeeId), "2026-01");
    const finalized = await finalizePayroll(String(employeeId), "2026-01", draft.revision, audit);
    await savePolicy({ ...INITIAL_POLICY, enabled: true, fullDayAllowanceBps: 9000 }, audit);
    await mongoose.connection.transaction((session) => appendCompensation(employeeId, { effectiveFrom: "2025-12-01", basicMonthlyMinor: 8000000, deductionEligible: true }, audit, session));
    await expect(recalculatePayroll(String(employeeId), "2026-01")).rejects.toMatchObject({ code: "PAYROLL_FINALIZED" });
    const unchanged = await recalculatePayroll(String(employeeId), "2026-01", audit, false);
    expect(unchanged.totals).toEqual(finalized.totals);
    expect(unchanged.policySnapshots).toEqual(finalized.policySnapshots);
  });
  it("excludes pending attendance and rejects finalization until source approval is resolved", async () => {
    const record = await attendance("2026-01-02", "MISSED", "PENDING");
    const draft = await recalculatePayroll(String(employeeId), "2026-01");
    expect(draft.totals?.totalDeductionMinor).toBe(0);
    await expect(finalizePayroll(String(employeeId), "2026-01", draft.revision, audit)).rejects.toThrow("Resolve payroll reviews");
    await mongoose.connection.transaction(async (session) => {
      await AttendanceRecord.updateOne({ _id: record._id }, { $set: { approvalStatus: "APPROVED" } }, { session }); await invalidatePayroll(employeeId, session);
    });
    const revised = await recalculatePayroll(String(employeeId), "2026-01");
    expect(revised.totals?.totalDeductionMinor).toBeGreaterThan(0);
    await expect(finalizePayroll(String(employeeId), "2026-01", draft.revision, audit)).rejects.toMatchObject({ code: "PAYROLL_REVISION_CONFLICT" });
  });
  it("calculates partial unpaid leave using working overlap excluding lunch, and reverses cancellations", async () => {
    await attendance("2026-01-02", "COMPLETED");
    const leave = await TimeOff.create({ employeeId, type: "unpaid", allBranches: true, startAt: localDateTimeToDate("2026-01-02", "11:00"),
      endAt: localDateTimeToDate("2026-01-02", "14:00"), status: "approved", decidedByUserId: actorUserId, decidedAt: new Date() });
    const draft = await recalculatePayroll(String(employeeId), "2026-01");
    expect(draft.totals?.basicDeductionMinor).toBe(38462);
    expect(draft.totals?.allowanceDeductionMinor).toBe(62500);
    await mongoose.connection.transaction(async (session) => { await TimeOff.updateOne({ _id: leave._id }, { $set: { status: "cancelled" } }, { session }); await invalidatePayroll(employeeId, session); });
    const revised = await recalculatePayroll(String(employeeId), "2026-01"); expect(revised.totals?.totalDeductionMinor).toBe(0);
  });
  it("excludes branch and applicable paid holidays and full paid leave", async () => {
    await attendance("2026-01-02"); await attendance("2026-01-03"); await attendance("2026-01-04");
    await BranchAttendanceSettings.updateOne({ branchId }, { $set: { holidayDates: ["2026-01-02"] } });
    await CalendarBlock.create({ branchId, type: "branch_closed", source: "holiday", title: "Paid holiday", startAt: localDateTimeToDate("2026-01-03", "00:00"), endAt: localDateTimeToDate("2026-01-04", "00:00"), status: "active" });
    await TimeOff.create({ employeeId, type: "vacation", allBranches: true, startAt: localDateTimeToDate("2026-01-04", "00:00"), endAt: localDateTimeToDate("2026-01-05", "00:00"), status: "approved", decidedByUserId: actorUserId, decidedAt: new Date() });
    const result = await recalculatePayroll(String(employeeId), "2026-01"); expect(result.totals?.totalDeductionMinor).toBe(0);
  });
  it("serializes concurrent first-time calculations and replays audited allowance adjustments", async () => {
    await attendance("2026-01-02"); await attendance("2026-01-03");
    const results = await Promise.all([recalculatePayroll(String(employeeId), "2026-01"), recalculatePayroll(String(employeeId), "2026-01")]);
    expect(results[0].totals).toEqual(results[1].totals);
    expect(await MonthlyPayrollSummary.countDocuments({ employeeId, month: "2026-01" })).toBe(1);
    const summary = await MonthlyPayrollSummary.findOne({ employeeId, month: "2026-01" });
    const line = await EmployeeDeduction.findOne({ employeeId, date: "2026-01-02" });
    await adjustDeduction(String(line!._id), { expectedRevision: summary!.revision, basicMinor: 10000, allowanceMinor: 100000, fineMinor: 0, reason: "Admin reviewed exception" }, audit);
    const following = await EmployeeDeduction.findOne({ employeeId, date: "2026-01-03" });
    expect(following?.allowanceAfterMinor).toBe(200000);
    const adjusted = await MonthlyPayrollSummary.findOne({ employeeId, month: "2026-01" });
    expect(adjusted?.totals?.remainingAllowanceMinor).toBe(200000);
    await finalizePayroll(String(employeeId), "2026-01", adjusted!.revision, audit);
    await expect(adjustDeduction(String(line!._id), { expectedRevision: adjusted!.revision, basicMinor: 0, allowanceMinor: 0, fineMinor: 0, reason: "Must reject" }, audit)).rejects.toMatchObject({ code: "PAYROLL_REVISION_CONFLICT" });
  });
  it("retains stale-adjustment review through multiple source changes", async () => {
    await attendance("2026-01-02");
    const draft = await recalculatePayroll(String(employeeId), "2026-01");
    const line = await EmployeeDeduction.findOne({ employeeId, date: "2026-01-02" });
    await adjustDeduction(String(line!._id), { expectedRevision: draft.revision, basicMinor: 100, allowanceMinor: 100, fineMinor: 0, reason: "Reviewed exception" }, audit);
    for (const basicMonthlyMinor of [6000000, 7000000]) {
      await mongoose.connection.transaction((session) => appendCompensation(employeeId, { effectiveFrom: "2025-01-01", basicMonthlyMinor, deductionEligible: true }, audit, session));
      const result = await recalculatePayroll(String(employeeId), "2026-01");
      expect(result.totals?.review).toContain("2026-01-02:SOURCE_CHANGED_AFTER_ADJUSTMENT");
    }
  });
  it("refreshes correction metrics, removes cleared checkout and invalidates the draft", async () => {
    await StaffAccess.create({ userId: actorUserId, permissions: ["manage_attendance", "approve_attendance"], status: "active", allBranches: true });
    const record = await attendance("2026-01-02", "COMPLETED");
    await recalculatePayroll(String(employeeId), "2026-01");
    const corrected = await attendanceService.correct(String(actorUserId), String(record._id), {
      checkInAt: localDateTimeToDate("2026-01-02", "09:40").toISOString(), checkOutAt: localDateTimeToDate("2026-01-02", "17:30").toISOString(), reason: "Correct actual times" }, audit);
    expect(corrected).toMatchObject({ lateMinutes: 25, earlyDepartureMinutes: 20, overtimeMinutes: 0, workedMinutes: 410, breakMinutes: 60, approvalStatus: "PENDING" });
    expect((await MonthlyPayrollSummary.findOne({ employeeId, month: "2026-01" }))?.sourceFingerprint).toBeUndefined();
    await attendanceService.correct(String(actorUserId), String(record._id), { checkOutAt: null, reason: "Clear incorrect checkout" }, audit);
    const cleared = await AttendanceRecord.findById(record._id); expect(cleared?.checkOutAt).toBeUndefined(); expect(cleared?.workedMinutes).toBe(0);
  });
  it("creates employee compensation atomically and keeps it out of employee responses", async () => {
    const scope = { allBranches: true, branchIds: [], permissions: ["manage_staff", "manage_compensation"] };
    const input = createEmployeeBodySchema.parse({ employeeCode: "COMPTEST", name: "Compensation Test", compensation: { effectiveFrom: "2026-01-01", basicMonthlyMinor: 1234567, deductionEligible: true } });
    const created = await employeeService.create(input, audit, scope);
    expect(await EmployeeCompensation.countDocuments({ employeeId: created.employee._id })).toBe(1);
    expect(created.employee).not.toHaveProperty("compensation");
    await expect(employeeService.update(String(created.employee._id), { name: "Changed Name", compensation: { effectiveFrom: "2026-01-01", basicMonthlyMinor: 999, deductionEligible: true } }, audit,
      { ...scope, permissions: ["manage_staff"] })).rejects.toThrow("Compensation permission");
    expect((await Employee.findById(created.employee._id))?.name).toBe("Compensation Test");
    expect(await EmployeeCompensation.countDocuments({ employeeId: created.employee._id })).toBe(1);
  });
  it("retains existing configuration when seeding repeatedly", async () => {
    const count = await AttendanceDeductionPolicy.countDocuments(); await seedPayrollPolicy(); await seedPayrollPolicy();
    expect(await AttendanceDeductionPolicy.countDocuments()).toBe(count);
  });
  async function joining(date = "2026-12-28", allowance: number | undefined = 1000000) {
    await Employee.updateOne({ _id: employeeId }, { $set: { hireDate: date } });
    await EmployeeCompensation.deleteMany({ employeeId });
    await mongoose.connection.transaction((session) => appendCompensation(employeeId, { effectiveFrom: date, basicMonthlyMinor: 4500000,
      ...(allowance === undefined ? {} : { attendanceAllowanceMinor: allowance }), deductionEligible: true }, audit, session));
  }
  it("fixes the December 28 joiner with contractual salary/allowance distinct from monthly earnings", async () => {
    await joining(); await attendance("2026-12-02");
    const result = await recalculatePayroll(String(employeeId), "2026-12");
    expect(result.totals).toMatchObject({ basicMonthlyMinor: 580645, allowanceMinor: 1000000, adjustedSalaryMinor: 1580645, totalDeductionMinor: 0, review: [] });
    expect(result.earningsSnapshot).toMatchObject({ hireDate: "2026-12-28", terminationDate: null, employmentStartKnown: true, calendarDays: 31, eligibleDays: 4,
      contractualRates: [{ from: "2026-12-28", through: "2026-12-31", basicMonthlyMinor: 4500000, attendanceAllowanceMinor: 1000000, allowanceSource: "employee" }] });
    expect((await EmployeeDeduction.find({ employeeId }).sort({ date: 1 })).map((line) => line.date)).toEqual(["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"]);
  });
  it("applies admin-configured calendar proration for new-joiner allowance", async () => {
    await joining(); await savePolicy({ ...INITIAL_POLICY, enabled: true, allowanceProrationMode: "calendar_days" }, audit);
    const result = await recalculatePayroll(String(employeeId), "2026-12");
    expect(result.totals).toMatchObject({ basicMonthlyMinor: 580645, allowanceMinor: 129032, adjustedSalaryMinor: 709677, review: [] });
  });
  it("honors full-month employee allowance, including explicit zero, over the company default", async () => {
    await joining("2026-01-01", 0);
    expect((await recalculatePayroll(String(employeeId), "2026-01")).totals).toMatchObject({ basicMonthlyMinor: 4500000, allowanceMinor: 0, adjustedSalaryMinor: 4500000, review: [] });
    await mongoose.connection.transaction((session) => appendCompensation(employeeId, { effectiveFrom: "2026-01-01", basicMonthlyMinor: 4500000, attendanceAllowanceMinor: 1000000, deductionEligible: true }, audit, session));
    expect((await recalculatePayroll(String(employeeId), "2026-01")).totals?.allowanceMinor).toBe(1000000);
  });
  it("keeps legacy unknown employment unbounded instead of inferring start from createdAt or compensation", async () => {
    await EmployeeCompensation.deleteMany({ employeeId });
    await mongoose.connection.transaction((session) => appendCompensation(employeeId, { effectiveFrom: "2026-12-28", basicMonthlyMinor: 4500000, attendanceAllowanceMinor: 1000000, deductionEligible: true }, audit, session));
    const result = await recalculatePayroll(String(employeeId), "2026-12");
    expect(result.earningsSnapshot).toMatchObject({ hireDate: null, employmentStartKnown: false, eligibleDays: 31 });
    expect(result.totals?.review.filter((flag) => flag.endsWith(":MISSING_COMPENSATION"))).toHaveLength(27);
    expect(result.totals?.review).toContain("2026-12-01:MID_MONTH_ALLOWANCE_CHANGE_REVIEW");
  });
  it("excludes dates after termination and before hire from earnings, attendance and reviews", async () => {
    await joining("2026-01-10"); await Employee.updateOne({ _id: employeeId }, { $set: { terminationDate: "2026-01-20" } });
    await attendance("2026-01-02"); await attendance("2026-01-25");
    const result = await recalculatePayroll(String(employeeId), "2026-01");
    expect(result.earningsSnapshot?.eligibleDays).toBe(11);
    expect(result.totals).toMatchObject({ basicMonthlyMinor: 1596774, allowanceMinor: 1000000, totalDeductionMinor: 0, review: [] });
    expect(await EmployeeDeduction.countDocuments({ employeeId })).toBe(11);
    const outside = await recalculatePayroll(String(employeeId), "2026-02");
    expect(outside.totals).toMatchObject({ basicMonthlyMinor: 0, allowanceMinor: 0, adjustedSalaryMinor: 0, review: [] });
  });
  it("continues to flag missing compensation during employment, but not before it", async () => {
    await joining("2026-01-10"); await Employee.updateOne({ _id: employeeId }, { $set: { hireDate: "2026-01-05" } });
    const result = await recalculatePayroll(String(employeeId), "2026-01");
    expect(result.totals?.review.filter((flag) => flag.endsWith(":MISSING_COMPENSATION"))).toEqual([5, 6, 7, 8, 9].map((day) => `2026-01-0${day}:MISSING_COMPENSATION`));
    await expect(finalizePayroll(String(employeeId), "2026-01", result.revision, audit)).rejects.toThrow("Resolve payroll reviews");
  });
  it("blocks ambiguous mid-month allowance changes until an admin enables weighted handling", async () => {
    await joining("2026-01-01");
    await mongoose.connection.transaction((session) => appendCompensation(employeeId, { effectiveFrom: "2026-01-16", basicMonthlyMinor: 4500000, attendanceAllowanceMinor: 2000000, deductionEligible: true }, audit, session));
    const draft = await recalculatePayroll(String(employeeId), "2026-01");
    expect(draft.totals?.review).toContain("2026-01-01:MID_MONTH_ALLOWANCE_CHANGE_REVIEW");
    const line = await EmployeeDeduction.findOne({ employeeId, date: "2026-01-01" });
    await expect(adjustDeduction(String(line!._id), { expectedRevision: draft.revision, basicMinor: 0, allowanceMinor: 0, fineMinor: 0, reason: "Cannot bypass source review" }, audit)).rejects.toThrow("Resolve missing");
    await savePolicy({ ...INITIAL_POLICY, enabled: true, allowanceChangeMode: "weighted" }, audit);
    const weighted = await recalculatePayroll(String(employeeId), "2026-01");
    expect(weighted.totals).toMatchObject({ allowanceMinor: 1516129, review: [] });
    expect(weighted.earningsSnapshot?.contractualRates).toHaveLength(2);
    await finalizePayroll(String(employeeId), "2026-01", weighted.revision, audit);
  });
  it("retains configured allowance modes when older policy clients omit new fields", async () => {
    await savePolicy({ ...INITIAL_POLICY, enabled: true, allowanceProrationMode: "calendar_days", allowanceChangeMode: "weighted" }, audit);
    const legacy = await savePolicy({ ...INITIAL_POLICY, enabled: true }, audit);
    expect(legacy.rules).toMatchObject({ allowanceProrationMode: "calendar_days", allowanceChangeMode: "weighted" });
  });
  it("keeps finalized earnings, eligibility and deduction snapshots immutable after employment corrections", async () => {
    await joining("2026-01-01");
    const draft = await recalculatePayroll(String(employeeId), "2026-01");
    const finalized = await finalizePayroll(String(employeeId), "2026-01", draft.revision, audit);
    await Employee.updateOne({ _id: employeeId }, { $set: { hireDate: "2026-01-28" } });
    await savePolicy({ ...INITIAL_POLICY, enabled: true, allowanceProrationMode: "calendar_days" }, audit);
    const unchanged = await recalculatePayroll(String(employeeId), "2026-01", audit, false);
    expect(unchanged.earningsSnapshot).toEqual(finalized.earningsSnapshot); expect(unchanged.totals).toEqual(finalized.totals);
    await expect(recalculatePayroll(String(employeeId), "2026-01")).rejects.toMatchObject({ code: "PAYROLL_FINALIZED" });
  });
  it("supports audited employment-date corrections through existing employee APIs and invalidates drafts", async () => {
    const scope = { allBranches: true, branchIds: [], permissions: ["manage_staff", "manage_compensation"] };
    const created = await employeeService.create(createEmployeeBodySchema.parse({ employeeCode: "DATES", name: "Date Test", hireDate: "2026-01-01", compensation: { effectiveFrom: "2026-01-01", basicMonthlyMinor: 4500000, deductionEligible: true } }), audit, scope);
    const id = String(created.employee._id); await recalculatePayroll(id, "2026-01");
    await employeeService.update(id, { hireDate: "2026-01-28" }, audit, scope);
    expect((await MonthlyPayrollSummary.findOne({ employeeId: id }))?.sourceFingerprint).toBeUndefined();
    expect((await recalculatePayroll(id, "2026-01")).earningsSnapshot?.eligibleDays).toBe(4);
    expect(await AuditLog.countDocuments({ entityId: created.employee._id, action: "employee.updated" })).toBe(1);
  });
  it("preserves month-start and calendar-day basic proration across effective salary versions", async () => {
    await mongoose.connection.transaction((session) => appendCompensation(employeeId, { effectiveFrom: "2026-01-16", basicMonthlyMinor: 6000000, deductionEligible: true }, audit, session));
    await savePolicy({ ...INITIAL_POLICY, enabled: true, salaryProrationMode: "month_start" }, audit);
    expect((await recalculatePayroll(String(employeeId), "2026-01")).totals?.basicMonthlyMinor).toBe(4000000);
    await savePolicy({ ...INITIAL_POLICY, enabled: true, salaryProrationMode: "calendar_days" }, audit);
    expect((await recalculatePayroll(String(employeeId), "2026-01")).totals?.basicMonthlyMinor).toBe(5032258);
  });
  it("does not backfill a missing earnings snapshot into legacy finalized records", async () => {
    const draft = await recalculatePayroll(String(employeeId), "2026-01");
    const finalized = await finalizePayroll(String(employeeId), "2026-01", draft.revision, audit);
    await MonthlyPayrollSummary.collection.updateOne({ _id: finalized._id }, { $unset: { earningsSnapshot: "" } });
    const before = await MonthlyPayrollSummary.collection.findOne({ _id: finalized._id });
    const loaded = await recalculatePayroll(String(employeeId), "2026-01", audit, false);
    expect(loaded.earningsSnapshot).toBeUndefined();
    expect(await MonthlyPayrollSummary.collection.findOne({ _id: finalized._id })).toEqual(before);
  });
  it("preserves the full-month scheduled divisor while excluding non-employment deductions", async () => {
    await joining("2026-01-28");
    await savePolicy({ ...INITIAL_POLICY, enabled: true, divisorMode: "scheduled" }, audit);
    await EmployeeSchedule.create({ employeeId, branchId, name: "Monthly Schedule", effectiveFrom: "2026-01-01", status: "active",
      days: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, shifts: [{ start: "09:00", end: "18:00" }], breaks: [{ start: "12:00", end: "13:00" }] })) });
    await attendance("2026-01-02"); await attendance("2026-01-28");
    const result = await recalculatePayroll(String(employeeId), "2026-01");
    expect(result.totals?.basicMonthlyMinor).toBe(580645);
    expect((await EmployeeDeduction.findOne({ employeeId, date: "2026-01-28" }))?.basicMinor).toBe(145161);
    expect(await EmployeeDeduction.countDocuments({ employeeId })).toBe(4);
  });
  const assign = (id: Types.ObjectId, policyId: string | null | undefined, basicMonthlyMinor = 4000000, effectiveFrom = "2026-01-01", attendanceAllowanceMinor?: number) =>
    mongoose.connection.transaction(session => appendCompensation(id, { policyId, basicMonthlyMinor, effectiveFrom, deductionEligible: true, ...(attendanceAllowanceMinor === undefined ? {} : { attendanceAllowanceMinor }) }, audit, session));
  const named = (name: string, patch: Partial<typeof INITIAL_POLICY> = {}) => createNamedPolicy({ name, rules: { ...INITIAL_POLICY, enabled: true, ...patch } }, audit);
  it("uses independent salaries under one named policy and different rules under another", async () => {
    const policy = await named("Standard", { fixedDays: 20, fullDayAllowanceBps: 0, attendanceAllowanceMinor: 800000 });
    const alternative = await named("Alternative", { fixedDays: 20, fullDayBasicBps: 5000, fullDayAllowanceBps: 0, attendanceAllowanceMinor: 1200000 });
    const other = await Employee.create({ employeeCode: "NAMED-OTHER", name: "Other", branchIds: [branchId] });
    await assign(employeeId, String(policy.policyId), 3000000, "2026-01-01", 0);
    await assign(other._id, String(policy.policyId), 6000000);
    const entry = await attendance("2026-01-02");
    await AttendanceRecord.create({ ...entry.toObject(), _id: new Types.ObjectId(), employeeId: other._id });
    const first = await recalculatePayroll(String(employeeId), "2026-01"), second = await recalculatePayroll(String(other._id), "2026-01");
    expect(first.totals).toMatchObject({ basicMonthlyMinor: 3000000, basicDeductionMinor: 150000, allowanceMinor: 0 });
    expect(second.totals).toMatchObject({ basicMonthlyMinor: 6000000, basicDeductionMinor: 300000, allowanceMinor: 800000 });
    expect(second.earningsSnapshot?.contractualRates[0]).toMatchObject({ policyId: String(policy.policyId), policyVersion: 1, allowanceSource: "policy" });
    await assign(other._id, String(alternative.policyId), 6000000);
    expect((await recalculatePayroll(String(other._id), "2026-01")).totals).toMatchObject({ basicDeductionMinor: 150000, allowanceMinor: 1200000 });
  });
  it("resolves reassignment chronologically, preserves omitted assignment and explicitly restores default", async () => {
    const first = await named("First", { fixedDays: 20, fullDayBasicBps: 10000, attendanceAllowanceMinor: 0 });
    const second = await named("Second", { fixedDays: 20, fullDayBasicBps: 5000, attendanceAllowanceMinor: 0 });
    await assign(employeeId, String(first.policyId), 3000000);
    await assign(employeeId, String(second.policyId), 3000000, "2026-01-16");
    await attendance("2026-01-02"); await attendance("2026-01-20");
    await recalculatePayroll(String(employeeId), "2026-01");
    expect((await EmployeeDeduction.findOne({ employeeId, date: "2026-01-02" }))?.basicMinor).toBe(150000);
    expect((await EmployeeDeduction.findOne({ employeeId, date: "2026-01-20" }))?.basicMinor).toBe(75000);
    const salaryOnly = await assign(employeeId, undefined, 5000000, "2026-02-01");
    expect(salaryOnly.policyId).toBe(String(second.policyId));
    const fallback = await assign(employeeId, null, 5000000, "2026-02-15"); expect(fallback.policyId).toBeNull();
    await assign(employeeId, null, 5000000, "2026-02-01", 0);
    const reset = await recalculatePayroll(String(employeeId), "2026-02");
    expect(reset.earningsSnapshot?.contractualRates.every(rate => rate.allowanceSource === "employee")).toBe(false);
    expect(reset.earningsSnapshot?.contractualRates.at(-1)?.allowanceSource).toBe("company");
  });
  it("appends policy versions, invalidates only affected drafts and retains finalized snapshots", async () => {
    const policy = await named("Versioned", { attendanceAllowanceMinor: 0 });
    await assign(employeeId, String(policy.policyId));
    const draft = await recalculatePayroll(String(employeeId), "2026-01");
    const finalized = await finalizePayroll(String(employeeId), "2026-01", draft.revision, audit);
    await recalculatePayroll(String(employeeId), "2026-02");
    const unassigned = await Employee.create({ employeeCode: "DEFAULT-OTHER", name: "Default Other", branchIds: [branchId] });
    await assign(unassigned._id, null);
    const unaffected = await recalculatePayroll(String(unassigned._id), "2026-02");
    const updated = await updateNamedPolicy(String(policy.policyId), { expectedVersion: 1, name: "Renamed", rules: { ...policy.rules, fullDayBasicBps: 5000 } }, audit);
    expect(updated.version).toBe(2); expect(updated.policyId).toEqual(policy.policyId);
    expect((await MonthlyPayrollSummary.findOne({ employeeId, month: "2026-02" }))?.sourceFingerprint).toBeUndefined();
    expect((await MonthlyPayrollSummary.findById(unaffected._id))?.sourceFingerprint).toBe(unaffected.sourceFingerprint);
    expect((await recalculatePayroll(String(employeeId), "2026-01", audit, false)).toObject()).toMatchObject({ totals: finalized.totals, policySnapshots: finalized.policySnapshots });
    await expect(updateNamedPolicy(String(policy.policyId), { expectedVersion: 1, rules: policy.rules }, audit)).rejects.toMatchObject({ code: "PAYROLL_POLICY_REVISION_CONFLICT" });
  });
  it("selects effective policy versions per day and preserves allowance change reviews", async () => {
    const policy = await named("Effective", { attendanceAllowanceMinor: 100000, fullDayAllowanceBps: 0 });
    await assign(employeeId, String(policy.policyId));
    await updateNamedPolicy(String(policy.policyId), { expectedVersion: 1, rules: { ...policy.rules, effectiveFrom: "2026-01-16", attendanceAllowanceMinor: 200000 } }, audit);
    const result = await recalculatePayroll(String(employeeId), "2026-01");
    expect(result.earningsSnapshot?.contractualRates.map(rate => [rate.from, rate.through, rate.policyVersion])).toEqual([["2026-01-01", "2026-01-15", 1], ["2026-01-16", "2026-01-31", 2]]);
    expect(result.totals?.review).toContain("2026-01-01:MID_MONTH_ALLOWANCE_CHANGE_REVIEW");
    await expect(finalizePayroll(String(employeeId), "2026-01", result.revision, audit)).rejects.toThrow("Resolve payroll reviews");
  });
  it("rejects invalid policy IDs, ineffective assignments and scope violations without appending compensation", async () => {
    const count = await EmployeeCompensation.countDocuments({ employeeId });
    await expect(assign(employeeId, String(new Types.ObjectId()))).rejects.toMatchObject({ code: "PAYROLL_POLICY_NOT_FOUND" });
    const future = await named("Future", { effectiveFrom: "2027-06-01" });
    await expect(assign(employeeId, String(future.policyId))).rejects.toMatchObject({ code: "PAYROLL_POLICY_NOT_EFFECTIVE" });
    const branch = await Branch.create({ name: "Scoped Test", code: "POLICY-SCOPE" });
    const scoped = await createNamedPolicy({ name: "Scoped", allBranches: false, branchIds: [String(branch._id)], rules: { ...INITIAL_POLICY, enabled: true } }, audit);
    await expect(assign(employeeId, String(scoped.policyId))).rejects.toMatchObject({ code: "PAYROLL_POLICY_SCOPE_FORBIDDEN" });
    expect(await EmployeeCompensation.countDocuments({ employeeId })).toBe(count);
  });
  it("serializes concurrent policy edits with optimistic version protection", async () => {
    const policy = await named("Concurrent");
    const results = await Promise.allSettled([1, 2].map(() => updateNamedPolicy(String(policy.policyId), { expectedVersion: 1, rules: policy.rules }, audit)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "PAYROLL_POLICY_REVISION_CONFLICT" } });
    expect(await AttendanceDeductionPolicy.countDocuments({ singletonKey: policy.singletonKey })).toBe(2);
  });

  it("accepts named policies through employee create/update and rolls back invalid source writes", async () => {
    const policy = await named("Staff Contract");
    const scope = { allBranches: true, branchIds: [], permissions: ["manage_staff", "manage_compensation"] };
    const input = createEmployeeBodySchema.parse({ employeeCode: "POLICY-STAFF", name: "Assigned Staff", compensation: { policyId: String(policy.policyId), effectiveFrom: "2026-01-01", basicMonthlyMinor: 1234567, attendanceAllowanceMinor: 0, deductionEligible: true } });
    const created = await employeeService.create(input, audit, scope);
    expect((await EmployeeCompensation.findOne({ employeeId: created.employee._id }))?.policyId).toBe(String(policy.policyId));
    await employeeService.update(String(created.employee._id), { compensation: { effectiveFrom: "2026-02-01", basicMonthlyMinor: 2345678, deductionEligible: true } }, audit, scope);
    expect((await EmployeeCompensation.findOne({ employeeId: created.employee._id }).sort({ version: -1 }))?.policyId).toBe(String(policy.policyId));
    await expect(employeeService.create(createEmployeeBodySchema.parse({ ...input, employeeCode: "INVALID-POLICY-STAFF", compensation: { ...input.compensation, policyId: String(new Types.ObjectId()) } }), audit, scope)).rejects.toMatchObject({ code: "PAYROLL_POLICY_NOT_FOUND" });
    expect(await Employee.exists({ employeeCode: "INVALID-POLICY-STAFF" })).toBeNull();
    expect(created.employee).not.toHaveProperty("compensation");
  });
  it("validates policy scope against proposed employee branches and normalizes ObjectId spelling", async () => {
    // Mock only the existing Redis lease transport; employee validation, transaction,
    // compensation/policy reads, rollback and persisted branch checks remain real.
    vi.spyOn(redisService, "acquireReadWriteLease").mockImplementation((scope, mode) => Promise.resolve({ scope, mode, token: "policy-test" }));
    vi.spyOn(redisService, "isReadWriteLeaseValid").mockResolvedValue(true);
    vi.spyOn(redisService, "extendReadWriteLease").mockResolvedValue(true);
    vi.spyOn(redisService, "releaseReadWriteLease").mockResolvedValue(true);
    await Branch.create({ _id: branchId, name: "Assigned Branch", code: "ASSIGNED-BRANCH" });
    const other = await Branch.create({ name: "Other Branch", code: "OTHER-BRANCH" });
    const policy = await createNamedPolicy({ name: "Branch Plan", allBranches: false, branchIds: [String(branchId)], rules: { ...INITIAL_POLICY, enabled: true } }, audit);
    const stored = await assign(employeeId, String(policy.policyId).toUpperCase());
    expect(stored.policyId).toBe(String(policy.policyId));
    await expect(employeeService.update(String(employeeId), { branchIds: [String(other._id)] }, audit, { allBranches: true, branchIds: [], permissions: ["manage_staff", "manage_compensation"] })).rejects.toMatchObject({ code: "PAYROLL_POLICY_SCOPE_FORBIDDEN" });
    expect((await Employee.findById(employeeId))?.branchIds.map(String)).toEqual([String(branchId)]);
  });

  it("preserves new-joiner eligibility and explicit allowance under a named policy", async () => {
    const policy = await named("Joiner");
    await joining();
    await assign(employeeId, String(policy.policyId), 4500000, "2026-12-28", 1000000);
    await attendance("2026-12-02");
    const summary = await recalculatePayroll(String(employeeId), "2026-12");
    expect(summary.totals).toMatchObject({ basicMonthlyMinor: 580645, allowanceMinor: 1000000, adjustedSalaryMinor: 1580645, totalDeductionMinor: 0, review: [] });
    expect(summary.earningsSnapshot?.contractualRates[0]).toMatchObject({ policyId: String(policy.policyId), policyVersion: 1, allowanceSource: "employee" });
  });

});
