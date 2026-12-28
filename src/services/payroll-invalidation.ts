import type { ClientSession, Types } from "mongoose";
import { MonthlyPayrollSummary } from "../models/payroll/index.js";
/** Written in the source transaction: conflicts with calculation/finalization of the same draft. */
export async function invalidatePayroll(employeeId: Types.ObjectId | undefined, session: ClientSession) {
  await MonthlyPayrollSummary.updateMany({ ...(employeeId ? { employeeId } : {}), status: "draft" },
    { $inc: { revision: 1 }, $unset: { sourceFingerprint: 1 } }, { session });
}
