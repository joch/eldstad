import { readFile, readdir } from "node:fs/promises";
import type { Pool } from "pg";

export async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  const directory = new URL("../migrations/", import.meta.url);
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(45081, 1)");
    await client.query("create table if not exists eldstad_migrations (name text primary key, applied_at timestamptz not null default now())");
    const applied = new Set((await client.query<{ name: string }>("select name from eldstad_migrations")).rows.map((row) => row.name));
    const files = (await readdir(directory)).filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    if (files.length === 0) throw new Error("Eldstad migrations are missing.");
    for (const file of files) {
      if (applied.has(file)) continue;
      await client.query(await readFile(new URL(file, directory), "utf8"));
      await client.query("insert into eldstad_migrations (name) values ($1)", [file]);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
