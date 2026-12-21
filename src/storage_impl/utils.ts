type Query<A extends unknown[], R> = (...args: A) => Promise<R>;

// Bind a storage query to a domain conversion. The storage interface is these bindings:
// core receives domain models and never sees a row type.
export const optional =
  <A extends unknown[], S, D>(query: Query<A, S | undefined>, convert: (row: S) => D): Query<A, D | undefined> =>
  async (...args) => {
    const row = await query(...args);
    return row === undefined ? undefined : convert(row);
  };

export const one =
  <A extends unknown[], S, D>(query: Query<A, S>, convert: (row: S) => D): Query<A, D> =>
  async (...args) =>
    convert(await query(...args));

export const many =
  <A extends unknown[], S, D>(query: Query<A, S[]>, convert: (row: S) => D): Query<A, D[]> =>
  async (...args) =>
    (await query(...args)).map((row) => convert(row));
