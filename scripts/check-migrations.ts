/** 用真实 Wrangler + 本地 D1 验证初始化与结构检查，不连接线上数据库。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepareDatabase } from "./migrations.ts";

const root = await mkdtemp(join(tmpdir(), "mailflare-schema-test-"));
const initial = await readFile("migrations/0001_init.sql", "utf8");
const withoutOtp = initial.replace(/,\n  otp_code\s+TEXT\n/, "\n");
assert.notEqual(withoutOtp, initial, "缺列 fixture 不应包含 otp_code");

try {
  for (const scenario of ["fresh", "missing-column", "default-null", "incomplete", "wrong-type", "wrong-default", "missing-index"] as const) {
    const configPath = join(root, `${scenario}.toml`);
    const persistTo = join(root, scenario);
    await writeFile(configPath, `name = "schema-test"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "mailflare"\ndatabase_id = "00000000-0000-0000-0000-000000000001"\nmigrations_dir = ${JSON.stringify(resolve("migrations"))}\n`);
    const query = (sql: string): Array<Record<string, unknown>> => {
      const sqlPath = join(root, "query.sql");
      writeFileSync(sqlPath, sql);
      const response = spawnSync("bun", ["x", "wrangler", "d1", "execute", "DB", "--config", configPath, "--local", "--persist-to", persistTo, "--file", sqlPath, "--json"], { encoding: "utf8" });
      assert.equal(response.status, 0, response.stderr || response.stdout);
      const results = JSON.parse(response.stdout) as Array<{ success: boolean; results: Array<Record<string, unknown>> }>;
      assert(results.every(result => result.success));
      return results.at(-1)!.results;
    };
    const options = { configPath, persistTo, local: true };

    if (scenario === "fresh") {
      await assert.rejects(prepareDatabase({ ...options, readOnly: true }), /数据库尚未初始化/);
      assert.deepEqual(query("SELECT name FROM sqlite_master WHERE name = 'emails'"), []);
      await prepareDatabase(options);
      assert(query("PRAGMA table_info(emails)").some(column => column["name"] === "otp_code"));
      query("INSERT INTO emails (id, subject, otp_code) VALUES ('kept', 'Verification code: 0042', '0042');");
      const ledger = query("SELECT * FROM d1_migrations ORDER BY id");
      const rows = query("SELECT * FROM emails");
      await prepareDatabase(options);
      assert.deepEqual(query("SELECT * FROM d1_migrations ORDER BY id"), ledger);
      assert.deepEqual(query("SELECT * FROM emails"), rows);
      assert.deepEqual(ledger.map(row => row["name"]), ["0001_init.sql"]);
    } else if (scenario === "missing-column") {
      query(withoutOtp);
      await assert.rejects(prepareDatabase(options), /emails\.otp_code/);
    } else if (scenario === "default-null") {
      query(withoutOtp);
      query("ALTER TABLE emails ADD COLUMN otp_code TEXT DEFAULT (NULL);");
      await prepareDatabase(options);
    } else if (scenario === "incomplete") {
      query(initial);
      query("DROP TABLE inbound_jobs;");
      await assert.rejects(prepareDatabase(options), /inbound_jobs/);
    } else if (scenario === "wrong-type") {
      query(withoutOtp);
      query("ALTER TABLE emails ADD COLUMN otp_code INTEGER;");
      await assert.rejects(prepareDatabase(options), /otp_code 必须为可空 TEXT/);
    } else if (scenario === "wrong-default") {
      query(withoutOtp);
      query("ALTER TABLE emails ADD COLUMN otp_code TEXT DEFAULT 'NULL';");
      await assert.rejects(prepareDatabase(options), /otp_code 必须为可空 TEXT/);
    } else {
      query(initial);
      query("DROP INDEX idx_emails_message_recipient;");
      await assert.rejects(prepareDatabase(options), /idx_emails_message_recipient/);
    }
    console.log(`通过：${scenario}`);
  }
  assert.equal(await readFile("migrations/0001_init.sql", "utf8"), initial, "部署不能改写初始化 SQL");
} finally {
  await rm(root, { recursive: true, force: true });
}
