/**
 * Ledger — the app that lies to its own API.
 *
 * The fourth example exists to demonstrate the one thing an `http` check
 * cannot do. Submitting twice writes TWO order rows, which is the bug. But
 * GET /api/orders serves a de-duplicated view (a real and extremely common
 * caching/serialisation mistake), so the application's own endpoint reports
 * exactly one order and every http check agrees with it.
 *
 * The UI says one order. The API says one order. The DATABASE says two.
 *
 * FIXED=1 makes the write idempotent, and then all three agree.
 */

const express = require("express");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const FIXED = process.env.FIXED === "1";
const PORT = Number(process.env.PORT || 4177);
const DB_PATH = process.env.LEDGER_DB || path.join(__dirname, "ledger.db");

function createApp({ fixed = FIXED, dbPath = DB_PATH } = {}) {
  const app = express();
  const db = new DatabaseSync(dbPath);
  db.exec("create table if not exists orders (id integer primary key, ref text, total text)");
  const reset = () => db.exec("delete from orders");
  // Cleared BEFORE the constraint: a unique index cannot be added to a table
  // that already violates it, and switching builds against one file would
  // otherwise inherit the broken build's duplicate rows.
  reset();

  // The repair is a UNIQUE CONSTRAINT, not a check in application code.
  // Check-then-insert races: two near-simultaneous clicks both read "no such
  // order" before either writes, and both write. Only the database can decide
  // this, because only the database sees both writes.
  if (fixed) db.exec("create unique index if not exists orders_ref on orders(ref)");
  else db.exec("drop index if exists orders_ref");

  app.use(express.json({ limit: "2mb" }));
  app.use(express.static(path.join(__dirname, "public")));

  app.post("/api/orders", (req, res) => {
    const ref = String(req.body?.ref ?? "").trim();
    if (!ref) return res.status(400).json({ ok: false });
    try {
      db.prepare("insert into orders (ref, total) values (?, ?)").run(ref, "148.20");
    } catch (err) {
      // On the fixed build the unique index rejects the second write. The user
      // still sees success, which is correct: their order exists.
      if (!String(err.message).includes("UNIQUE")) throw err;
    }
    res.json({ ok: true, ref });
  });

  // THE LIE. Deduplicating on READ hides a double write from every consumer
  // of this endpoint — including a checker that trusts it.
  app.get("/api/orders", (_req, res) => {
    const rows = db.prepare("select id, ref, total from orders order by id").all();
    const seen = new Set();
    const unique = rows.filter((r) => (seen.has(r.ref) ? false : seen.add(r.ref)));
    res.json(unique);
  });

  app.post("/api/reset", (_req, res) => {
    reset();
    res.json({ ok: true });
  });

  return app;
}

if (require.main === module) {
  createApp().listen(PORT, () => {
    console.log(`Ledger on http://localhost:${PORT}  (FIXED=${FIXED ? "1" : "0"})`);
  });
}

module.exports = { createApp };
