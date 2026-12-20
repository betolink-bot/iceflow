/** Typed errors for the remote COG reader. */

export type CogErrorCode =
  | 'http'
  | 'network'
  | 'timeout'
  | 'range-unsupported'
  | 'not-a-cog'
  | 'decode'
  | 'aborted';

export class CogError extends Error {
  readonly code: CogErrorCode;
  readonly url: string;
  readonly status?: number;

  constructor(code: CogErrorCode, message: string, url: string, status?: number) {
    super(message);
    this.name = 'CogError';
    this.code = code;
    this.url = url;
    this.status = status;
  }
}

export function isCogError(err: unknown): err is CogError {
  return err instanceof CogError;
}
