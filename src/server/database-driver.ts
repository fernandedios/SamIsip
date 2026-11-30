import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPool as createMysqlPool, type Pool as MysqlPool, type PoolConnection as MysqlConnection, type ResultSetHeader } from "mysql2/promise";
import { Pool as PostgresPool, type PoolClient as PostgresConnection } from "pg";

export type DatabaseClient = "sqlite" | "postgres" | "mysql";
export type SqlValue = string | number | bigint | Buffer | null;

export interface DatabaseConfig {
  client: DatabaseClient;
  path?: string;
  url?: string;
}

export interface RunResult {
  changes: number;
}

export interface SqlConnection {
  readonly client: DatabaseClient;
  exec(sql: string): Promise<void>;
  query(sql: string, params?: SqlValue[]): Promise<Record<string, unknown>[]>;
  run(sql: string, params?: SqlValue[]): Promise<RunResult>;
  insert(sql: string, params?: SqlValue[]): Promise<number>;
}

export interface SqlDatabase extends SqlConnection {
  transaction<T>(callback: (connection: SqlConnection) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const databaseConfigFromEnv = (env: NodeJS.ProcessEnv = process.env): DatabaseConfig => {
  const rawClient = (env.DATABASE_CLIENT ?? "sqlite").trim().toLowerCase();
  if (rawClient !== "sqlite" && rawClient !== "postgres" && rawClient !== "mysql") {
    throw new Error("DATABASE_CLIENT must be sqlite, postgres, or mysql.");
  }
  if (rawClient === "sqlite") {
    return { client: "sqlite", path: env.DATABASE_PATH?.trim() || "data/samisip.sqlite" };
  }
  const url = env.DATABASE_URL?.trim();
  if (!url) throw new Error(`DATABASE_URL is required when DATABASE_CLIENT=${rawClient}.`);
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new Error("DATABASE_URL must be a valid database connection URL.");
  }
  const valid = rawClient === "postgres"
    ? protocol === "postgres:" || protocol === "postgresql:"
    : protocol === "mysql:";
  if (!valid) throw new Error(`DATABASE_URL does not use the ${rawClient} protocol.`);
  return { client: rawClient, url };
};

export const openSqlDatabase = async (config: DatabaseConfig): Promise<SqlDatabase> => {
  if (config.client === "sqlite") return new SqliteDatabase(config.path ?? "data/samisip.sqlite");
  if (!config.url) throw new Error(`A connection URL is required for ${config.client}.`);
  if (config.client === "postgres") {
    const database = new PostgresDatabase(config.url);
    await database.verify();
    return database;
  }
  const database = new MysqlDatabase(config.url);
  await database.verify();
  return database;
};

class SqliteConnection implements SqlConnection {
  readonly client = "sqlite" as const;

  constructor(protected readonly database: DatabaseSync) {}

  async exec(sql: string): Promise<void> {
    this.database.exec(sql);
  }

  async query(sql: string, params: SqlValue[] = []): Promise<Record<string, unknown>[]> {
    return this.database.prepare(sql).all(...params) as Record<string, unknown>[];
  }

  async run(sql: string, params: SqlValue[] = []): Promise<RunResult> {
    const result = this.database.prepare(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  async insert(sql: string, params: SqlValue[] = []): Promise<number> {
    const result = this.database.prepare(sql).run(...params);
    return Number(result.lastInsertRowid);
  }
}

class SqliteDatabase extends SqliteConnection implements SqlDatabase {
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const database = new DatabaseSync(path);
    super(database);
    database.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  }

  async transaction<T>(callback: (connection: SqlConnection) => Promise<T>): Promise<T> {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = await callback(this);
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  async close(): Promise<void> {
    this.database.close();
  }
}

const postgresSql = (sql: string): string => {
  let index = 0;
  return sql.replaceAll("?", () => `$${++index}`);
};

class PostgresClientConnection implements SqlConnection {
  readonly client = "postgres" as const;

  constructor(protected readonly connection: PostgresPool | PostgresConnection) {}

  async exec(sql: string): Promise<void> {
    await this.connection.query(sql);
  }

  async query(sql: string, params: SqlValue[] = []): Promise<Record<string, unknown>[]> {
    const result = await this.connection.query(postgresSql(sql), params);
    return result.rows as Record<string, unknown>[];
  }

  async run(sql: string, params: SqlValue[] = []): Promise<RunResult> {
    const result = await this.connection.query(postgresSql(sql), params);
    return { changes: result.rowCount ?? 0 };
  }

  async insert(sql: string, params: SqlValue[] = []): Promise<number> {
    const rows = await this.query(`${sql} RETURNING id`, params);
    if (!rows[0]) throw new Error("Database insert did not return an id.");
    return Number(rows[0].id);
  }
}

class PostgresDatabase extends PostgresClientConnection implements SqlDatabase {
  private readonly pool: PostgresPool;

  constructor(url: string) {
    const pool = new PostgresPool({ connectionString: url });
    super(pool);
    this.pool = pool;
  }

  async verify(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async transaction<T>(callback: (connection: SqlConnection) => Promise<T>): Promise<T> {
    const connection = await this.pool.connect();
    try {
      await connection.query("BEGIN");
      const result = await callback(new PostgresClientConnection(connection));
      await connection.query("COMMIT");
      return result;
    } catch (error) {
      await connection.query("ROLLBACK");
      throw error;
    } finally {
      connection.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

class MysqlClientConnection implements SqlConnection {
  readonly client = "mysql" as const;

  constructor(protected readonly connection: MysqlPool | MysqlConnection) {}

  async exec(sql: string): Promise<void> {
    await this.connection.query(sql);
  }

  async query(sql: string, params: SqlValue[] = []): Promise<Record<string, unknown>[]> {
    const [rows] = await this.connection.execute(sql, params);
    return rows as Record<string, unknown>[];
  }

  async run(sql: string, params: SqlValue[] = []): Promise<RunResult> {
    const [result] = await this.connection.execute<ResultSetHeader>(sql, params);
    return { changes: result.affectedRows };
  }

  async insert(sql: string, params: SqlValue[] = []): Promise<number> {
    const [result] = await this.connection.execute<ResultSetHeader>(sql, params);
    return result.insertId;
  }
}

class MysqlDatabase extends MysqlClientConnection implements SqlDatabase {
  private readonly pool: MysqlPool;

  constructor(url: string) {
    const pool = createMysqlPool(url);
    super(pool);
    this.pool = pool;
  }

  async verify(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async transaction<T>(callback: (connection: SqlConnection) => Promise<T>): Promise<T> {
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await callback(new MysqlClientConnection(connection));
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
