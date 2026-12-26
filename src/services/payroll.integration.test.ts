import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
      AttendanceRecord, BranchAttendanceSettings, Employee, TimeOff, CalendarBlock, EmployeeSchedule, AuditLog, StaffAccess]) await model.collection.deleteMany({});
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
});
