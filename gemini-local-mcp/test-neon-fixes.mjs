// Targeted verification of Neon + Hypervisor reliability fixes:
// 1. proto.decodeEntries handles wire-1 64-bit IEEE 754 doubles, wire-5 floats, wire-0 null
// 2. ToolHost + McpStdio keep a single persistent local.js child across cd + tool calls and recover on child exit
// 3. AcpServer hypervisor isolates Hydrogen planning/supervision from Neon's conversation (keeping @local-dev-mcp chip) and supports >6 rounds
// 4. AcpServer gemini-neon reprompt distinguishes queued vs running and enforces continuous multi-step execution

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const proto = require("./lib/proto.js");
const Robin = require("./lib/robin.js");
const { ToolHost } = require("./lib/tools.js");
const { AcpServer } = require("./lib/acp.js");
const bridge = require("./lib/bridge.js");
const context = require("./lib/context.js");
const hypervisor = require("./lib/hypervisor.js");

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`PASS  ${name}`);
  passed++;
}

// --- 1. proto.js wire-1 double / wire-5 float / wire-0 null decoding ---
await test("proto.decodeEntries decodes wire-1 doubles, wire-5 floats, and null", () => {
  const dbl = Buffer.alloc(8);
  dbl.writeDoubleLE(401, 0);
  const flt = Buffer.alloc(4);
  flt.writeFloatLE(12.5, 0);
  const entry = (k, valBuf) =>
    proto.fld(1, 2, Buffer.concat([proto.fld(1, 2, Buffer.from(k, "utf8")), proto.fld(2, 2, valBuf)]));
  const encoded = Buffer.concat([
    entry("start_line", proto.fld(2, 1, dbl)),
    entry("ratio", proto.fld(2, 5, flt)),
    entry("empty", proto.fld(1, 0, 0)),
    entry("path", proto.fld(3, 2, Buffer.from("lib/acp.js", "utf8"))),
    entry("flag", proto.fld(4, 0, 1)),
  ]);
  const decoded = proto.decodeEntries(encoded);
  assert.equal(decoded.start_line, 401);
  assert.equal(decoded.ratio, 12.5);
  assert.equal(decoded.empty, null);
  assert.equal(decoded.path, "lib/acp.js");
  assert.equal(decoded.flag, true);
});

// --- 2. ToolHost + McpStdio persistence across cd + crash recovery ---
await test("ToolHost persists local.js child PID and cwd across calls and recovers after child kill", async () => {
  const host = new ToolHost(() => {});
  try {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-persist-"));
    const targetSub = path.join(tmpDir, "sub");
    fs.mkdirSync(targetSub, { recursive: true });
    // Change to repo root first (inside allowed_roots)
    const repoLib = path.resolve("lib");
    await host.executeMcp(JSON.stringify({ ServerName: "local-dev-mcp", ToolName: "cd", Arguments: { path: repoLib } }));
    const client1 = host.clients.get("local-dev-mcp");
    assert.ok(client1 && client1.child, "persistent client should remain alive after cd");
    const pid1 = client1.child.pid;

    const r2 = await host.executeMcp(JSON.stringify({ ServerName: "local-dev-mcp", ToolName: "pwd", Arguments: {} }));
    const client2 = host.clients.get("local-dev-mcp");
    assert.equal(client2.child.pid, pid1, "PID must stay identical across consecutive executeMcp calls");
    assert.ok(r2.toString("utf8").includes(repoLib), "cwd set by cd must persist on next pwd call");

    // Simulate unexpected child crash and verify transparent single-retry recovery
    client2.child.kill();
    await new Promise((r) => setTimeout(r, 150));
    const r3 = await host.executeMcp(JSON.stringify({ ServerName: "local-dev-mcp", ToolName: "pwd", Arguments: {} }));
    assert.ok(r3.toString("utf8").includes("cwd"), "executeMcp must recover after child exit");
    assert.notEqual(host.clients.get("local-dev-mcp").child.pid, pid1, "recovered client should have new PID");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } finally {
    host.closeAll();
  }
});

// --- 3. AcpServer hypervisor full Neon Hypervisor <-> Neon subagent closed-loop cycle ---
await test("AcpServer hypervisor runs full Neon Hypervisor cycle (intake -> prompt Neon -> review -> reopen & reprompt -> done)", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-acp-test-"));
  const calls = [];
  let neonCycles = 0;
  let hydroCalls = 0;
  let reopenCount = 0;

  // Stub bridge in-memory so we do not touch real state.db
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  const origGetEvents = bridge.getTaskEvents;
  const origFail = bridge.failTask;
  const origReopen = bridge.reopenTask;
  const origComplete = bridge.completeTask;
  let fakeTask = null;
  bridge.enqueueTask = (opts) => {
    fakeTask = { task_id: "task_test_hv", status: "queued", prompt: opts.prompt, final_response: "", summary: "", error: null };
    return fakeTask.task_id;
  };
  bridge.getTask = () => fakeTask;
  bridge.getTaskEvents = () => ["status: running"];
  bridge.failTask = (_, reason) => {
    fakeTask.status = "failed";
    fakeTask.error = reason;
  };
  bridge.reopenTask = () => {
    reopenCount++;
    fakeTask.status = "running";
    fakeTask.final_response = null;
    fakeTask.summary = null;
    return true;
  };
  bridge.completeTask = (_, finalResponse, summary) => {
    fakeTask.status = "completed";
    fakeTask.final_response = finalResponse;
    fakeTask.summary = summary;
    return true;
  };

  class MockRobin {
    async chat(prompt, onEvent = {}, opts = {}) {
      calls.push({ prompt, opts: { conversationId: opts.conversationId, modeId: opts.modeId, noChip: opts.noChip } });
      // Neon Hypervisor controller calls (noChip=true, modeId=gemini-neon, modeEnum=3, persistent supervisorConversationId)
      if (opts.noChip) {
        hydroCalls++;
        assert.equal(opts.modeId, "797f3d0293f288ad", "Hypervisor must run on gemini-neon modeId");
        assert.equal(opts.modeEnum, 3, "Hypervisor must run on Neon modeEnum=3");
        if (hydroCalls === 1) {
          assert.equal(opts.conversationId, null, "Hypervisor intake starts its own fresh conversation");
          assert.ok(prompt.includes("WORKSPACE CONTEXT:"), "Hypervisor intake must receive compact workspace context");
          return {
            text:
              "UNDERSTANDING: User wants a multi-step fix and tests verified.\n" +
              "USER_UPDATE: I've read the workspace context and am sending Neon to inspect and fix the bug.\n" +
              "DECISION: delegate\n" +
              "NEON_PROMPT: Inspect the failing module, apply the fix, and run the test suite.",
            conversationId: "c_sup_0001",
            uuid: "U-SUP",
            toolCalls: 0,
            grpcError: null,
          };
        }
        assert.equal(opts.conversationId, "c_sup_0001", "Hypervisor review turns must stay in its own isolated conversation");
        // Cycle 1: Neon stopped mid-task (running) -> reprompt
        if (neonCycles === 1) {
          return {
            text:
              "USER_UPDATE: Neon inspected the files but hasn't edited or run tests yet; sending it back.\n" +
              "DECISION: reprompt\n" +
              "NEON_PROMPT: Apply the actual fix now and run tests.",
            conversationId: "c_sup_0001",
            uuid: "U-SUP",
            toolCalls: 0,
            grpcError: null,
          };
        }
        // Cycle 2: Neon prematurely called t3_complete_task without running tests -> Hypervisor REOPENS & REPROMPTS!
        if (neonCycles === 2) {
          assert.ok(prompt.includes("Bridge task status: completed"), "Hypervisor must inspect Neon's completed result too");
          return {
            text:
              "USER_UPDATE: Neon claimed done but didn't include test output; reopening and prompting Neon to verify.\n" +
              "DECISION: reprompt\n" +
              "NEON_PROMPT: Run the unit tests now and return the exact PASS/FAIL output.",
            conversationId: "c_sup_0001",
            uuid: "U-SUP",
            toolCalls: 0,
            grpcError: null,
          };
        }
        // Cycle 3..7: keep pushing until cycle 8
        if (neonCycles < 8) {
          return {
            text:
              `USER_UPDATE: Cycle ${neonCycles} made progress; prompting Neon for the next verification step.\n` +
              "DECISION: reprompt\n" +
              `NEON_PROMPT: Continue step ${neonCycles + 1}.`,
            conversationId: "c_sup_0001",
            uuid: "U-SUP",
            toolCalls: 0,
            grpcError: null,
          };
        }
        // Cycle 8: verified -> done!
        return {
          text:
            "USER_UPDATE: Neon verified everything with fresh test output — ready to report.\n" +
            "DECISION: done\n" +
            "FINAL_RESPONSE:",
          conversationId: "c_sup_0001",
          uuid: "U-SUP",
          toolCalls: 0,
          grpcError: null,
        };
      }
      // Neon execution cycles
      neonCycles++;
      if (neonCycles === 1) {
        assert.equal(opts.conversationId, null, "Neon cycle 1 on new session must start its own fresh conversation");
        assert.equal(opts.noChip, false, "Neon cycle 1 must preserve @local-dev-mcp mention chip (noChip=false)");
        assert.ok(prompt.includes("Inspect the failing module"), "Neon must receive Hydrogen's crafted prompt");
        fakeTask.status = "running";
        onEvent.toolStart && onEvent.toolStart({ name: "execute_mcp", detail: "read_file" });
        onEvent.tool && onEvent.tool({ name: "execute_mcp", status: "ok", detail: "read_file ok" });
        return { text: "Claimed and inspecting...", conversationId: "c_neon_0001", uuid: "U-NEON", toolCalls: 2, grpcError: null };
      }
      assert.equal(opts.conversationId, "c_neon_0001", "Neon continuations must stay on Neon's own conversationId");
      if (neonCycles === 2) {
        // Prematurely completes without test evidence
        fakeTask.status = "completed";
        fakeTask.final_response = "Applied the edit (did not run tests).";
        fakeTask.summary = "Edited file";
        return { text: "Done editing", conversationId: "c_neon_0001", uuid: "U-NEON", toolCalls: 2, grpcError: null };
      }
      if (neonCycles === 3) {
        assert.ok(prompt.includes("reopened task"), "Cycle 3 prompt must tell Neon that Hydrogen reopened the task");
        assert.ok(prompt.includes("Run the unit tests now"), "Cycle 3 must pass Hydrogen's exact follow-up prompt");
      }
      if (neonCycles >= 8) {
        fakeTask.status = "completed";
        fakeTask.final_response = "Completed after 8 cycles with fresh evidence.";
        fakeTask.summary = "Done in 8 cycles";
      }
      return { text: `Cycle ${neonCycles} progress`, conversationId: "c_neon_0001", uuid: "U-NEON", toolCalls: 3, grpcError: null };
    }
  }

  try {
    const srv = new AcpServer({
      auth: { getToken: async () => "fake-token" },
      Robin: MockRobin,
      dataDir: tmpData,
      log: () => {},
    });
    const out = [];
    srv.out = (obj) => out.push(obj);
    const s = srv.store.create("ses_test_hv", process.cwd());
    srv.store.update(s.sessionId, { modelId: "hypervisor" });

    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Fix multi-step bug and run tests" }] });
    assert.equal(neonCycles, 8, "Hypervisor must cycle Neon past premature completion until Hydrogen says done");
    assert.equal(reopenCount, 1, "Hypervisor must reopen bridge task when Neon finishes prematurely");
    const saved = srv.store.get(s.sessionId);
    assert.equal(saved.conversationId, "c_neon_0001", "Session must persist Neon subagent conversationId");
    assert.equal(saved.supervisorConversationId, "c_sup_0001", "Session must persist Neon Hypervisor's isolated supervisorConversationId");
    assert.ok(saved.contextLedger.length >= 8, "Session must record compact cycle digests in contextLedger");
    const thoughtChunks = out
      .filter((m) => m.method === "session/update" && m.params.update.sessionUpdate === "agent_thought_chunk")
      .map((m) => m.params.update.content.text)
      .join("");
    assert.ok(thoughtChunks.includes("Hypervisor: I've read the workspace context"), "User must see Hypervisor intake update");
    assert.ok(thoughtChunks.includes("reopening and prompting Neon to verify"), "User must see Hypervisor review & reprompt updates");
    const msgChunks = out
      .filter((m) => m.method === "session/update" && m.params.update.sessionUpdate === "agent_message_chunk")
      .map((m) => m.params.update.content.text)
      .join("");
    assert.ok(msgChunks.includes("Completed after 8 cycles"), "Final verified response must be emitted to T3 Code");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    bridge.getTaskEvents = origGetEvents;
    bridge.failTask = origFail;
    bridge.reopenTask = origReopen;
    bridge.completeTask = origComplete;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 4. Robin.buildMessages preserves @local-dev-mcp routing AND full prompt on Round 0 ---
await test("Robin.buildMessages delivers full prompt with @local-dev-mcp prefix in msg#2 (1007) on Round 0", () => {
  const prompt = "T3 SESSION deadbeef\nCLAIM task_1234 and run 6 steps";
  const msgs = Robin.buildMessages(prompt, "11111111-2222-3333-4444-555555555555", null, "797f3d0293f288ad", false);
  assert.ok(msgs.length >= 3, "buildMessages must return at least 3 frames");
  const f1007 = proto.get(proto.parse(msgs[2]), 1007);
  assert.ok(f1007, "msg#2 must contain field 1007");
  const inner1 = proto.get(proto.parse(f1007.payload), 1);
  assert.ok(inner1, "field 1007 must contain subfield 1");
  const msg2Text = inner1.payload.toString("utf8");
  assert.ok(msg2Text.startsWith("@local-dev-mcp "), "Round-0 chip msg#2 must start with '@local-dev-mcp '");
  assert.ok(msg2Text.includes("CLAIM task_1234 and run 6 steps"), "Round-0 chip msg#2 must include the full prompt");

  // Guard against double-prefixing if prompt already starts with @local-dev-mcp
  const msgs2 = Robin.buildMessages("@local-dev-mcp already prefixed", "11111111-2222-3333-4444-555555555555", null, "797f3d0293f288ad", false);
  const text2 = proto.get(proto.parse(proto.get(proto.parse(msgs2[2]), 1007).payload), 1).payload.toString("utf8");
  assert.equal(text2, "@local-dev-mcp already prefixed", "must not double-prefix @local-dev-mcp");

  // noChip=true omits @local-dev-mcp
  const msgs3 = Robin.buildMessages("plain planner prompt", "11111111-2222-3333-4444-555555555555", null, "56fdd199312815e2", true);
  const text3 = proto.get(proto.parse(proto.get(proto.parse(msgs3[2]), 1007).payload), 1).payload.toString("utf8");
  assert.equal(text3, "plain planner prompt", "noChip=true must pass prompt without mention prefix");
});

// --- 5. Direct gemini-neon >5-step loop with premature-stop recovery ---
await test("AcpServer direct gemini-neon recovers from premature stops across >5 tool steps", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-neon-loop-"));
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  const origGetEvents = bridge.getTaskEvents;
  const origFail = bridge.failTask;
  let fakeTask = null;
  bridge.enqueueTask = (opts) => {
    fakeTask = { task_id: "task_test_direct", status: "queued", prompt: opts.prompt, final_response: "", summary: "" };
    return fakeTask.task_id;
  };
  bridge.getTask = () => fakeTask;
  bridge.getTaskEvents = () => [];
  bridge.failTask = (_, reason) => { fakeTask.status = "failed"; fakeTask.error = reason; };

  let rounds = 0;
  let totalToolSteps = 0;
  const seenPrompts = [];
  class MockNeonRobin {
    async chat(prompt, onEvent = {}, opts = {}) {
      rounds++;
      seenPrompts.push(prompt);
      if (rounds === 1) {
        // Simulates stopping early before claiming
        return { text: "Checked pwd.", conversationId: "c_direct_001", uuid: "U-DIR", toolCalls: 1, grpcError: null };
      }
      if (rounds === 2) {
        assert.ok(prompt.includes("NOT been claimed yet"), "Round 2 reprompt must instruct claiming queued task");
        fakeTask.status = "running";
      }
      onEvent.toolStart && onEvent.toolStart({ name: "execute_mcp", detail: `step_${rounds}` });
      totalToolSteps += 2;
      if (rounds >= 7) {
        fakeTask.status = "completed";
        fakeTask.final_response = "Verified after 7 rounds / 12+ tool steps.";
        fakeTask.summary = "Direct multi-step complete";
      }
      return { text: `Completed step ${rounds}`, conversationId: "c_direct_001", uuid: "U-DIR", toolCalls: 2, grpcError: null };
    }
  }

  try {
    const srv = new AcpServer({ auth: { getToken: async () => "fake" }, Robin: MockNeonRobin, dataDir: tmpData, log: () => {} });
    const out = [];
    srv.out = (obj) => out.push(obj);
    const s = srv.store.create("ses_test_direct", process.cwd());
    srv.store.update(s.sessionId, { modelId: "gemini-neon" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Run a 7-step coding fix and verify tests" }] });
    assert.equal(rounds, 7, "Direct Neon loop must recover from premature stops and complete on round 7");
    assert.ok(totalToolSteps >= 12, "Must execute >5 sequential tool steps");
    assert.equal(fakeTask.status, "completed");
    const msg = out
      .filter((m) => m.method === "session/update" && m.params.update.sessionUpdate === "agent_message_chunk")
      .map((m) => m.params.update.content.text)
      .join("");
    assert.ok(msg.includes("Verified after 7 rounds"), "Final response must be emitted to T3 Code");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    bridge.getTaskEvents = origGetEvents;
    bridge.failTask = origFail;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 6. Stall detector breaks repeated zero-tool or identical-action loops cleanly ---
await test("AcpServer stall detector warns and fails cleanly after consecutive stalled rounds", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-stall-"));
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  const origGetEvents = bridge.getTaskEvents;
  const origFail = bridge.failTask;
  let fakeTask = null;
  bridge.enqueueTask = (opts) => {
    fakeTask = { task_id: "task_test_stall", status: "running", prompt: opts.prompt, final_response: "", summary: "", error: "" };
    return fakeTask.task_id;
  };
  bridge.getTask = () => fakeTask;
  bridge.getTaskEvents = () => [];
  bridge.failTask = (_, reason) => { fakeTask.status = "failed"; fakeTask.error = reason; };

  let rounds = 0;
  let sawStallWarning = false;
  class StallingRobin {
    async chat(prompt) {
      rounds++;
      if (prompt.includes("STALL WARNING")) sawStallWarning = true;
      return { text: "What are we working on?", conversationId: "c_stall_001", uuid: "U-STALL", toolCalls: 0, grpcError: null };
    }
  }

  try {
    const srv = new AcpServer({ auth: { getToken: async () => "fake" }, Robin: StallingRobin, dataDir: tmpData, log: () => {}, maxStallRounds: 3 });
    srv.out = () => {};
    const s = srv.store.create("ses_test_stall", process.cwd());
    srv.store.update(s.sessionId, { modelId: "gemini-neon" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Fix bug" }] });
    assert.equal(fakeTask.status, "failed", "Stalled task must transition to failed");
    assert.ok(/stalled/i.test(fakeTask.error), "Failure reason must report stall diagnostics");
    assert.ok(sawStallWarning, "Reprompt must include STALL WARNING before failing");
    assert.equal(rounds, 3, "Must stop after maxStallRounds=3 instead of burning 60 rounds");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    bridge.getTaskEvents = origGetEvents;
    bridge.failTask = origFail;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 7. ToolHost propagates raw.isError in structured toolResult ---
await test("ToolHost.executeMcp propagates MCP isError flag into structured error payload", async () => {
  const host = new ToolHost(() => {});
  host.clients.set("local-dev-mcp", {
    connect: async () => {},
    listTools: async () => [{ name: "failing_tool" }],
    callToolRaw: async () => ({ content: [{ type: "text", text: "boom: file not found" }], isError: true }),
    close: () => {},
  });
  host._serverTools.set("local-dev-mcp", new Set(["failing_tool"]));
  const resBuf = await host.executeMcp(JSON.stringify({ ServerName: "local-dev-mcp", ToolName: "failing_tool", Arguments: {} }));
  const top = proto.parse(resBuf);
  const f3 = proto.get(top, 3);
  assert.ok(f3, "toolResult must include payload field 3");
  const decoded = proto.decodeEntries(f3.payload);
  assert.equal(decoded.isError, true, "isError must be true");
  assert.equal(decoded.error, "boom: file not found", "error text must be populated");
  assert.equal(decoded.output, "boom: file not found", "output text must be preserved");
});

// --- 8. Context snapshot + compact session storage + Hydrogen section parser ---
await test("context.js builds bounded workspace snapshot and compacts bloated session history", () => {
  const snap = context.buildWorkspaceSnapshot(process.cwd(), { maxChars: 1800 });
  assert.ok(snap.includes("cwd:"), "snapshot must include cwd");
  assert.ok(snap.includes("package.json:"), "snapshot must include package.json summary");
  assert.ok(snap.length <= 1850, "snapshot must stay strictly bounded");

  const huge = "x".repeat(50000);
  const sess = context.compactSessionData({
    history: Array.from({ length: 40 }, (_, i) => ({ user: `u${i} ${huge}`, assistant: `a${i} ${huge}` })),
    contextLedger: Array.from({ length: 30 }, (_, i) => ({ cycle: i, goal: huge, outcome: huge })),
  });
  assert.equal(sess.history.length, 24, "history must be capped to 24 turns");
  assert.ok(sess.history[0].assistant.length <= 4050, "assistant entries must be truncated");
  assert.equal(sess.contextLedger.length, 16, "contextLedger must be capped to 16 entries");

  const parsed = hypervisor.parseHydrogenSections(
    "**UNDERSTANDING**: Need to fix parser\n**USER_UPDATE**: Sending Neon to patch lib/proto.js\nDECISION: reprompt\nNEON_PROMPT: Line 1\nLine 2",
  );
  assert.equal(parsed.understanding, "Need to fix parser");
  assert.equal(parsed.userUpdate, "Sending Neon to patch lib/proto.js");
  assert.equal(parsed.decision, "reprompt");
  assert.equal(parsed.neonPrompt, "Line 1\nLine 2");

  const stripped = context.stripHarnessBoilerplate(
    "<t3_code_instructions>\nhuge boilerplate\n</t3_code_instructions>\n\n<user_request>\nContext handoff (full_thread_summary):\n[Historical user; user_message]\nPrior ask\n\nUser message:\nFix the real bug\n</user_request><runtime_info>info</runtime_info>",
  );
  assert.equal(stripped.userPrompt, "Fix the real bug");
  assert.ok(stripped.handoffDigest.includes("Prior ask"));
});

// --- 9. Robin.buildMessages patches numeric modeEnum (1=Hydrogen, 3=Neon, 8=Carbon) & strips Task Mode for noChip ---
await test("Robin.buildMessages sets numeric modeEnum in 1000.1.20 & 1000.1001.1.47 and strips Task Mode on noChip", () => {
  const inspectEnvelope = (msgs) => {
    const top = proto.parse(msgs[0]);
    const inner = proto.parse(proto.get(top, 1000).payload);
    const f1 = proto.parse(proto.get(inner, 1).payload);
    const parts = proto.parse(proto.get(proto.parse(proto.get(inner, 1001).payload), 1).payload);
    return {
      modeId: proto.get(f1, 16, 2).payload.toString("utf8"),
      ctxEnum: proto.get(f1, 20, 0).value,
      turnEnum: proto.get(parts, 47, 0).value,
      taskModeField: proto.get(parts, 26, 0) ? proto.get(parts, 26, 0).value : null,
    };
  };

  // Hydrogen new chat (noChip=true) must NOT corrupt "797f3d0293f288ad" inside prompt text!
  const hMsgs = Robin.buildMessages("check neon id 797f3d0293f288ad in models.js", "11111111-2222-3333-4444-555555555555", null, "56fdd199312815e2", true);
  const hNew = inspectEnvelope(hMsgs);
  assert.equal(hNew.modeId, "56fdd199312815e2");
  assert.equal(hNew.ctxEnum, 1, "Hydrogen 1000.1.20 must be enum 1");
  assert.equal(hNew.turnEnum, 1, "Hydrogen 1000.1001.1.47 must be enum 1");
  assert.equal(hNew.taskModeField, null, "noChip=true must strip Task Mode field 26");
  assert.ok(hMsgs[2].toString("utf8").includes("797f3d0293f288ad"), "prompt text containing 797f3d0293f288ad must NOT be rewritten");

  // Hydrogen continuation (noChip=true)
  const hCont = inspectEnvelope(Robin.buildMessages("follow up", "11111111-2222-3333-4444-555555555555", "c_1111222233334444", "56fdd199312815e2", true));
  assert.equal(hCont.ctxEnum, 1, "Hydrogen continuation 1000.1.20 must be enum 1");
  assert.equal(hCont.turnEnum, 1, "Hydrogen continuation 1000.1001.1.47 must be enum 1");
  assert.equal(hCont.taskModeField, null, "Hydrogen continuation noChip=true must strip Task Mode field 26");

  // Carbon Task Mode (noChip=false)
  const cNew = inspectEnvelope(Robin.buildMessages("code", "11111111-2222-3333-4444-555555555555", null, "95a4c0abcba24364", false));
  assert.equal(cNew.modeId, "95a4c0abcba24364");
  assert.equal(cNew.ctxEnum, 8, "Carbon 1000.1.20 must be enum 8");
  assert.equal(cNew.turnEnum, 8, "Carbon 1000.1001.1.47 must be enum 8");
  assert.equal(cNew.taskModeField, 41, "Task Mode call must retain field 26 = 41");

  // Neon Task Mode (noChip=false)
  const nNew = inspectEnvelope(Robin.buildMessages("code", "11111111-2222-3333-4444-555555555555", null, "797f3d0293f288ad", false));
  assert.equal(nNew.ctxEnum, 3);
  assert.equal(nNew.turnEnum, 3);
  assert.equal(nNew.taskModeField, 41);
});

// --- 10. proto.strings recurses into nested printable-ASCII protobuf containers without tag bleed ---
await test("proto.strings does not bleed printable ASCII tag/length bytes from nested submessages", () => {
  // Build nested submessage whose length varints (71='G', 73='I', 75='K') are all printable ASCII
  const leafText = "UNDERSTANDING: clean line\nUSER_UPDATE: clean update\nDECISION: reprompt!";
  assert.equal(leafText.length, 71);
  const nested = proto.fld(1, 2, proto.fld(1, 2, proto.fld(1, 2, Buffer.from(leafText, "utf8"))));
  const extracted = proto.strings(nested, { min: 10 });
  assert.deepEqual(extracted, [leafText], "must extract exact leaf without \\nI\\nG prefix bytes");
});

// --- 11. Direct loop preserves conversationId after gRPC error & catches meta-only stalls ---
await test("AcpServer direct loop preserves conversationId across gRPC error and catches meta-only tool stalls", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-conv-keep-"));
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  const origGetEvents = bridge.getTaskEvents;
  const origFail = bridge.failTask;
  let fakeTask = null;
  bridge.enqueueTask = (opts) => {
    fakeTask = { task_id: "task_conv_keep", status: "running", prompt: opts.prompt, final_response: "", summary: "", error: "" };
    return fakeTask.task_id;
  };
  bridge.getTask = () => fakeTask;
  bridge.getTaskEvents = () => [];
  bridge.failTask = (_, reason) => { fakeTask.status = "failed"; fakeTask.error = reason; };

  let round = 0;
  const seenConvs = [];
  class ErrorThenMetaStallRobin {
    async chat(_prompt, onEvent = {}, opts = {}) {
      round++;
      seenConvs.push(opts.conversationId);
      if (round === 1) {
        onEvent.toolStart && onEvent.toolStart({ name: "execute_mcp", detail: JSON.stringify({ ToolName: "pwd" }) });
        return { text: "Checked pwd", conversationId: "c_keep_1234", uuid: "U-KEEP", toolCalls: 1, grpcError: null };
      }
      if (round === 2) {
        // Simulate gRPC transport failure returning null conversationId
        return { text: "", conversationId: null, uuid: null, toolCalls: 0, grpcError: "grpc 14: unavailable" };
      }
      // Rounds 3+: only call meta tool pwd (should NOT reset stall detector!)
      onEvent.toolStart && onEvent.toolStart({ name: "execute_mcp", detail: JSON.stringify({ ToolName: "pwd" }) });
      return { text: "Checked pwd again", conversationId: "c_keep_1234", uuid: "U-KEEP", toolCalls: 1, grpcError: null };
    }
  }

  try {
    const srv = new AcpServer({ auth: { getToken: async () => "fake" }, Robin: ErrorThenMetaStallRobin, dataDir: tmpData, log: () => {}, maxStallRounds: 3 });
    srv.out = () => {};
    const s = srv.store.create("ses_conv_keep", process.cwd());
    srv.store.update(s.sessionId, { modelId: "gemini-neon" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Fix bug" }] });
    assert.equal(seenConvs[0], null);
    assert.equal(seenConvs[1], "c_keep_1234");
    assert.equal(seenConvs[2], "c_keep_1234", "Round after gRPC error must retain active conversationId instead of resetting to null");
    assert.equal(fakeTask.status, "failed", "Meta-only pwd loop must trip stall detector");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    bridge.getTaskEvents = origGetEvents;
    bridge.failTask = origFail;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 12. Rich tool cards, parallel callId pairing, and code-fence/table preservation in emitFinalText ---
await test("AcpServer formats rich tool cards, pairs parallel callIds, and preserves code fences/tables", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-toolfmt-"));
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  let fakeTask = null;
  bridge.enqueueTask = (opts) => {
    fakeTask = { task_id: "task_fmt_1", status: "queued", prompt: opts.prompt, final_response: "", summary: "", error: "" };
    return fakeTask.task_id;
  };
  bridge.getTask = () => fakeTask;

  class ParallelToolRobin {
    async chat(_prompt, onEvent = {}) {
      // Start two execute_mcp calls in parallel and complete them out-of-order!
      onEvent.toolStart && onEvent.toolStart({
        callId: "c_1",
        name: "execute_mcp",
        detail: JSON.stringify({ ToolName: "read_file", Arguments: { path: "gemini-local-mcp/lib/proto.js", start_line: 80, end_line: 111 } }),
      });
      onEvent.toolStart && onEvent.toolStart({
        callId: "c_2",
        name: "execute_mcp",
        detail: JSON.stringify({ ToolName: "run_command", Arguments: { command: "node test-neon-fixes.mjs" } }),
      });
      // Complete c_2 FIRST, then c_1
      onEvent.tool && onEvent.tool({
        callId: "c_2",
        name: "execute_mcp",
        tool: "run_command",
        status: "ok",
        output: "Summary: 11 passed, 0 failed",
      });
      onEvent.tool && onEvent.tool({
        callId: "c_1",
        name: "execute_mcp",
        tool: "read_file",
        status: "ok",
        output: "function strings(buf) { return []; }",
      });
      fakeTask.status = "completed";
      fakeTask.final_response =
        "## Report\n\n| File | Status |\n| --- | --- |\n| lib/proto.js | Fixed |\n\n```js\nif (ok) {\n  done();\n}\n```";
      return { text: "done", conversationId: "c_fmt", uuid: "U-FMT", toolCalls: 2, grpcError: null };
    }
  }

  try {
    const srv = new AcpServer({ auth: { getToken: async () => "fake" }, Robin: ParallelToolRobin, dataDir: tmpData, log: () => {} });
    const events = [];
    srv.out = (obj) => events.push(obj);
    const s = srv.store.create("ses_fmt", process.cwd());
    srv.store.update(s.sessionId, { modelId: "gemini-neon" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Check formatting" }] });

    const updates = events.filter((e) => e.method === "session/update").map((e) => e.params.update);
    const starts = updates.filter((u) => u.sessionUpdate === "tool_call");
    const ends = updates.filter((u) => u.sessionUpdate === "tool_call_update");
    assert.equal(starts.length, 2);
    assert.equal(starts[0].title, "Read lib/proto.js:80-111");
    assert.equal(starts[0].kind, "read");
    assert.equal(starts[0].rawInput.path, "gemini-local-mcp/lib/proto.js");
    assert.equal(starts[1].title, "Run: node test-neon-fixes.mjs");
    assert.equal(starts[1].kind, "execute");
    // Out-of-order completion must match exact toolCallId & real output!
    assert.equal(ends[0].toolCallId, starts[1].toolCallId, "c_2 completion must pair with run_command toolCallId");
    assert.equal(ends[0].rawOutput, "Summary: 11 passed, 0 failed");
    assert.equal(ends[1].toolCallId, starts[0].toolCallId, "c_1 completion must pair with read_file toolCallId");
    assert.equal(ends[1].rawOutput, "function strings(buf) { return []; }");

    const finalMsgs = updates
      .filter((u) => u.sessionUpdate === "agent_message_chunk" && /^msg_/.test(u.messageId || ""))
      .map((u) => u.content.text)
      .join("");
    assert.ok(finalMsgs.includes("| File | Status |"), "markdown table header preserved");
    assert.ok(finalMsgs.includes("| --- | --- |"), "markdown table separator preserved");
    assert.ok(finalMsgs.includes("```js\nif (ok) {\n  done();\n}\n```"), "fenced code block including closing brace preserved");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 13. Hypervisor quiet-by-default progress summaries, hidden plumbing tools, and clean plan labels ---
await test("Hypervisor defaults to quiet, hides plumbing tool cards, and emits clean progress summaries", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-hv-live-"));
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  const origGetEvents = bridge.getTaskEvents;
  let fakeTask = null;
  bridge.enqueueTask = (opts) => {
    fakeTask = { task_id: "task_hv_live", status: "queued", prompt: opts.prompt, final_response: "", summary: "", error: "" };
    return fakeTask.task_id;
  };
  bridge.getTask = () => fakeTask;
  bridge.getTaskEvents = () => [];

  let hydroCount = 0;
  let livePulseCalls = 0;
  class LiveStreamingRobin {
    async chat(prompt, onEvent = {}, opts = {}) {
      if (opts.noChip) {
        if (prompt.includes("ultra-clean progress summaries")) {
          livePulseCalls++;
          // First pulse stays silent (SKIP); second summarizes progress cleanly
          return {
            text: livePulseCalls === 1 ? "SKIP" : "Finished checking the parser and moving on to tests.",
            conversationId: "c_pulse_ephemeral",
            uuid: "U-PULSE",
            toolCalls: 0,
            usedModel: "4 Hydrogen",
          };
        }
        hydroCount++;
        if (hydroCount === 1) {
          return {
            text: [
              "UNDERSTANDING: User wants a parser check and test run.",
              "USER_UPDATE: SKIP",
              "DECISION: delegate",
              "NEON_PROMPT: Inspect lib/proto.js and run tests.",
            ].join("\n"),
            conversationId: "c_h_live",
            uuid: "U-HL",
            toolCalls: 0,
            usedModel: "4 Hydrogen",
          };
        }
        return {
          text: [
            "USER_UPDATE: SKIP",
            "DECISION: done",
            "FINAL_RESPONSE: # Verified Report\n\nAll checks passed.",
          ].join("\n"),
          conversationId: "c_h_live",
          uuid: "U-HL",
          toolCalls: 0,
          usedModel: "4 Hydrogen",
        };
      }

      // Neon execution: internal plumbing tools + real workspace tools
      onEvent.plan && onEvent.plan([{ content: "Inspect proto.js", priority: "medium", status: "in_progress" }]);
      onEvent.toolStart && onEvent.toolStart({ callId: "n0", name: "execute_mcp", detail: JSON.stringify({ ToolName: "t3_claim_task", Arguments: { task_id: fakeTask.task_id } }) });
      onEvent.tool && onEvent.tool({ callId: "n0", name: "execute_mcp", tool: "t3_claim_task", status: "ok", output: "claimed" });
      onEvent.toolStart && onEvent.toolStart({
        callId: "n1",
        name: "execute_mcp",
        detail: JSON.stringify({ ToolName: "read_file", Arguments: { path: "lib/proto.js" } }),
      });
      onEvent.tool && onEvent.tool({
        callId: "n1",
        name: "execute_mcp",
        tool: "read_file",
        status: "ok",
        output: "read 120 lines",
      });
      // First pulse returns SKIP (should stay completely silent)
      await new Promise((r) => setTimeout(r, 140));
      onEvent.toolStart && onEvent.toolStart({
        callId: "n1b",
        name: "execute_mcp",
        detail: JSON.stringify({ ToolName: "run_command", Arguments: { command: "node test-neon-fixes.mjs" } }),
      });
      onEvent.tool && onEvent.tool({ callId: "n1b", name: "execute_mcp", tool: "run_command", status: "ok", output: "passed" });
      // Second pulse emits a calm milestone summary
      await new Promise((r) => setTimeout(r, 140));
      onEvent.toolStart && onEvent.toolStart({
        callId: "n2",
        name: "execute_mcp",
        detail: JSON.stringify({
          ToolName: "t3_report_progress",
          Arguments: { task_id: fakeTask.task_id, message_chunk: "Root cause confirmed, wrapping up verification." },
        }),
      });
      onEvent.tool && onEvent.tool({ callId: "n2", name: "execute_mcp", tool: "t3_report_progress", status: "ok", output: "ok" });
      // Calling t3_complete_task should suppress any further live pulses and stay hidden from UI tool cards!
      onEvent.toolStart && onEvent.toolStart({
        callId: "n3",
        name: "execute_mcp",
        detail: JSON.stringify({ ToolName: "t3_complete_task", Arguments: { task_id: fakeTask.task_id } }),
      });
      onEvent.tool && onEvent.tool({ callId: "n3", name: "execute_mcp", tool: "t3_complete_task", status: "ok", output: "ok" });
      const pulsesAtComplete = livePulseCalls;
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(livePulseCalls, pulsesAtComplete, "must NOT fire live pulses after t3_complete_task starts");
      fakeTask.status = "completed";
      fakeTask.final_response = "# Verified Report\n\nAll checks passed.";
      return { text: "done", conversationId: "c_n_live", uuid: "U-NL", toolCalls: 5, usedModel: "4 Neon" };
    }
  }

  try {
    const srv = new AcpServer({
      auth: { getToken: async () => "fake" },
      Robin: LiveStreamingRobin,
      dataDir: tmpData,
      log: () => {},
      liveUpdateIntervalMs: 55,
      liveHydrogenUpdates: true,
    });
    const events = [];
    srv.out = (obj) => events.push(obj);
    const s = srv.store.create("ses_hv_live", process.cwd());
    srv.store.update(s.sessionId, { modelId: "hypervisor" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Diagnose and verify" }] });

    const updates = events.filter((e) => e.method === "session/update").map((e) => e.params.update);
    const toolCards = updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.title);
    const statusMsgs = updates
      .filter((u) => u.sessionUpdate === "agent_message_chunk" && /^status_/.test(u.messageId || ""))
      .map((u) => u.content.text.trim());
    const finalMsgs = updates
      .filter((u) => u.sessionUpdate === "agent_message_chunk" && /^msg_/.test(u.messageId || ""))
      .map((u) => u.content.text.trim());
    const planUpdates = updates.filter((u) => u.sessionUpdate === "plan");

    assert.ok(livePulseCalls >= 2, `expected live Hydrogen pulse ticks, got ${livePulseCalls}`);
    // Plumbing tools must be hidden from visible tool cards; real workspace tools must appear
    assert.deepEqual(toolCards, ["Read lib/proto.js", "Run: node test-neon-fixes.mjs"], "only real workspace tools should appear as UI tool cards");
    // Intake SKIP must not emit any status message; live pulse SKIP must not emit "SKIP"
    assert.ok(!statusMsgs.some((m) => /^skip$/i.test(m)), "SKIP must stay silent");
    assert.ok(statusMsgs.some((m) => m.includes("Finished checking the parser")), "optional milestone summary must stream cleanly");
    assert.ok(statusMsgs.some((m) => m.includes("Root cause confirmed")), "t3_report_progress message_chunk must stream cleanly");
    assert.ok(!statusMsgs.some((m) => /Hydrogen|Neon|Still running|Progress:/i.test(m)), "must not emit noisy prefixes or filler telemetry");
    // Plan labels must be clean and human-readable
    const allPlanLabels = planUpdates.flatMap((p) => p.entries.map((e) => e.content));
    assert.ok(allPlanLabels.includes("Understand request"), "plan should use clean human-readable labels");
    assert.ok(!allPlanLabels.some((l) => /Cycle \d+: Hydrogen/i.test(l)), "plan should not expose internal Cycle/Hydrogen jargon");
    assert.ok(finalMsgs.join("\n").includes("# Verified Report"), "final message must arrive cleanly under msg_ id");
    const firstStatusIdx = updates.findIndex((u) => u.sessionUpdate === "agent_message_chunk" && /^status_/.test(u.messageId || ""));
    const finalMsgIdx = updates.findIndex((u) => u.sessionUpdate === "agent_message_chunk" && /^msg_/.test(u.messageId || ""));
    assert.ok(firstStatusIdx >= 0 && firstStatusIdx < finalMsgIdx, "milestone summaries must arrive before final response");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    bridge.getTaskEvents = origGetEvents;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 14. Direct Neon mode stays quiet by default, hides plumbing tools, and forwards plan & explicit progress ---
await test("AcpServer direct mode stays quiet by default, hides plumbing tools, and forwards plan & explicit progress", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-dir-live-"));
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  let fakeTask = null;
  bridge.enqueueTask = (opts) => {
    fakeTask = { task_id: "task_dir_live", status: "running", prompt: opts.prompt, final_response: "", summary: "", error: "" };
    return fakeTask.task_id;
  };
  bridge.getTask = () => fakeTask;

  class SlowDirectRobin {
    async chat(_prompt, onEvent = {}) {
      onEvent.plan && onEvent.plan([{ content: "Run diagnostics", priority: "medium", status: "in_progress" }]);
      onEvent.toolStart && onEvent.toolStart({ callId: "d0", name: "execute_mcp", detail: JSON.stringify({ ToolName: "t3_claim_task", Arguments: { task_id: fakeTask.task_id } }) });
      onEvent.tool && onEvent.tool({ callId: "d0", name: "execute_mcp", tool: "t3_claim_task", status: "ok", output: "ok" });
      onEvent.toolStart && onEvent.toolStart({
        callId: "d1",
        name: "execute_mcp",
        detail: JSON.stringify({ ToolName: "grep_files", Arguments: { pattern: "SECTION_RE", path: "lib/" } }),
      });
      onEvent.tool && onEvent.tool({ callId: "d1", name: "execute_mcp", tool: "grep_files", status: "ok", output: "1 match" });
      await new Promise((r) => setTimeout(r, 120));
      onEvent.toolStart && onEvent.toolStart({
        callId: "d2",
        name: "execute_mcp",
        detail: JSON.stringify({
          ToolName: "t3_report_progress",
          Arguments: { task_id: fakeTask.task_id, message_chunk: "Direct milestone: grep complete." },
        }),
      });
      onEvent.tool && onEvent.tool({ callId: "d2", name: "execute_mcp", tool: "t3_report_progress", status: "ok", output: "ok" });
      fakeTask.status = "completed";
      fakeTask.final_response = "Direct final report.";
      return { text: "done", conversationId: "c_dir_live", uuid: "U-DL", toolCalls: 3, grpcError: null };
    }
  }

  try {
    const srv = new AcpServer({
      auth: { getToken: async () => "fake" },
      Robin: SlowDirectRobin,
      dataDir: tmpData,
      log: () => {},
      liveUpdateIntervalMs: 60,
    });
    const events = [];
    srv.out = (obj) => events.push(obj);
    const s = srv.store.create("ses_dir_live", process.cwd());
    srv.store.update(s.sessionId, { modelId: "gemini-neon" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Search and report" }] });

    const updates = events.filter((e) => e.method === "session/update").map((e) => e.params.update);
    const toolCards = updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.title);
    const planUpdates = updates.filter((u) => u.sessionUpdate === "plan");
    const statusMsgs = updates
      .filter((u) => u.sessionUpdate === "agent_message_chunk" && /^status_/.test(u.messageId || ""))
      .map((u) => u.content.text.trim());
    assert.deepEqual(toolCards, ['Grep "SECTION_RE" in lib/'], "plumbing tools must be hidden in direct mode");
    assert.ok(planUpdates.length >= 1, "direct mode must forward plan updates");
    assert.deepEqual(statusMsgs, ["Direct milestone: grep complete."], "direct mode must stay quiet except for explicit t3_report_progress");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 15. session/set_config_option returns ACP-compliant { configOptions } ---
await test("AcpServer session/set_config_option returns updated configOptions array", () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-cfg-"));
  try {
    const srv = new AcpServer({ auth: { getToken: async () => "fake" }, Robin: class {}, dataDir: tmpData, log: () => {} });
    const out = [];
    srv.out = (obj) => out.push(obj);
    srv.handle({ id: 1, method: "session/new", params: { cwd: process.cwd(), modelId: "gemini-neon" } });
    const sid = out.find((m) => m.id === 1).result.sessionId;
    srv.handle({ id: 2, method: "session/set_model", params: { sessionId: sid, modelId: "hypervisor" } });
    srv.handle({ id: 3, method: "session/set_config_option", params: { sessionId: sid, configId: "profile", value: "goal-verified" } });
    const cfgReply = out.find((m) => m.id === 3);
    assert.ok(cfgReply && cfgReply.result && Array.isArray(cfgReply.result.configOptions), "must return configOptions array");
    const profileOpt = cfgReply.result.configOptions.find((o) => o.id === "profile");
    assert.equal(profileOpt && profileOpt.currentValue, "goal-verified");
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 16. Neon Hypervisor spawns parallel Neon-only subagents (clamping non-Neon models) with callId isolation & conversation reuse ---
await test("Hypervisor runs on Neon, strictly locks all subagents to Neon, isolates parallel callIds, and reuses conversations", async () => {
  // Unit-check parseSubagentSpecs resiliency & strict Neon-only lock (carbon/hydrogen/hypervisor all clamp to gemini-neon)
  const parsedArr = hypervisor.parseSubagentSpecs(
    '```json\n[\n  {"id": "Coder", "model": "carbon", "role": "Patch core", "prompt": "Edit lib/acp.js",},\n  {"id": "fast-check", "model": "4 Hydrogen", "tools": false, "prompt": "Summarize findings"},\n  {"id": "safe", "model": "hypervisor", "prompt": "Should normalize to neon"}\n]\n```',
  );
  assert.equal(parsedArr.length, 3);
  assert.equal(parsedArr[0].id, "coder");
  assert.equal(parsedArr[0].modelId, "gemini-neon", "carbon request must be locked to gemini-neon");
  assert.equal(parsedArr[0].tools, true);
  assert.equal(parsedArr[1].modelId, "gemini-neon", "hydrogen request must be locked to gemini-neon");
  assert.equal(parsedArr[1].tools, false);
  assert.equal(parsedArr[2].modelId, "gemini-neon", "hypervisor request must be locked to gemini-neon");

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-hv-multi-"));
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  const origGetEvents = bridge.getTaskEvents;
  const origReopen = bridge.reopenTask;
  const origComplete = bridge.completeTask;
  const tasks = new Map();
  let taskSeq = 0;
  let reopenCalls = 0;

  bridge.enqueueTask = (opts) => {
    const id = `task_multi_${++taskSeq}`;
    tasks.set(id, { task_id: id, status: "queued", prompt: opts.prompt, model_id: opts.modelId, final_response: "", summary: "", error: "" });
    return id;
  };
  bridge.getTask = (id) => tasks.get(id) || null;
  bridge.getTaskEvents = () => [];
  bridge.reopenTask = (id) => {
    reopenCalls++;
    const t = tasks.get(id);
    if (!t) return false;
    t.status = "running";
    t.final_response = "";
    return true;
  };
  bridge.completeTask = (id, finalResponse, summary) => {
    const t = tasks.get(id);
    if (!t) return false;
    t.status = "completed";
    t.final_response = finalResponse;
    t.summary = summary;
    return true;
  };

  let supTurn = 0;
  const dispatched = [];
  class MultiSubagentRobin {
    async chat(prompt, onEvent = {}, opts = {}) {
      // Every single call (Hypervisor + all subagents) MUST run on Neon (modeEnum=3, modeId=797f3d0293f288ad)!
      assert.equal(opts.modeId, "797f3d0293f288ad", "all hypervisor & subagent calls must use gemini-neon modeId");
      assert.equal(opts.modeEnum, 3, "all hypervisor & subagent calls must use Neon modeEnum=3");

      // Neon Hypervisor controller calls (noChip=true and NOT a no-tools subagent prompt)
      if (opts.noChip && !prompt.includes("You are a Neon subagent")) {
        supTurn++;
        if (supTurn === 1) {
          return {
            text: [
              "UNDERSTANDING: Split audit, coding, and summary across parallel Neon subagents.",
              "USER_UPDATE: SKIP",
              "DECISION: delegate",
              "SUBAGENTS:",
              JSON.stringify([
                // Even if carbon/hydrogen are requested, Hypervisor locks every subagent to Neon!
                { id: "coder", model: "carbon", role: "Implement parser patch", tools: true, prompt: "Patch lib/proto.js cleanly." },
                { id: "auditor", model: "neon", role: "Audit edge cases", tools: true, prompt: "Check lib/robin.js for edge cases." },
                { id: "synth", model: "hydrogen", role: "Draft release note", tools: false, prompt: "Draft a 1-line summary of parser fixes." },
              ]),
            ].join("\n"),
            conversationId: "c_sup_multi",
            uuid: "U-SM",
            toolCalls: 0,
            usedModel: "4 Neon",
          };
        }
        if (supTurn === 2) {
          assert.ok(prompt.includes('Subagent "coder"'), "review must include coder report");
          assert.ok(prompt.includes('Subagent "auditor"'), "review must include auditor report");
          assert.ok(prompt.includes('Subagent "synth"'), "review must include synth report");
          return {
            text: [
              "USER_UPDATE: Core patch applied, running final verification.",
              "DECISION: reprompt",
              "SUBAGENTS:",
              JSON.stringify([
                { id: "coder", model: "neon", role: "Run tests on patch", tools: true, prompt: "Run node test-neon-fixes.mjs and report results." },
              ]),
            ].join("\n"),
            conversationId: "c_sup_multi",
            uuid: "U-SM",
            toolCalls: 0,
            usedModel: "4 Neon",
          };
        }
        return {
          text: [
            "USER_UPDATE: SKIP",
            "DECISION: done",
            "FINAL_RESPONSE: # Multi-Agent Complete\n\nAll Neon subagents finished and verified.",
          ].join("\n"),
          conversationId: "c_sup_multi",
          uuid: "U-SM",
          toolCalls: 0,
          usedModel: "4 Neon",
        };
      }

      // Record every subagent dispatch
      dispatched.push({
        modeId: opts.modeId,
        modeEnum: opts.modeEnum,
        noChip: opts.noChip,
        conversationId: opts.conversationId,
        prompt,
      });

      // No-tools Neon subagent (synth)
      if (opts.noChip) {
        return {
          text: "Release note: Hardened parser and edge-case coverage.",
          conversationId: "c_sub_synth",
          uuid: "U-SS",
          toolCalls: 0,
          usedModel: "4 Neon",
        };
      }

      const tidMatch = prompt.match(/task_multi_\d+/);
      const tid = tidMatch ? tidMatch[0] : null;
      const isCoder = prompt.includes("subagent: coder") || opts.conversationId === "c_sub_coder";

      // Both parallel Neon workers emit the SAME raw callId ("c_1") to verify namespacing prevents collision!
      if (isCoder) {
        const isCycle2 = opts.conversationId === "c_sub_coder";
        onEvent.toolStart && onEvent.toolStart({
          callId: "c_1",
          name: "execute_mcp",
          detail: JSON.stringify({
            ToolName: isCycle2 ? "run_command" : "edit_file",
            Arguments: isCycle2 ? { command: "node test-neon-fixes.mjs" } : { path: "lib/proto.js" },
          }),
        });
        await new Promise((r) => setTimeout(r, isCycle2 ? 15 : 35));
        onEvent.tool && onEvent.tool({
          callId: "c_1",
          name: "execute_mcp",
          tool: isCycle2 ? "run_command" : "edit_file",
          status: "ok",
          output: isCycle2 ? "17 passed, 0 failed" : "edited lib/proto.js",
        });
        if (tid && tasks.has(tid)) {
          tasks.get(tid).status = "completed";
          tasks.get(tid).final_response = isCycle2 ? "Tests passed: 17 passed, 0 failed." : "Patched lib/proto.js.";
        }
        return { text: isCycle2 ? "Tests green" : "Patched", conversationId: "c_sub_coder", uuid: "U-SC", toolCalls: 1, usedModel: "4 Neon" };
      }

      // Parallel Neon auditor
      onEvent.toolStart && onEvent.toolStart({
        callId: "c_1",
        name: "execute_mcp",
        detail: JSON.stringify({ ToolName: "read_file", Arguments: { path: "lib/robin.js" } }),
      });
      await new Promise((r) => setTimeout(r, 15));
      onEvent.tool && onEvent.tool({
        callId: "c_1",
        name: "execute_mcp",
        tool: "read_file",
        status: "ok",
        output: "audited lib/robin.js",
      });
      if (tid && tasks.has(tid)) {
        tasks.get(tid).status = "completed";
        tasks.get(tid).final_response = "No regressions in lib/robin.js.";
      }
      return { text: "Audited", conversationId: "c_sub_auditor", uuid: "U-SA", toolCalls: 1, usedModel: "4 Neon" };
    }
  }

  try {
    const srv = new AcpServer({
      auth: { getToken: async () => "fake" },
      Robin: MultiSubagentRobin,
      dataDir: tmpData,
      log: () => {},
      liveHydrogenUpdates: false,
    });
    const events = [];
    srv.out = (obj) => events.push(obj);
    const s = srv.store.create("ses_hv_multi", process.cwd());
    srv.store.update(s.sessionId, { modelId: "hypervisor" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Patch parser, audit robin, and draft release note" }] });

    assert.equal(dispatched.length, 4, `expected 4 Neon subagent calls, got ${dispatched.length}`);
    assert.ok(dispatched.every((d) => d.modeEnum === 3 && d.modeId === "797f3d0293f288ad"), "every subagent must run strictly on Neon");
    const coderCalls = dispatched.filter((d) => d.prompt.includes("lib/proto.js") || d.conversationId === "c_sub_coder");
    assert.equal(coderCalls.length, 2, "coder subagent must run in Cycle 1 and continue in Cycle 2");
    assert.equal(coderCalls[0].conversationId, null, "coder Cycle 1 starts fresh");
    assert.equal(coderCalls[1].conversationId, "c_sub_coder", "coder Cycle 2 must reuse its prior conversationId");
    assert.ok(coderCalls[1].prompt.includes("reopened task"), "coder Cycle 2 must reopen its completed bridge task");
    assert.equal(reopenCalls, 1, "reusing completed coder subagent must reopen its bridge task");

    // Verify parallel callId="c_1" from coder & auditor paired to their OWN toolCallIds without collision!
    const updates = events.filter((e) => e.method === "session/update").map((e) => e.params.update);
    const toolStarts = updates.filter((u) => u.sessionUpdate === "tool_call");
    const toolEnds = updates.filter((u) => u.sessionUpdate === "tool_call_update");
    const editStart = toolStarts.find((t) => t.title === "Edit lib/proto.js");
    const readStart = toolStarts.find((t) => t.title === "Read lib/robin.js");
    const editEnd = toolEnds.find((t) => t.toolCallId === editStart.toolCallId);
    const readEnd = toolEnds.find((t) => t.toolCallId === readStart.toolCallId);
    assert.equal(editEnd && editEnd.rawOutput, "edited lib/proto.js", "coder edit_file output must pair with Edit card");
    assert.equal(readEnd && readEnd.rawOutput, "audited lib/robin.js", "auditor read_file output must pair with Read card");

    // Verify clean per-subagent Plan labels (all Neon)
    const planLabels = updates.filter((u) => u.sessionUpdate === "plan").flatMap((u) => u.entries.map((e) => e.content));
    assert.ok(planLabels.includes("Implement parser patch (Neon)"), "plan must display Neon coder subagent label");
    assert.ok(planLabels.includes("Audit edge cases (Neon)"), "plan must display Neon auditor subagent label");
    assert.ok(planLabels.includes("Draft release note (Neon)"), "plan must display Neon synth subagent label");

    // Verify compact session persistence of Neon Hypervisor + Neon subagent conversations
    const saved = srv.store.get(s.sessionId);
    assert.equal(saved.supervisorConversationId, "c_sup_multi");
    assert.equal(saved.subagents.coder.conversationId, "c_sub_coder");
    assert.equal(saved.subagents.coder.modelId, "gemini-neon");
    assert.equal(saved.subagents.auditor.conversationId, "c_sub_auditor");
    assert.equal(saved.subagents.synth.conversationId, "c_sub_synth");

    const finalMsg = updates
      .filter((u) => u.sessionUpdate === "agent_message_chunk" && /^msg_/.test(u.messageId || ""))
      .map((u) => u.content.text)
      .join("");
    assert.ok(finalMsg.includes("# Multi-Agent Complete"), "final synthesized response must stream cleanly");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    bridge.getTaskEvents = origGetEvents;
    bridge.reopenTask = origReopen;
    bridge.completeTask = origComplete;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 17. Hypervisor enforces strict subagent delegation (blocks direct bypass) and inner+outer loop persistence ---
await test("Hypervisor blocks direct bypass, persists through subagent drops/unclaimed/zero-work, and gates premature done", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-hv-persist-"));
  const origEnqueue = bridge.enqueueTask;
  const origGetTask = bridge.getTask;
  const origGetEvents = bridge.getTaskEvents;
  const origComplete = bridge.completeTask;
  const tasks = new Map();
  let taskSeq = 0;
  bridge.enqueueTask = (opts) => {
    const id = `task_persist_${++taskSeq}`;
    tasks.set(id, { task_id: id, status: "queued", prompt: opts.prompt, final_response: "", summary: "", error: "" });
    return id;
  };
  bridge.getTask = (id) => tasks.get(id) || null;
  bridge.getTaskEvents = () => [];
  bridge.completeTask = (id, finalResponse, summary) => {
    const t = tasks.get(id);
    if (!t) return false;
    t.status = "completed";
    t.final_response = finalResponse;
    t.summary = summary;
    return true;
  };

  let supCalls = 0;
  let workerCalls = 0;
  const workerConvs = [];
  class PersistentLoopRobin {
    async chat(prompt, onEvent = {}, opts = {}) {
      assert.equal(opts.modeEnum, 3, "Hypervisor & subagents must run on Neon modeEnum=3");
      if (opts.noChip) {
        supCalls++;
        if (supCalls === 1) {
          // Hypervisor tries to lazily answer directly instead of delegating!
          return {
            text: "UNDERSTANDING: Simple fix.\nDECISION: direct\nFINAL_RESPONSE: I answered directly without subagents!",
            conversationId: "c_sup_persist",
            uuid: "U-SP",
            toolCalls: 0,
            usedModel: "4 Neon",
          };
        }
        if (supCalls === 2) {
          // Hypervisor tries to declare done even though the subagent is still "running"!
          return {
            text: "USER_UPDATE: SKIP\nDECISION: done\nFINAL_RESPONSE: Premature summary.",
            conversationId: "c_sup_persist",
            uuid: "U-SP",
            toolCalls: 0,
            usedModel: "4 Neon",
          };
        }
        // Final review after subagent actually finishes
        return {
          text: "USER_UPDATE: SKIP\nDECISION: done\nFINAL_RESPONSE: Verified end-to-end by subagent.",
          conversationId: "c_sup_persist",
          uuid: "U-SP",
          toolCalls: 0,
          usedModel: "4 Neon",
        };
      }

      workerCalls++;
      workerConvs.push(opts.conversationId);
      const tid = (prompt.match(/task_persist_\d+/) || [])[0];
      const task = tid ? tasks.get(tid) : null;

      if (workerCalls === 1) {
        // Attempt 1: stops without even claiming (status stays "queued") -> inner loop must retry!
        return { text: "Sure, I'll take a look.", conversationId: "c_w_persist", uuid: "U-WP", toolCalls: 0, grpcError: null };
      }
      if (workerCalls === 2) {
        // Attempt 2: transient gRPC disconnect -> inner loop must retry on SAME conversationId!
        return { text: "", conversationId: null, uuid: null, toolCalls: 0, grpcError: "grpc 14: unavailable" };
      }
      if (workerCalls === 3) {
        // Attempt 3: claims task ("running") but only runs meta tool pwd (0 substantive tools) -> inner loop must nudge!
        if (task) task.status = "running";
        onEvent.toolStart && onEvent.toolStart({ callId: "p1", name: "execute_mcp", detail: JSON.stringify({ ToolName: "pwd", Arguments: {} }) });
        onEvent.tool && onEvent.tool({ callId: "p1", name: "execute_mcp", tool: "pwd", status: "ok", output: process.cwd() });
        return { text: "Checked pwd.", conversationId: "c_w_persist", uuid: "U-WP", toolCalls: 1, grpcError: null };
      }
      if (workerCalls === 4) {
        // Attempt 4: runs 1 substantive tool (read_file) but still hasn't called t3_complete_task ("running") ->
        // returns to Hypervisor, Hypervisor lazily says "done", Completion Gate overrides -> Cycle 2!
        onEvent.toolStart && onEvent.toolStart({ callId: "p2", name: "execute_mcp", detail: JSON.stringify({ ToolName: "read_file", Arguments: { path: "lib/acp.js" } }) });
        onEvent.tool && onEvent.tool({ callId: "p2", name: "execute_mcp", tool: "read_file", status: "ok", output: "read ok" });
        return { text: "Inspected lib/acp.js.", conversationId: "c_w_persist", uuid: "U-WP", toolCalls: 1, grpcError: null };
      }
      // Attempt 5 (Cycle 2, pushed by Completion Gate): applies edit, verifies, and completes!
      onEvent.toolStart && onEvent.toolStart({ callId: "p3", name: "execute_mcp", detail: JSON.stringify({ ToolName: "run_command", Arguments: { command: "node test-neon-fixes.mjs" } }) });
      onEvent.tool && onEvent.tool({ callId: "p3", name: "execute_mcp", tool: "run_command", status: "ok", output: "all passed" });
      if (task) {
        task.status = "completed";
        task.final_response = "Subagent finished and verified everything.";
      }
      return { text: "All done.", conversationId: "c_w_persist", uuid: "U-WP", toolCalls: 1, grpcError: null };
    }
  }

  try {
    const srv = new AcpServer({
      auth: { getToken: async () => "fake" },
      Robin: PersistentLoopRobin,
      dataDir: tmpData,
      log: () => {},
      liveHydrogenUpdates: false,
    });
    const events = [];
    srv.out = (obj) => events.push(obj);
    const s = srv.store.create("ses_hv_persist", process.cwd());
    srv.store.update(s.sessionId, { modelId: "hypervisor" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Fix and verify the module" }] });

    assert.equal(workerCalls, 5, `expected 5 total subagent calls (4 inner in cycle 1 + 1 in cycle 2), got ${workerCalls}`);
    assert.deepEqual(
      workerConvs,
      [null, "c_w_persist", "c_w_persist", "c_w_persist", "c_w_persist"],
      "subagent must retain its conversationId across queued retry, gRPC error, zero-work nudge, and outer gate cycle",
    );
    assert.equal(supCalls, 3, "Hypervisor must run intake + blocked Cycle 1 review + final Cycle 2 review");
    const finalMsg = events
      .filter((e) => e.method === "session/update" && e.params.update.sessionUpdate === "agent_message_chunk" && /^msg_/.test(e.params.update.messageId || ""))
      .map((e) => e.params.update.content.text)
      .join("");
    assert.ok(finalMsg.includes("Verified end-to-end by subagent."), "must deliver verified post-completion result, not direct bypass or premature done");
    assert.ok(!finalMsg.includes("I answered directly"), "direct bypass answer must never be emitted");
  } finally {
    bridge.enqueueTask = origEnqueue;
    bridge.getTask = origGetTask;
    bridge.getTaskEvents = origGetEvents;
    bridge.completeTask = origComplete;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 18. No limit on number of subagents parsed, spawned in parallel, or persisted ---
await test("Hypervisor imposes no cap on subagent count (parse, parallel spawn, and session persistence)", async () => {
  const manySpecs = Array.from({ length: 15 }, (_, i) => ({
    id: `worker-${i + 1}`,
    model: "neon",
    role: `Task ${i + 1}`,
    tools: false,
    prompt: `Do slice ${i + 1}`,
  }));
  const parsedMany = hypervisor.parseSubagentSpecs(JSON.stringify(manySpecs));
  assert.equal(parsedMany.length, 15, "parseSubagentSpecs must not truncate >4 subagents");

  const sessionObj = { subagents: {} };
  for (let i = 1; i <= 15; i++) {
    sessionObj.subagents[`worker-${i}`] = { modelId: "gemini-neon", conversationId: `c_w_${i}`, updatedAt: i };
  }
  context.compactSessionData(sessionObj);
  assert.equal(Object.keys(sessionObj.subagents).length, 15, "compactSessionData must preserve all subagents without 12-entry cap");

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-hv-unlim-"));
  let supTurn = 0;
  const spawnedIds = [];
  class UnlimitedSubagentRobin {
    async chat(prompt, onEvent = {}, opts = {}) {
      if (opts.noChip && !prompt.includes("You are a Neon subagent")) {
        supTurn++;
        if (supTurn === 1) {
          return {
            text: `UNDERSTANDING: Fan out across 8 parallel workers.\nUSER_UPDATE: SKIP\nDECISION: delegate\nSUBAGENTS:\n${JSON.stringify(manySpecs.slice(0, 8))}`,
            conversationId: "c_sup_unlim",
            uuid: "U-SU",
            toolCalls: 0,
            usedModel: "4 Neon",
          };
        }
        return {
          text: "USER_UPDATE: SKIP\nDECISION: done\nFINAL_RESPONSE: All 8 subagents completed cleanly.",
          conversationId: "c_sup_unlim",
          uuid: "U-SU",
          toolCalls: 0,
          usedModel: "4 Neon",
        };
      }
      const m = prompt.match(/id:\s*(worker-\d+)/i);
      const id = m ? m[1] : "unknown";
      spawnedIds.push(id);
      return { text: `Done ${id}`, conversationId: `c_${id}`, uuid: `U-${id}`, toolCalls: 0, usedModel: "4 Neon" };
    }
  }
  try {
    const srv = new AcpServer({
      auth: { getToken: async () => "fake" },
      Robin: UnlimitedSubagentRobin,
      dataDir: tmpData,
      log: () => {},
      liveHydrogenUpdates: false,
    });
    srv.out = () => {};
    const s = srv.store.create("ses_hv_unlim", process.cwd());
    srv.store.update(s.sessionId, { modelId: "hypervisor" });
    await srv.prompt(1, { sessionId: s.sessionId, prompt: [{ type: "text", text: "Fan out 8 parallel tasks" }] });
    assert.equal(spawnedIds.length, 8, `expected all 8 parallel subagents to run, got ${spawnedIds.length}`);
    const saved = srv.store.get(s.sessionId);
    assert.equal(Object.keys(saved.subagents || {}).length, 8, "all 8 subagent conversations must persist");
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// --- 19. Multimodal image attachments (execute_mcp + view_file), wire-1 doubles, and toolfmt ---
await test("ToolHost encodes numeric doubles, attaches FileAttachment on read_image & view_file, and views text files", async () => {
  const { ToolHost, fileAttachment, jsonObject } = require("./lib/tools");
  const { parseToolEvent } = require("./lib/toolfmt");

  // 1) Verify jsonObject encodes numbers as wire-1 double (no longer null on Robin!)
  const enc = jsonObject({ bytes: 12345, ratio: 1.5, missing: null, ok: true });
  const dec = proto.decodeEntries(enc);
  assert.equal(dec.bytes, 12345, "integer must decode as exact number");
  assert.equal(dec.ratio, 1.5, "float must decode as exact number");
  assert.equal(dec.missing, null, "null must decode as null");
  assert.equal(dec.ok, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-vision-test-"));
  const pngPath = path.join(tmpDir, "clay_34.png");
  const txtPath = path.join(tmpDir, "notes.txt");
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    "base64",
  );
  fs.writeFileSync(pngPath, tinyPng);
  fs.writeFileSync(txtPath, "alpha\nbeta\ngamma\ndelta\n", "utf8");

  const uploaded = [];
  const fakeAttach = async (buf, filename, mimeType) => {
    uploaded.push({ bytes: buf.length, filename, mimeType });
    return fileAttachment(`/contrib_service/ttl_1d/fake_${uploaded.length}`, mimeType, filename);
  };

  const host = new ToolHost(() => {});
  host.servers["local-dev-mcp"].env = { ...host.servers["local-dev-mcp"].env, GLMCP_ROOT: tmpDir };
  try {
    // 2) execute_mcp:read_image attaches FileAttachment on field 4 & preserves numeric bytes
    const mcpRes = await host.executeMcpWithMeta(
      JSON.stringify({ ServerName: "local-dev-mcp", ToolName: "read_image", Arguments: { path: pngPath } }),
      { callId: "call_mcp_1", attachMedia: fakeAttach },
    );
    assert.equal(mcpRes.isError, false);
    const mcpFields = proto.parse(mcpRes.buf);
    assert.equal(proto.get(mcpFields, 1).payload.toString("utf8"), "execute_mcp");
    assert.equal(proto.get(mcpFields, 2).payload.toString("utf8"), "call_mcp_1");
    const mcpObj = proto.decodeEntries(proto.get(mcpFields, 3).payload);
    assert.equal(mcpObj.images[0].bytes, tinyPng.length, "images[0].bytes must be exact numeric length");
    assert.equal(mcpObj.images[0].attached, true);
    const mcpAtts = mcpFields.filter((f) => f.num === 4 && f.wire === 2);
    assert.equal(mcpAtts.length, 1, "must include FileAttachment on field 4");
    const att1 = proto.parse(mcpAtts[0].payload);
    assert.equal(proto.get(att1, 2).payload.toString("utf8"), "clay_34.png");

    // 3) view_file on image attaches FileAttachment on field 4 & echoes callId
    const vfImg = await host.viewFile(
      { AbsolutePath: pngPath },
      { callId: "call_vf_img", attachMedia: fakeAttach },
    );
    assert.equal(vfImg.isError, false);
    const vfFields = proto.parse(vfImg.buf);
    assert.equal(proto.get(vfFields, 1).payload.toString("utf8"), "view_file");
    assert.equal(proto.get(vfFields, 2).payload.toString("utf8"), "call_vf_img");
    const vfObj = proto.decodeEntries(proto.get(vfFields, 3).payload);
    assert.equal(vfObj.bytes, tinyPng.length);
    assert.equal(vfObj.attached, true);
    assert.equal(vfFields.filter((f) => f.num === 4 && f.wire === 2).length, 1);

    // 4) view_file on text file honors StartLine / EndLine
    const vfTxt = await host.viewFile(
      { AbsolutePath: txtPath, StartLine: 2, EndLine: 3 },
      { callId: "call_vf_txt", attachMedia: fakeAttach },
    );
    assert.equal(vfTxt.isError, false);
    const vfTxtObj = proto.decodeEntries(proto.get(proto.parse(vfTxt.buf), 3).payload);
    assert.equal(vfTxtObj.startLine, 2);
    assert.equal(vfTxtObj.endLine, 3);
    assert.ok(vfTxtObj.content.includes("2: beta") && vfTxtObj.content.includes("3: gamma"));
    assert.ok(!vfTxtObj.content.includes("1: alpha"));

    // 5) toolfmt formats view_file and read_image cleanly as kind="read"
    const fmtVf = parseToolEvent({ name: "view_file", detail: JSON.stringify({ AbsolutePath: pngPath }) });
    assert.equal(fmtVf.kind, "read");
    assert.ok(fmtVf.title.includes("clay_34.png"), `unexpected view_file title: ${fmtVf.title}`);
    const fmtRi = parseToolEvent({ name: "execute_mcp", detail: JSON.stringify({ ToolName: "read_image", Arguments: { path: pngPath } }) });
    assert.equal(fmtRi.kind, "read");
    assert.ok(fmtRi.title.includes("clay_34.png"), `unexpected read_image title: ${fmtRi.title}`);
  } finally {
    host.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- 20. T3McpClient Streamable HTTP client (JSON + SSE, session headers, config extraction) ---
await test("T3McpClient speaks Streamable HTTP MCP (JSON & SSE) and extracts session configs", async () => {
  const http = require("node:http");
  const { T3McpClient, extractT3McpConfig } = require("./lib/t3mcp");

  // Config extraction from ACP stdio bridge descriptor and HTTP descriptor
  const cfgFromStdio = extractT3McpConfig(
    [
      {
        name: "t3-code",
        command: "t3.exe",
        args: ["acp-mcp-bridge"],
        env: [
          { name: "T3_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9999/mcp" },
          { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer tok-stdio" },
        ],
      },
    ],
    {},
  );
  assert.deepEqual(cfgFromStdio, { endpoint: "http://127.0.0.1:9999/mcp", authorization: "Bearer tok-stdio" });

  const cfgFromHttp = extractT3McpConfig(
    [{ type: "http", name: "t3-code", url: "http://127.0.0.1:9998/mcp", headers: [{ name: "Authorization", value: "Bearer tok-http" }] }],
    {},
  );
  assert.deepEqual(cfgFromHttp, { endpoint: "http://127.0.0.1:9998/mcp", authorization: "Bearer tok-http" });

  // Live local mock Streamable HTTP MCP server (tests both JSON and text/event-stream responses)
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      assert.equal(req.headers.authorization, "Bearer secret-t3");
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, tool: msg.params && msg.params.name, sid: req.headers["mcp-session-id"] || null });
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mcp_ses_1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "t3-mock" } } }));
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "tools/call" && msg.params.name === "orchestrator_capabilities") {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "mcp_ses_1" });
        const payload = {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            structuredContent: {
              inheritedProviderInstanceId: "gemini-task-mode",
              providers: [{ providerInstanceId: "gemini-task-mode", canRunChildTask: true, models: [{ id: "gemini-neon" }, { id: "gemini-carbon" }] }],
            },
            content: [{ type: "text", text: "{}" }],
          },
        };
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        return;
      }
      if (msg.method === "tools/call" && msg.params.name === "delegate_task") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              structuredContent: {
                taskId: "dt_101",
                childThreadId: "thr_101",
                link: "[Child 101](t3://thread/thr_101)",
                status: "running",
                workState: "working",
              },
              content: [],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = server.address().port;
    const client = new T3McpClient({ endpoint: `http://127.0.0.1:${port}/mcp`, authorization: "Bearer secret-t3" });
    const caps = await client.getCapabilities();
    assert.equal(caps.inheritedProviderInstanceId, "gemini-task-mode");
    const del = await client.delegateTask({ task: "Audit parser", title: "Audit", role: "research" });
    assert.equal(del.taskId, "dt_101");
    assert.equal(del.link, "[Child 101](t3://thread/thr_101)");
    assert.equal(seen[2].sid, "mcp_ses_1", "must propagate mcp-session-id header after initialize");
  } finally {
    server.close();
  }
});

// --- 21. Ultracode mode for Carbon & Neon via T3 delegate_task (parallel waves, barrier, review, cancel, direct fallback) ---
await test("Ultracode mode orchestrates Carbon & Neon via T3 delegate_task with reactive wakeups, review waves, and recursion guard", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "glmcp-ultracode-"));
  const delegatedCalls = [];
  const statusCalls = [];
  const cancelCalls = [];

  const mockT3Mcp = {
    isAvailable: () => true,
    async getCapabilities() {
      return {
        inheritedProviderInstanceId: "gemini-task-mode",
        inheritedModel: "gemini-carbon",
        providers: [
          {
            providerInstanceId: "gemini-task-mode",
            displayName: "Gravity Well",
            canRunChildTask: true,
            models: [{ id: "gemini-neon" }, { id: "gemini-carbon" }],
          },
        ],
      };
    },
    async delegateTask(args) {
      const idx = delegatedCalls.length + 1;
      delegatedCalls.push(args);
      return {
        taskId: `dt_${idx}`,
        childThreadId: `thr_${idx}`,
        link: `[${args.title}](t3://thread/thr_${idx})`,
        status: "running",
        workState: "working",
      };
    },
    async getTaskStatus(taskId) {
      statusCalls.push(taskId);
      return {
        taskId,
        status: "completed",
        workState: "result_available",
        summary: `Full overflow result for ${taskId}: all parser tests pass.`,
      };
    },
    async cancelTask(taskId, reason) {
      cancelCalls.push({ taskId, reason });
      return { taskId, status: "cancel_requested" };
    },
  };

  let robinTurn = 0;
  const orchestratorCalls = [];
  class UltracodeMockRobin {
    async chat(prompt, _onEvent = {}, opts = {}) {
      orchestratorCalls.push({ modeId: opts.modeId, modeEnum: opts.modeEnum, noChip: opts.noChip, prompt });
      robinTurn++;
      // Turn 1: Carbon Ultracode intake -> delegate 2 parallel subagents (Carbon + Neon)
      if (robinTurn === 1) {
        return {
          text: [
            "DECISION: delegate",
            "PLAN: Split parser refactor and test audit into 2 parallel subagents.",
            "SUBAGENTS:",
            "```json",
            JSON.stringify([
              { id: "impl-parser", title: "Refactor parser", role: "implementation", model: "carbon", isolation: "worktree", prompt: "Refactor parser module." },
              { id: "audit-tests", title: "Audit test coverage", role: "research", model: "neon", isolation: "shared", prompt: "Audit all test files." },
            ]),
            "```",
          ].join("\n"),
          conversationId: "c_uc_carbon",
          uuid: "U-UC-1",
        };
      }
      // Turn 2: Wave 1 review -> launch Wave 2 independent review subagent
      if (robinTurn === 2) {
        assert.ok(prompt.includes("Refactor parser"), "review must include child 1");
        assert.ok(prompt.includes("Full overflow result for dt_2"), "review must include task_status overflow summary for child 2");
        return {
          text: [
            "DECISION: delegate",
            "PLAN: Run independent verification review on the refactored parser.",
            "SUBAGENTS:",
            "```json",
            JSON.stringify([
              { id: "verify-review", title: "Independent review", role: "review", model: "neon", isolation: "shared", prompt: "Review parser diff and tests." },
            ]),
            "```",
          ].join("\n"),
          conversationId: "c_uc_carbon",
          uuid: "U-UC-1",
        };
      }
      // Turn 3: Wave 2 review -> done with final synthesis
      if (robinTurn === 3) {
        assert.ok(prompt.includes("Independent review"), "Wave 2 review must include child 3");
        return {
          text: "DECISION: done\nRESPONSE:\n## Ultracode Complete\n\nRefactored parser via [Refactor parser](t3://thread/thr_1) and verified cleanly.",
          conversationId: "c_uc_carbon",
          uuid: "U-UC-1",
        };
      }
      // Turn 4 (Neon /ultracode trivial direct test)
      if (robinTurn === 4) {
        return {
          text: "DECISION: direct\nPLAN: Simple 1-line question, no subagents needed.",
          conversationId: "c_uc_neon_direct",
          uuid: "U-UC-2",
        };
      }
      // Direct fallback execution answer
      return { text: "Direct Neon answer: 42.", conversationId: "c_neon_direct", uuid: "U-ND", toolCalls: 0 };
    }
  }

  try {
    const srv = new AcpServer({
      auth: { getToken: async () => "fake" },
      Robin: UltracodeMockRobin,
      dataDir: tmpData,
      log: () => {},
      t3McpClient: mockT3Mcp,
    });
    const events = [];
    srv.out = (obj) => events.push(obj);

    // 1) Create session on gemini-carbon and toggle ultracode=true via session/set_config_option
    srv.handle({ id: 1, method: "session/new", params: { cwd: process.cwd(), modelId: "gemini-carbon" } });
    const newReply = events.find((e) => e.id === 1);
    const sid = newReply.result.sessionId;
    const ucOptInit = newReply.result.configOptions.find((o) => o.id === "ultracode");
    assert.equal(ucOptInit && ucOptInit.type, "boolean", "ultracode configOption must be boolean");
    assert.equal(ucOptInit && ucOptInit.currentValue, false);

    srv.handle({ id: 2, method: "session/set_config_option", params: { sessionId: sid, configId: "ultracode", type: "boolean", value: true } });
    const cfgReply = events.find((e) => e.id === 2);
    assert.equal(cfgReply.result.configOptions.find((o) => o.id === "ultracode").currentValue, true);

    // 2) Turn 1: User starts Ultracode on Carbon -> delegates 2 T3 tasks in parallel and yields end_turn
    await srv.prompt(3, { sessionId: sid, prompt: [{ type: "text", text: "Refactor the parser and audit all test coverage" }] });
    assert.equal(orchestratorCalls[0].modeEnum, 8, "Carbon Ultracode intake must run on Carbon modeEnum=8");
    assert.equal(orchestratorCalls[0].noChip, true);
    assert.equal(delegatedCalls.length, 2, "Wave 1 must launch 2 parallel T3 delegate_task calls");
    assert.equal(delegatedCalls[0].mode, "async", "Ultracode must delegate asynchronously (no polling)");
    assert.equal(delegatedCalls[0].isolation, "worktree");
    assert.equal(delegatedCalls[0].target.model, "gemini-carbon");
    assert.equal(delegatedCalls[1].target.model, "gemini-neon");
    assert.ok(
      delegatedCalls.every((d) => d.target.options.some((o) => o.id === "ultracode" && o.value === false)),
      "every delegated child must explicitly disable ultracode to prevent recursion",
    );
    assert.equal(srv.store.get(sid).ultracodeState.active, true);

    // 3) Turn 2: Partial wakeup (only dt_1 finished) -> must NOT review or poll yet!
    await srv.prompt(4, {
      sessionId: sid,
      prompt: [{ type: "text", text: "Delegated task dt_1 (Refactor parser) in child thread thr_1 [completed]:\nParser refactored cleanly." }],
    });
    assert.equal(robinTurn, 1, "partial wakeup must wait reactively for remaining sibling without calling orchestrator");
    assert.equal(statusCalls.length, 0, "must never poll task_status on running tasks");

    // 4) Turn 3: Second wakeup (dt_2 finished with overflow notice) -> fetches task_status ONCE -> launches Wave 2!
    await srv.prompt(5, {
      sessionId: sid,
      prompt: [{ type: "text", text: "Delegated task dt_2 (Audit test coverage) in child thread thr_2 [completed]. Use task_status with taskId dt_2 to read the result." }],
    });
    assert.deepEqual(statusCalls, ["dt_2"], "must fetch task_status once for overflow result");
    assert.equal(delegatedCalls.length, 3, "Wave 2 review must launch 3rd fresh delegate_task");
    assert.equal(srv.store.get(sid).ultracodeState.wave, 2);

    // 5) Turn 4: Wave 2 wakeup -> final synthesis citing all child thread links verbatim!
    const preFinalLen = events.length;
    await srv.prompt(6, {
      sessionId: sid,
      prompt: [{ type: "text", text: "Delegated task dt_3 (Independent review) in child thread thr_3 [completed]:\nLGTM, zero defects." }],
    });
    assert.equal(srv.store.get(sid).ultracodeState.active, false, "completed Ultracode run must deactivate state");
    const finalMsg = events
      .slice(preFinalLen)
      .filter((e) => e.method === "session/update" && e.params.update.sessionUpdate === "agent_message_chunk" && /^msg_/.test(e.params.update.messageId || ""))
      .map((e) => e.params.update.content.text)
      .join("");
    assert.ok(finalMsg.includes("## Ultracode Complete"), "must emit synthesized response");
    assert.ok(finalMsg.includes("[Refactor parser](t3://thread/thr_1)"), "must preserve child 1 link");
    assert.ok(finalMsg.includes("[Audit test coverage](t3://thread/thr_2)"), "must append missing child 2 link verbatim");
    assert.ok(finalMsg.includes("[Independent review](t3://thread/thr_3)"), "must append missing child 3 link verbatim");

    // 6) /ultracode on gemini-neon with DECISION: direct falls through cleanly to direct Neon without delegating
    srv.handle({ id: 7, method: "session/new", params: { cwd: process.cwd(), modelId: "gemini-neon" } });
    const sidNeon = events.find((e) => e.id === 7).result.sessionId;
    const origEnqueue = bridge.enqueueTask;
    bridge.enqueueTask = () => null;
    try {
      await srv.prompt(8, { sessionId: sidNeon, prompt: [{ type: "text", text: "/ultracode what is 6 * 7?" }] });
    } finally {
      bridge.enqueueTask = origEnqueue;
    }
    assert.equal(orchestratorCalls[3].modeEnum, 3, "Neon /ultracode intake must run on Neon modeEnum=3");
    assert.equal(delegatedCalls.length, 3, "DECISION: direct must not spawn any delegate_task");

    // 7) session/cancel cancels active delegated tasks
    srv.store.update(sid, {
      ultracodeState: {
        active: true,
        orchestratorModelId: "gemini-carbon",
        wave: 1,
        tasks: { dt_99: { id: "w", taskId: "dt_99", title: "Active child", status: "running", wave: 1 } },
      },
    });
    srv.handle({ id: 9, method: "session/cancel", params: { sessionId: sid } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cancelCalls.length, 1);
    assert.equal(cancelCalls[0].taskId, "dt_99");
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

console.log(`\nSummary: ${passed} passed, 0 failed`);
