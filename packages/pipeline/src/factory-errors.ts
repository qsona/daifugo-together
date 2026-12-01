/**
 * 工場の無人のコマンド (factory:judge / factory:confirm) のエラー。
 *
 * 出力に出してよいのは、決まった形の「エラーの種類」だけである。管理 API の
 * エラーの本文や、子プロセスの出力、モデルの文章を、エラーの文に入れない
 * (受け入れ条件 2)。
 */
export class FactoryError extends Error {
  readonly kind: string;

  constructor(kind: string) {
    super(kind);
    this.name = 'FactoryError';
    this.kind = FactoryError.safeKind(kind);
  }

  /** 小文字・数字・`-` だけの 1 語にそろえる。形が違えば `unexpected`。 */
  static safeKind(kind: string): string {
    return /^[a-z][a-z0-9-]{0,39}$/u.test(kind) ? kind : 'unexpected';
  }
}

/** 例外を、出力してよいエラーの種類にする。それ以外の情報は捨てる。 */
export function errorKind(error: unknown): string {
  if (error instanceof FactoryError) return error.kind;
  if (error instanceof TypeError && /fetch/iu.test(error.message)) {
    return 'network';
  }
  return 'unexpected';
}
