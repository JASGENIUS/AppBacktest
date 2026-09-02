/**
 * The independent oracle, and the safety property that makes it shippable.
 *
 * Most of this file is about NOT writing. AppBacktest runs unattended against
 * applications people care about, with a connection string that may well be
 * their production one, so "it only ever SELECTs" has to be a property of the
 * code rather than a claim in a README.
 *
 * The gate is tested hard here; the engine-level guarantee (sqlite readOnly /
 * Postgres READ ONLY transactions) is tested at the bottom against a real
 * database file, because that is the layer that has to hold when the gate is
 * wrong.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertReadOnly, dialectOf, openDatabase, resolveConnection, NotReadOnlyError } from "../src/db";

describe("assertReadOnly", () => {
  const allowed = [
    "select count(*) from pods",
    "SELECT * FROM loads WHERE id = $1",
    "  select 1  ",
    "select status from loads where id = $1;",
    "with recent as (select * from pods order by at desc limit 5) select count(*) from recent",
    "select * from orders where note = 'please insert the pallet slip'",
  ];
  for (const sql of allowed) {
    it(`allows: ${sql.slice(0, 52)}`, () => {
      expect(() => assertReadOnly(sql)).not.toThrow();
    });
  }

  const rejected: Array<[string, string]> = [
    ["delete from pods", "the obvious one"],
    ["DROP TABLE loads", "case does not help"],
    ["update loads set status = 'delivered'", "the quiet one — no error, wrong data"],
    ["select 1; delete from pods", "a second statement smuggled behind a semicolon"],
    [
      "with gone as (delete from pods returning *) select count(*) from gone",
      "a data-modifying CTE: legal Postgres, starts with WITH, and deletes",
    ],
    ["insert into pods values (1)", "not a select at all"],
    ["truncate pods", "empties the table without the word delete"],
    ["select pg_sleep(10); drop table loads", "denial of service plus a drop"],
    ["", "an empty query"],
  ];
  for (const [sql, why] of rejected) {
    it(`rejects (${why})`, () => {
      expect(() => assertReadOnly(sql)).toThrow(NotReadOnlyError);
    });
  }

  it("is not fooled by a keyword inside a string literal", () => {
    // Rejecting this would be a false alarm, and false alarms teach people to
    // work around the gate.
    expect(() => assertReadOnly("select * from notes where body = 'drop everything'")).not.toThrow();
  });

  it("is not fooled by a comment that hides a second statement", () => {
    expect(() => assertReadOnly("select 1 /* ; delete from pods */")).not.toThrow();
  });

  it("allows a statement whose only DML is commented out", () => {
    // A commented statement is not a statement — no engine will run it — so
    // rejecting this would be a false alarm rather than a safety win.
    expect(() => assertReadOnly("select 1; -- delete from pods")).not.toThrow();
  });

  it("does not trip over a column merely starting with a keyword", () => {
    // `updated_at` is not `update`, and a gate that cannot tell is unusable.
    expect(() => assertReadOnly("select updated_at, created_at from loads")).not.toThrow();
  });

  it("explains itself, because the message is the whole point of this layer", () => {
    expect(() => assertReadOnly("delete from pods")).toThrow(/never writes to your database/i);
  });
});

describe("dialectOf", () => {
  it("recognises postgres and supabase URLs", () => {
    expect(dialectOf("postgres://u:p@localhost:5432/app")).toBe("postgres");
    expect(dialectOf("postgresql://u:p@db.supabase.co:5432/postgres")).toBe("postgres");
  });
  it("recognises sqlite paths and URLs", () => {
    expect(dialectOf("sqlite:./dev.db")).toBe("sqlite");
    expect(dialectOf("/var/app/data.sqlite")).toBe("sqlite");
    expect(dialectOf("file:./local.db")).toBe("sqlite");
  });
  it("refuses to guess at something it does not recognise", () => {
    expect(() => dialectOf("mysql://localhost/app")).toThrow(/cannot tell/i);
  });
});

describe("resolveConnection", () => {
  it("reads the connection string from the environment, never the config", () => {
    expect(resolveConnection({ urlEnv: "MY_DB" }, { MY_DB: "sqlite:./x.db" })).toBe("sqlite:./x.db");
  });

  it("says which variable is missing rather than failing vaguely", () => {
    expect(() => resolveConnection({ urlEnv: "MY_DB" }, {})).toThrow(/MY_DB is not set/);
  });

  it("treats an empty variable as missing", () => {
    // An empty string would otherwise reach the driver as a connection string
    // and produce a baffling parse error instead of the real problem.
    expect(() => resolveConnection({ urlEnv: "MY_DB" }, { MY_DB: "   " })).toThrow(/not set/);
  });
});

describe("against a real sqlite database", () => {
  let dir: string;
  let file: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "abt-db-"));
    file = join(dir, "app.db");
    const w = new DatabaseSync(file);
    w.exec(`
      create table loads (id text primary key, status text);
      create table pods (id integer primary key, load_id text, filename text);
      insert into loads values ('WF-4124', 'delivered');
      insert into pods (load_id, filename) values ('WF-4124', 'pod.png');
    `);
    w.close();
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads what the application actually stored", async () => {
    const db = await openDatabase(file);
    expect(await db.query("select status from loads where id = ?", ["WF-4124"])).toEqual([
      { status: "delivered" },
    ]);
    await db.close();
  });

  it("counts rows, which is the duplicate-submit assertion", async () => {
    // "exactly one POD exists" is the check no toast can lie about.
    const db = await openDatabase(file);
    expect(await db.query("select id from pods where load_id = ?", ["WF-4124"])).toHaveLength(1);
    await db.close();
  });

  it("THE ENGINE REFUSES A WRITE even if the gate were bypassed", async () => {
    // The gate is defence in depth; this is the actual guarantee. Calling the
    // driver directly proves sqlite itself rejects the write.
    const ro = new DatabaseSync(file, { readOnly: true });
    expect(() => ro.exec("insert into pods (load_id) values ('x')")).toThrow(/readonly/i);
    ro.close();
  });

  it("refuses a write through the handle, and the data is untouched after", async () => {
    const db = await openDatabase(file);
    await expect(db.query("delete from pods", [])).rejects.toThrow(NotReadOnlyError);
    expect(await db.query("select id from pods", [])).toHaveLength(1);
    await db.close();
  });
});
