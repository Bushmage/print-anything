/** An error whose message is written for the person printing, not for a developer. */
export class PlainError extends Error {
  constructor(message, code = 'failed', options) {
    super(message, options);
    this.code = code;
  }
}
