export type ValidationIssue = { field: string; code: string };

export class ApiError extends Error {
  readonly detail: string;
  readonly status: number;
  readonly errors?: readonly ValidationIssue[];

  constructor(
    detail: string,
    status: number,
    errors?: readonly ValidationIssue[],
  ) {
    super(detail);
    this.detail = detail;
    this.status = status;
    this.errors = errors;
  }
}
