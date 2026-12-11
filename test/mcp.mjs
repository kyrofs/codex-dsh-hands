#!/usr/bin/env node
// Protocol-level test: spawns bridge/server.mjs with a fake `dsh` on PATH and
// walks initialize -> tools/list -> dsh_task -> resume -> cancel.

import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const fixtures = path.join(here, "fixtures");

const server = spawn(process.execPath, [path.join(repo, "bridge", "server.mjs")], {
  cwd: repo,
  env: {
    ...process.env,
    PATH: `${fixtures}${path.delimiter}${process.env.PATH}`,
    BRIDGE_MAX_FINISHED: "2",
    // Keep the selection lookup offline in tests; the real bridge reads the profile dump.
    DSH_HANDS_PROVIDER: "fake-provider",
    DSH_HANDS_MODEL: "fake-model",
  },
  stdio: ["pipe", "pipe", "pipe"],
  detached: false,
});

server.stderr.setEncoding("utf8");
server.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));

let buffer = "";
const pending = new Map();
let nextId = 1;

server.stdout.setEncoding("utf8");
server.stdout.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const resolve = pending.get(message.id);
    if (!resolve) continue;
    pending.delete(message.id);
    resolve(message);
  }
});

function requestWithId(method, params) {
  const id = nextId++;
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 30_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    });
  });
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return { id, promise };
}

function request(method, params) {
  return requestWithId(method, params).promise;
}

function notify(method, params) {
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

function payload(result) {
  if (result.isError) throw new Error(result.content[0].text);
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

async function toolError(name, args) {
  const result = await request("tools/call", { name, arguments: args });
  return result.isError ? result.content[0].text : "";
}

const checks = [];
function check(name, condition, detail = "") {
  checks.push({ name, ok: Boolean(condition), detail });
  if (!condition) console.error(`FAIL ${name} ${detail}`);
}

try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  check("initialize.serverInfo", init.serverInfo.name === "codex-dsh-hands", init.serverInfo.name);

  check("initialize.instructions", typeof init.instructions === "string" && init.instructions.length > 40, init.instructions);

  const list = await request("tools/list", {});
  const byTool = new Map(list.tools.map((tool) => [tool.name, tool]));
  check("tools.annotations", list.tools.every((tool) => tool.annotations && typeof tool.annotations.readOnlyHint === "boolean"));
  check("tools.task.destructive", byTool.get("dsh_task").annotations.destructiveHint === true);
  check("tools.probe.readonly", byTool.get("dsh_probe").annotations.readOnlyHint === true);
  check("tools.outputSchema", list.tools.every((tool) => tool.outputSchema?.type === "object"));
  check(
    "tools.job_id.description",
    (byTool.get("dsh_job").inputSchema.properties.job_id.description ?? "").length > 10,
  );
  const names = list.tools.map((tool) => tool.name).sort();
  check("tools/list", JSON.stringify(names) === JSON.stringify(["dsh_cancel", "dsh_job", "dsh_probe", "dsh_task"]), names);

  const probeResult = await request("tools/call", { name: "dsh_probe", arguments: {} });
  const probe = payload(probeResult);
  check(
    "probe.structured_matches_text",
    JSON.stringify(probeResult.structuredContent) === JSON.stringify(JSON.parse(probeResult.content[0].text)),
  );
  check("probe.ok", probe.ok === true, JSON.stringify(probe));
  check("probe.version", /fake/.test(probe.dsh_version ?? ""), probe.dsh_version);
  const badCwd = await toolError("dsh_task", { prompt: "x", cwd: "/definitely/not/here" });
  check("dsh_task.bad_cwd", /does not exist|must be a Windows path/.test(badCwd), badCwd);

  const task = payload(
    await request("tools/call", {
      name: "dsh_task",
      arguments: { prompt: "hello", cwd: os.tmpdir(), approval_policy: "never", wait_sec: 10 },
    }),
  );
  check("task.completed", task.state === "completed", JSON.stringify(task));
  check("task.answer", task.answer === "FAKE_DSH_ANSWER(hello) [mode=default approval=never]", task.answer);
  check("task.session", task.session_id === "fake-session-1", task.session_id);
  check("task.tool_calls", task.tool_calls === 1, task.tool_calls);

  const effort = payload(
    await request("tools/call", {
      name: "dsh_task",
      arguments: { prompt: "__args__", cwd: os.tmpdir(), reasoning_effort: "high", wait_sec: 10 },
    }),
  );
  check("effort.patch.flag", /--patch \S+/.test(effort.answer ?? ""), effort.answer);
  check("effort.reported", effort.reasoning_effort === "high", effort.reasoning_effort);
  check("effort.patch.provider", /provider: fake-provider/.test(effort.answer ?? ""), effort.answer);
  check("effort.patch.model", /model: fake-model/.test(effort.answer ?? ""), effort.answer);
  check("effort.patch.level", /reasoningEffort: high/.test(effort.answer ?? ""), effort.answer);

  let invalidEffort = null;
  try {
    payload(
      await request("tools/call", {
        name: "dsh_task",
        arguments: { prompt: "x", cwd: os.tmpdir(), reasoning_effort: "insane" },
      }),
    );
  } catch (error) {
    invalidEffort = error.message;
  }
  check("effort.invalid", /reasoning_effort must be one of/.test(invalidEffort ?? ""), invalidEffort);

  const resumed = payload(
    await request("tools/call", {
      name: "dsh_task",
      arguments: { prompt: "again", cwd: os.tmpdir(), session_id: "fake-session-1", wait_sec: 10 },
    }),
  );
  check("resume.answer", resumed.answer === "DSH_RESUMED:fake-session-1:again [mode=default approval=ask]", resumed.answer);

  const failed = payload(
    await request("tools/call", {
      name: "dsh_task",
      arguments: { prompt: "__fail__", cwd: os.tmpdir(), wait_sec: 10 },
    }),
  );
  check("error.reason", failed.answer === "dsh error: boom", JSON.stringify(failed));
  check("error.state", failed.state === "failed", failed.state);

  const slow = payload(
    await request("tools/call", {
      name: "dsh_task",
      arguments: { prompt: "__slow__", cwd: os.tmpdir(), wait_sec: 0 },
    }),
  );
  check("slow.running", slow.state === "running", JSON.stringify(slow));
  const cancelled = payload(await request("tools/call", { name: "dsh_cancel", arguments: { job_id: slow.job_id } }));
  check("cancel.requested", cancelled.cancelled === true, JSON.stringify(cancelled));

  const finished = payload(
    await request("tools/call", { name: "dsh_job", arguments: { job_id: slow.job_id, wait_sec: 10 } }),
  );
  check("cancel.final", finished.state === "cancelled", JSON.stringify(finished));

  // MCP cancellation names a JSON-RPC request id, not a job id: make sure the
  // bridge maps one to the other.
  const slow2 = requestWithId("tools/call", {
    name: "dsh_task",
    arguments: { prompt: "__slow__", cwd: os.tmpdir(), wait_sec: 0 },
  });
  const slow2Job = payload(await slow2.promise);
  check("slow2.running", slow2Job.state === "running", JSON.stringify(slow2Job));
  notify("notifications/cancelled", { requestId: slow2.id, reason: "test cancellation" });
  const viaNotification = payload(
    await request("tools/call", { name: "dsh_job", arguments: { job_id: slow2Job.job_id, wait_sec: 10 } }),
  );
  check("cancel.notification", viaNotification.state === "cancelled", JSON.stringify(viaNotification));

  // Finished jobs are retained for polling, but only the last BRIDGE_MAX_FINISHED
  // (2 in this test) — otherwise a long-lived server leaks memory.
  const retention = [];
  for (let i = 0; i < 4; i += 1) {
    const entry = payload(
      await request("tools/call", { name: "dsh_task", arguments: { prompt: `run-${i}`, cwd: os.tmpdir(), wait_sec: 10 } }),
    );
    retention.push(entry.job_id);
  }
  let pruned = null;
  try {
    payload(await request("tools/call", { name: "dsh_job", arguments: { job_id: retention[0], wait_sec: 0 } }));
  } catch (error) {
    pruned = error.message;
  }
  check("retention.prunes_oldest", /unknown job_id/.test(pruned ?? ""), pruned);
  const latest = payload(
    await request("tools/call", { name: "dsh_job", arguments: { job_id: retention[3], wait_sec: 0 } }),
  );
  check("retention.keeps_latest", latest.job_id === retention[3], latest.job_id);
} finally {
  server.stdin.end();
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
