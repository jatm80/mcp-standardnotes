/**
 * Standard Notes rejected the refresh token (expired or revoked). Only a new
 * login fixes it; callers must not retry, since SN rate-limits auth.
 */
export class ReloginRequiredError extends Error {
  constructor() {
    super(
      "Standard Notes session expired: re-login required " +
        "(run `mcp-standardnotes-login`, then restart the server).",
    );
    this.name = "ReloginRequiredError";
  }
}
