export class SuperError extends Error {
  name = 'SuperError';
  constructor(
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}
