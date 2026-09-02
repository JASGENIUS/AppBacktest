/**
 * Field Notes — the app with nothing to ask but the browser.
 *
 * The fifth example exists to demonstrate the one thing an `http` or `db`
 * check cannot do here: there is no API and no database. This server serves
 * a file. Every note the user writes lives in the browser, which is exactly
 * how offline-first field apps are built, and it means the only independent
 * account of what happened is the browser's own storage.
 *
 * The bug is two lines in the wrong order. `persist()` snapshots the list
 * BEFORE the new note joins it, so localStorage is permanently one note
 * behind the screen. Nothing on the page can show that: the note renders, the
 * toast fires, the list is right. It is wrong only after a reload — which is
 * to say, it is wrong for the driver who closes the app at the end of a shift
 * and opens it the next morning.
 *
 * The photo attachment is written to IndexedDB correctly, in both builds. So
 * the failure is the nastiest shape this kind of app has: the attachment
 * survives and the note it belonged to does not.
 *
 * FIXED=1 swaps the two lines.
 */

const http = require("node:http");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const FIXED = process.env.FIXED === "1";
const PORT = Number(process.env.PORT || 4178);

function createServer({ fixed = FIXED } = {}) {
  const html = readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
  // The bug is in the client, so the build flag has to reach the client. The
  // page is otherwise served byte-for-byte identical between the two builds.
  const body = html.replace("__FIXED__", fixed ? "true" : "false");

  return http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(body);
  });
}

if (require.main === module) {
  createServer().listen(PORT, () => {
    console.log(`Field Notes on http://localhost:${PORT}  (FIXED=${FIXED ? "1" : "0"})`);
  });
}

module.exports = { createServer };
