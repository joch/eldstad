export class RequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

export function unavailable(): RequestError {
  return new RequestError(404, "Resource unavailable.");
}
