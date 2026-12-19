/** API にそのまま返せる固定文だけを使う。git の stderr は含めない。 */
export class GitRequestError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}
