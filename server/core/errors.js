/**
 * An error whose message is safe to show to the end user.
 * Throw it from socket handlers / HTTP routes; the core turns it into
 * `{ ok: false, error: message }` (socket ack) or an HTTP 4xx JSON body.
 * Any other error is logged and reported as a generic "Internal error".
 */
export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'UserError';
    this.status = status;
  }
}

export const forbidden = (msg = 'Only the GM can do that') => new UserError(msg, 403);
export const notFound = (msg = 'Not found') => new UserError(msg, 404);
