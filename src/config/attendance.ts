// Shared by persistence and merged configuration validation. Coordinates have no default.
export const ATTENDANCE_DEFAULTS = Object.freeze({
  radiusMeters: 100,
  maximumAccuracyMeters: 50,
  maxApprovedDevices: 2,
  earlyCheckInMinutes: 60,
  checkoutGraceMinutes: 10,
  overtimeAfterMinutes: 15,
});
