/**
 * Only a new login fixes this: Standard Notes rejected the refresh token
 * (expired or revoked), or there is no stored session to resume. Callers must
 * not retry, since SN rate-limits auth.
 */
export class ReloginRequiredError extends Error {
  constructor(
    message = "Standard Notes session expired: re-login required " +
      "(run `mcp-standardnotes-login`, then restart the server).",
  ) {
    super(message);
    this.name = "ReloginRequiredError";
  }
}
