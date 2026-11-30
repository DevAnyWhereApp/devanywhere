// errors.js — one error type, carrying a machine-readable code and a sentence a
// user can act on.
//
// Why this is not just `throw new Error(...)`: the host surfaces failures in a
// GUI, where there is nowhere to paste a stack trace. "spawnSync npm ENOENT" is
// a defect — it tells the user nothing and tells us nothing, because it names an
// implementation detail that should never have been reachable. Every error that
// can reach a user therefore carries a `code` (for logs and issue reports) and a
// `hint` written for the person, not the developer.

export class InstallError extends Error {
  constructor({ code, message, hint, cause }) {
    super(message, cause ? { cause } : undefined);
    this.name = 'InstallError';
    this.code = code;
    this.hint = hint;
  }

  /** The shape the manager prints as its last stdout line. */
  toFact() {
    return { ok: false, error: { code: this.code, message: this.message, hint: this.hint } };
  }
}

/** Anything thrown that is not already an InstallError still has to be reportable. */
export function asInstallError(error, fallbackCode = 'UNEXPECTED') {
  if (error instanceof InstallError) return error;
  return new InstallError({
    code: fallbackCode,
    message: String(error?.message ?? error).slice(0, 400),
    hint: 'This is unexpected. Please report it with the code shown above.',
    cause: error,
  });
}
