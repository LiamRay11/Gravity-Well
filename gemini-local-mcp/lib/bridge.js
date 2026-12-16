// Bridge task queue access (state.db) via node:sqlite.
// Mirrors the old flow: ACP prompt -> enqueue task -> envelope -> model claims
// via t3_* tools -> final_response is the authoritative answer.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

function dbPath() {
  return (
    process.env.GLMCP_BRIDGE_DB ||
    path.join(os.homedir(), ".t3", "tools", "gemini-task-bridge", "state.db")
  );
}

function openDb() {
  if (!fs.existsSync(dbPath())) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    return null;
  }
  const db = new DatabaseSync(dbPath());
  db.exec("PRAGMA busy_timeout = 4000");
  return db;
}

function enqueueTask({ sessionId, cwd, prompt, modelId, profile }) {
  const db = openDb();
  if (!db) return null;
  try {
    const taskId = "task_" + crypto.randomBytes(6).toString("hex");
    const now = Date.now() / 1000;
    db.prepare(
      `insert or ignore into sessions(session_id, cwd, model_id, profile, created_at, updated_at)
       values(?,?,?,?,?,?)`,
    ).run(sessionId, cwd || process.cwd(), modelId || "gemini-neon", profile || "goal-verified", now, now);
    db.prepare(
      `insert into tasks(task_id, session_id, cwd, model_id, profile, source, priority,
                         prompt, context_json, status, cancel_requested, created_at, updated_at)
       values(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      taskId,
      sessionId,
      cwd || process.cwd(),
      modelId || "gemini-neon",
      profile || "goal-verified",
      "t3-acp",
      0,
      prompt,
      JSON.stringify({ goal: true }),
      "queued",
      0,
      now,
      now,
    );
    db.prepare(
      `insert into task_events(task_id, session_id, event_type, payload_json, created_at)
       values(?,?,?,?,?)`,
    ).run(
      taskId,
      sessionId,
      "status",
      JSON.stringify({ status: "queued", message: "Queued for Gemini Task Mode worker" }),
      now,
    );
    return taskId;
  } finally {
    db.close();
  }
}

function getTask(taskId) {
  const db = openDb();
  if (!db) return null;
  try {
    const row = db.prepare("select status, final_response, summary, error from tasks where task_id = ?").get(taskId);
    return row || null;
  } finally {
    db.close();
  }
}

function cancelTask(taskId, reason = "Cancelled by T3 Code") {
  const db = openDb();
  if (!db) return;
  try {
    const now = Date.now() / 1000;
    db.prepare(
      "update tasks set status='cancelled', cancel_requested=1, error=?, updated_at=?, completed_at=? where task_id=? and status in ('queued','running')",
    ).run(reason, now, now, taskId);
  } catch {} finally {
    db.close();
  }
}

function getTaskEvents(taskId, limit = 25) {
  const db = openDb();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        "select event_type, payload_json from task_events where task_id = ? order by event_id desc limit ?",
      )
      .all(taskId, limit)
      .reverse();
    return rows.map((r) => {
      let p = {};
      try { p = JSON.parse(r.payload_json || "{}"); } catch {}
      const detail =
        p.title || p.text || p.message || p.status || p.summary || p.error || "";
      return `${r.event_type}: ${String(detail).slice(0, 160)}`;
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function failTask(taskId, error) {
  const db = openDb();
  if (!db) return;
  try {
    const now = Date.now() / 1000;
    const row = db.prepare("select session_id from tasks where task_id = ?").get(taskId);
    db.prepare(
      "update tasks set status='failed', error=?, updated_at=?, completed_at=? where task_id=? and status in ('queued','running')",
    ).run(error, now, now, taskId);
    if (row) {
      db.prepare(
        "insert into task_events(task_id, session_id, event_type, payload_json, created_at) values(?,?,?,?,?)",
      ).run(taskId, row.session_id, "failed", JSON.stringify({ error }), now);
    }
  } catch {} finally {
    db.close();
  }
}

function reopenTask(taskId, reason = "Follow-up requested by Hydrogen") {
  const db = openDb();
  if (!db) return false;
  try {
    const now = Date.now() / 1000;
    const row = db.prepare("select session_id from tasks where task_id = ?").get(taskId);
    if (!row) return false;
    db.prepare(
      "update tasks set status='running', final_response=null, summary=null, error=null, completed_at=null, updated_at=? where task_id=?",
    ).run(now, taskId);
    db.prepare(
      "insert into task_events(task_id, session_id, event_type, payload_json, created_at) values(?,?,?,?,?)",
    ).run(taskId, row.session_id, "status", JSON.stringify({ status: "running", message: reason }), now);
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

function completeTask(taskId, finalResponse, summary = "") {
  const db = openDb();
  if (!db) return false;
  try {
    const now = Date.now() / 1000;
    const row = db.prepare("select session_id from tasks where task_id = ?").get(taskId);
    if (!row) return false;
    db.prepare(
      "update tasks set status='completed', final_response=?, summary=?, error=null, updated_at=?, completed_at=? where task_id=?",
    ).run(finalResponse, summary || null, now, now, taskId);
    db.prepare(
      "insert into task_events(task_id, session_id, event_type, payload_json, created_at) values(?,?,?,?,?)",
    ).run(taskId, row.session_id, "completed", JSON.stringify({ summary: summary || "Completed" }), now);
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

module.exports = { dbPath, enqueueTask, getTask, getTaskEvents, failTask, cancelTask, reopenTask, completeTask };
