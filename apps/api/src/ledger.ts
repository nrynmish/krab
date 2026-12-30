// The database side of R2 usage: limits, errors and transactions. What to count
// is decided in quota.ts.
import postgres from "postgres";

// Decimal gigabytes, the smaller reading of Cloudflare's "GB".
export const LIMITS = {
  storage: { warning: 7_000_000_000, hard: 8_000_000_000 },
  classA: { warning: 700_000, hard: 800_000 },
  classB: { warning: 7_000_000, hard: 8_000_000 },
} as const;
export type Resource = keyof typeof LIMITS;
export type Limits = Record<Resource, { warning: number; hard: number }>;
/** Whoever is not a person of the workspace. */
export const SYSTEM = "system";

/**
 * R2 must not be used now. 507 means that a limit was reached or an
 * administrator stopped it. 503 means that usage could not be checked, so
 * trying again may help. Nothing was sent to R2.
 */
export class QuotaError extends Error {
  constructor(
    message: string,
    readonly statusCode: 503 | 507,
    readonly resource?: Resource | "held",
  ) {
    super(message);
  }
}

export type Sql = postgres.TransactionSql<{ bigint: number }>;
export type State = {
  stored_bytes: number;
  reserved_bytes: number;
  held: boolean;
  inventoried: Date | null;
  compared: Date | null;
};
export type Ledger = {
  limits: Limits;
  now(): Date;
  /** Transactions since the start, to notice use without asking the database. */
  readonly calls: number;
  /**
   * Run statements in one transaction. A failure to do so becomes a QuotaError
   * with status 503. The outcome is then open: the transaction may have been
   * committed. A QuotaError thrown inside rolls back and is passed on.
   */
  tx<T>(run: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

/** First day of the UTC month, as PostgreSQL's date. */
export const monthOf = (at: Date) => at.toISOString().slice(0, 7) + "-01";

/** Wait for all other changes of usage. Take this lock before any other. */
export async function lock(sql: Sql) {
  // Sent at once, so that it comes before statements that are sent with it.
  const [state] = await sql<
    State[]
  >`SELECT * FROM r2_state FOR UPDATE`.execute();
  return state;
}

type Options = {
  limits?: Limits;
  now?: () => Date;
  /** Milliseconds for one transaction. */
  limit?: number;
  /** For failures to reach the database. Never contains usage data. */
  onError?: (error: unknown) => void;
};
export function ledger(
  url: string,
  {
    limits = LIMITS,
    now = () => new Date(),
    limit = 5000,
    onError = () => {},
  }: Options = {},
): Ledger {
  const connect = () =>
    postgres(url, {
      max: 4,
      // Transaction poolers cannot keep prepared statements.
      prepare: false,
      onnotice: () => {},
      // Counts and bytes stay far below 2^53.
      types: {
        bigint: {
          to: 20,
          from: [20],
          parse: Number,
          serialize: String,
        },
      },
    });
  let client = connect(),
    calls = 0;
  return {
    limits,
    now,
    get calls() {
      return calls;
    },
    async tx(run) {
      calls++;
      const current = client;
      let timer: ReturnType<typeof setTimeout>;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // The connection may be dead without knowing it. Start again.
          if (client === current) {
            client = connect();
            void current.end({ timeout: 1 }).catch(() => {});
          }
          reject(Error("Usage database timed out"));
        }, limit + 500);
      });
      try {
        const work = current.begin(async (sql) => {
          // The server gives up first, so that no lock outlives the caller.
          // Compiling these small statements would take longer than they do.
          await sql.unsafe(
            `SET LOCAL statement_timeout=${limit}; SET LOCAL lock_timeout=${limit}; SET LOCAL idle_in_transaction_session_timeout=${limit}; SET LOCAL jit=off`,
          );
          return run(sql as unknown as Sql);
        });
        return (await Promise.race([work, expired])) as Awaited<
          ReturnType<typeof run>
        >;
      } catch (error) {
        if (error instanceof QuotaError) throw error;
        onError(error);
        throw new QuotaError(
          "File storage is unavailable because its usage cannot be checked. Try again soon.",
          503,
        );
      } finally {
        clearTimeout(timer!);
      }
    },
    close: () => client.end({ timeout: 5 }),
  };
}
