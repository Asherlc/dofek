const WHOOP_UNSUPPORTED_DEVICE_CODE = "NO_SERVICE";
const WHOOP_CONNECT_CANCELLED_CODE = "CONNECT_CANCELLED";

function whoopErrorCode(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error) return error.code;
  return undefined;
}

/** Matches the native WHOOP BLE rejection when no supported strap service is present. */
export function isUnsupportedWhoopDevice(error: unknown): boolean {
  return whoopErrorCode(error) === WHOOP_UNSUPPORTED_DEVICE_CODE;
}

/** Explicit native cancellation is expected after the calling session retires. */
export function isExpectedWhoopConnectError(error: unknown, retiredLifetime: boolean): boolean {
  const code = whoopErrorCode(error);
  return (
    code === WHOOP_UNSUPPORTED_DEVICE_CODE ||
    (retiredLifetime && code === WHOOP_CONNECT_CANCELLED_CODE)
  );
}
