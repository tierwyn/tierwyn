export class SuperError extends Error {
  name = 'SuperError';
  constructor(
    public code: string,
    message?: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}
