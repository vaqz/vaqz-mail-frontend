// One budget for every external call a Hotmail request makes: Microsoft fetches and D1 queries
// both count, because Workers Free limits each invocation to 50 of them.

export class MsBudgetExceeded extends Error {}

export class MsBudget {
  constructor(limit, fetchImpl = fetch) {
    this.remaining = limit;
    this.used = 0;
    // Never call fetch with `this` bound to the budget (Workers throws "Illegal invocation").
    this.fetchImpl = (url, init) => fetchImpl(url, init);
  }
  take() {
    if (this.remaining <= 0) throw new MsBudgetExceeded('Subrequest budget exhausted');
    this.remaining--;
    this.used++;
  }
  async fetch(url, init) {
    this.take();
    return this.fetchImpl(url, init);
  }
}

// Wraps the D1 binding so each query (and each db.batch, which D1 counts as one) uses budget.
export function countedDb(db, budget) {
  const wrap = stmt => ({
    _raw: stmt,
    bind: (...params) => wrap(stmt.bind(...params)),
    async run() { budget.take(); return stmt.run(); },
    async first(col) { budget.take(); return col === undefined ? stmt.first() : stmt.first(col); },
    async all() { budget.take(); return stmt.all(); },
  });
  return {
    prepare: sql => wrap(db.prepare(sql)),
    async batch(stmts) {
      if (!stmts.length) return [];
      budget.take();
      return db.batch(stmts.map(s => s._raw));
    },
  };
}
