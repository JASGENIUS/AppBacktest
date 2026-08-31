/**
 * Trailhead — a settings page that WORKS and still looks broken.
 *
 * The third example app exists to make one point the other two cannot: a run
 * can pass every functional check and the screen can still be unusable. The
 * save flow here is correct — the name really is stored, the confirmation is
 * true — and the page has five real layout defects around it.
 *
 * That is the case scripted tests miss entirely. Nobody writes an assertion
 * for "the total does not sit on top of the shipping note", so nobody catches
 * it until a user does.
 *
 * FIXED=1 serves the repaired stylesheet, so the visual findings disappear
 * while every functional check stays green — which is how you tell a layout
 * fix from a functional one.
 */

const express = require("express");
const path = require("node:path");

const FIXED = process.env.FIXED === "1";
const PORT = Number(process.env.PORT || 4175);

function pristineState() {
  return { displayName: "Sam Rivera", plan: "Team" };
}

function createApp({ fixed = FIXED } = {}) {
  const app = express();
  let state = pristineState();

  app.use(express.json({ limit: "2mb" }));
  app.use(express.static(path.join(__dirname, "public")));

  // The only difference between the two builds is a stylesheet.
  app.get("/layout.css", (_req, res) => {
    res.type("css").sendFile(path.join(__dirname, "public", fixed ? "fixed.css" : "broken.css"));
  });

  app.get("/api/profile", (_req, res) => res.json(state));

  app.post("/api/profile", (req, res) => {
    const name = String(req.body?.displayName ?? "").trim();
    if (!name) return res.status(400).json({ ok: false, error: "name required" });
    state = { ...state, displayName: name };
    res.json({ ok: true, displayName: state.displayName });
  });

  app.post("/api/reset", (_req, res) => {
    state = pristineState();
    res.json({ ok: true });
  });

  return app;
}

if (require.main === module) {
  createApp().listen(PORT, () => {
    console.log(`Trailhead settings on http://localhost:${PORT}  (FIXED=${FIXED ? "1" : "0"})`);
  });
}

module.exports = { createApp };
