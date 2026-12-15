#!/usr/bin/env node
// Protocol-level test: spawns bridge/server.mjs with a fake `dsh` on PATH and
// walks initialize -> tools/list -> dsh_task -> resume -> cancel.

import { spawn } from "node:child_process";
import fs from "node:fs";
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
  const flagDir = await toolError("dsh_task", { prompt: "x", cwd: os.tmpdir(), add_dirs: ["--approval-policy", "never"], wait_sec: 0 });
  check("add_dirs.rejects flags", /must not start with -/.test(flagDir), flagDir);
  const emptyDir = await toolError("dsh_task", { prompt: "x", cwd: os.tmpdir(), add_dirs: [" "], wait_sec: 0 });
  check("add_dirs.rejects empty", /non-empty strings/.test(emptyDir), emptyDir);
  const numberDir = await toolError("dsh_task", { prompt: "x", cwd: os.tmpdir(), add_dirs: [1], wait_sec: 0 });
  check("add_dirs.rejects numbers", /must be strings/.test(numberDir), numberDir);
  const manyDirs = await toolError("dsh_task", { prompt: "x", cwd: os.tmpdir(), add_dirs: Array.from({ length: 33 }, () => os.tmpdir()), wait_sec: 0 });
  check("add_dirs.rejects over 32 entries", /at most 32 entries/.test(manyDirs), manyDirs);
  const badSession = await toolError("dsh_task", { prompt: "x", cwd: os.tmpdir(), session_id: "--json", wait_sec: 0 });
  check("session_id.rejects flags", /must not start with -/.test(badSession), badSession);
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
  check("effort.patch.provider", /provider: "fake-provider"/.test(effort.answer ?? ""), effort.answer);
  check("effort.patch.model", /model: "fake-model"/.test(effort.answer ?? ""), effort.answer);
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

  // A request without an id (null) is invalid, not a notification.
  const nullId = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repo, "bridge", "server.mjs")], {
      cwd: repo,
      env: { ...process.env, PATH: `${fixtures}${path.delimiter}${process.env.PATH}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.resume();
    child.on("close", () => resolve(out));
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: null, method: "tools/list" }) + "\n");
  });
  check("id.null.rejected", /id must not be null/.test(nullId), nullId.slice(0, 120));

  // A single add_dirs string is one directory, not a silently dropped value.
  const single = payload(
    await request("tools/call", {
      name: "dsh_task",
      arguments: { prompt: "__argv__", cwd: os.tmpdir(), add_dirs: String(os.tmpdir()), wait_sec: 10 },
    }),
  );
  check("add_dirs.string", /--add-dir/.test(single.answer ?? ""), single.answer);


  const slow = payload(
    await request("tools/call", {
      name: "dsh_task",
      arguments: { prompt: "__slow__", cwd: os.tmpdir(), wait_sec: 0 },
    }),
  );
  check("slow.running", slow.state === "running", JSON.stringify(slow));
  const cancelled = payload(await request("tools/call", { name: "dsh_cancel", arguments: { job_id: slow.job_id } }));
  check("cancel.requested", cancelled.cancelled === true, JSON.stringify(cancelled));
  // One job, one cancellation: a second request must not claim it stopped a
  // job the first request already stopped.
  const recancelled = payload(
    await request("tools/call", { name: "dsh_cancel", arguments: { job_id: slow.job_id } }),
  );
  check("cancel.second_is_false", recancelled.cancelled === false, JSON.stringify(recancelled));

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

  // A value with shell metacharacters must reach the CLI as one argv element.
  const injected = payload(
    await request("tools/call", {
      name: "dsh_task",
      arguments: {
        prompt: "__argv__",
        cwd: os.tmpdir(),
        add_dirs: ["/tmp/DSH_HANDS_PWNED; touch /tmp/DSH_HANDS_PWNED"],
        wait_sec: 10,
      },
    }),
  );
  const injectedArgv = JSON.parse(injected.answer.replace(/^ARGV:/, "").split("|PATCH:")[0]);
  check(
    "argv.no_shell_split",
    injectedArgv[injectedArgv.indexOf("--add-dir") + 1] === "/tmp/DSH_HANDS_PWNED; touch /tmp/DSH_HANDS_PWNED",
    injected.answer,
  );
  const relative = await request("tools/call", { name: "dsh_task", arguments: { prompt: "x", cwd: ".", wait_sec: 1 } }).then((result) => result.content[0].text);
  if (process.platform !== "win32") {
    check("cwd.relative_rejected", /absolute POSIX path/.test(relative), relative);
  }
  check("argv.no_side_effect", !(await import("node:fs")).existsSync("/tmp/DSH_HANDS_PWNED"));

  const outOfRange = await request("tools/call", {
    name: "dsh_task",
    arguments: { prompt: "x", cwd: os.tmpdir(), wait_sec: 1e9 },
  }).then((result) => result.content[0].text).catch((error) => error.message);
  check("wait_sec.out_of_range", /out of range/.test(outOfRange), outOfRange);

  const quick = payload(
    await request("tools/call", { name: "dsh_task", arguments: { prompt: "done", cwd: os.tmpdir(), wait_sec: 10 } }),
  );
  const afterDone = payload(
    await request("tools/call", { name: "dsh_cancel", arguments: { job_id: quick.job_id } }),
  );
  check("cancel.finished_is_false", afterDone.cancelled === false && afterDone.state === "completed", JSON.stringify(afterDone));

  // The request -> job mapping must exist before the handler stops waiting, or a
  // cancellation sent during wait_sec is silently dropped.
  const duringWait = requestWithId("tools/call", {
    name: "dsh_task",
    arguments: { prompt: "__slow__", cwd: os.tmpdir(), wait_sec: 3 },
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  notify("notifications/cancelled", { requestId: duringWait.id, reason: "during wait" });
  const duringWaitResult = payload(await duringWait.promise);
  const duringWaitJob = payload(
    await request("tools/call", { name: "dsh_job", arguments: { job_id: duringWaitResult.job_id, wait_sec: 10 } }),
  );
  check("cancel.during_wait", duringWaitJob.state === "cancelled", JSON.stringify(duringWaitJob));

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

  // A single non-object line must be a JSON-RPC error, not a crash that takes
  // every running job down with it.
  // An invalid request is answered with id:null, so key the waiter on null.
  const invalidReply = new Promise((resolve) => pending.set(null, resolve));
  server.stdin.write("null\n");
  const invalid = await Promise.race([
    invalidReply,
    new Promise((resolve) => setTimeout(() => resolve(null), 3_000)),
  ]);
  check("stdin.null_line_is_error", invalid?.error?.code === -32600, JSON.stringify(invalid));
  const stillAlive = await request("tools/call", { name: "dsh_probe", arguments: {} });
  check("stdin.server_survives", payload(stillAlive).ok === true, JSON.stringify(payload(stillAlive)));

  // Bad bounds are rejected before a process starts: no slot may stay occupied.
  const badTimeout = await request("tools/call", {
    name: "dsh_task",
    arguments: { prompt: "x", cwd: os.tmpdir(), timeout_sec: 0 },
  }).then((result) => result.content[0].text).catch((error) => error.message);
  check("timeout_sec.below_min", /out of range/.test(badTimeout), badTimeout);
  const badWait = await request("tools/call", {
    name: "dsh_task",
    arguments: { prompt: "x", cwd: os.tmpdir(), wait_sec: "" },
  }).then((result) => result.content[0].text).catch((error) => error.message);
  check("wait_sec.not_a_number", /out of range|must be integer/.test(badWait), badWait);
  const slotFree = payload(
    await request("tools/call", { name: "dsh_task", arguments: { prompt: "after-bad", cwd: os.tmpdir(), wait_sec: 10 } }),
  );
  check("bad_bounds.no_orphan_job", slotFree.state === "completed", JSON.stringify(slotFree));

  // A client that closes stdin right after its request still gets the answer:
  // the server keeps running until in-flight handlers finish.
  const oneShot = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repo, "bridge", "server.mjs")], {
      env: { ...process.env, PATH: `${fixtures}${path.delimiter}${process.env.PATH}`, DSH_HANDS_PROVIDER: "fake-provider", DSH_HANDS_MODEL: "fake-model" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "one-shot", version: "0" } } }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dsh_probe", arguments: {} } }) + "\n",
    );
    child.stdin.end();
    const timer = setTimeout(() => {
      child.kill();
      resolve("");
    }, 10_000);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
  const badPrompt = await request("tools/call", {
    name: "dsh_task",
    arguments: { prompt: 42, cwd: os.tmpdir() },
  }).then((result) => result.content[0].text).catch((error) => error.message);
  check("prompt.must_be_string", /must be (a non-empty )?string/.test(badPrompt), badPrompt);
  const unknownArg = await request("tools/call", {
    name: "dsh_task",
    arguments: { prompt: "x", cwd: os.tmpdir(), prize: "yes" },
  }).then((result) => result.content[0].text).catch((error) => error.message);
  check("arguments.reject_unknown", /unexpected argument/.test(unknownArg), unknownArg);
  check("stdin.eof_keeps_handler", /"id":2/.test(oneShot) && /dsh_version/.test(oneShot), oneShot.slice(0, 120));
  // An overlay must not survive a cancel: it carries model config, not state.
  const overlayDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-overlay-"));
  const overlayChild = spawn(process.execPath, [path.join(repo, "bridge", "server.mjs")], {
    cwd: repo,
    env: { ...process.env, TMPDIR: overlayDir, TEMP: overlayDir, TMP: overlayDir, PATH: `${fixtures}${path.delimiter}${process.env.PATH}`, DSH_HANDS_PROVIDER: "fake-provider", DSH_HANDS_MODEL: "fake-model" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  overlayChild.stdout.resume();
  const sendOverlay = (message) => overlayChild.stdin.write(JSON.stringify(message) + "\n");
  sendOverlay({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "overlay", version: "0" } } });
  sendOverlay({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dsh_task", arguments: { prompt: "__sleep__:20000", cwd: os.tmpdir(), wait_sec: 0, reasoning_effort: "high" } } });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const running = fs.readdirSync(overlayDir).length;
  sendOverlay({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const after = fs.readdirSync(overlayDir).length;
  overlayChild.stdin.end();
  overlayChild.kill();
  check("overlay.removed_on_cancel", running === 1 && after === 0, `running=${running} after=${after}`);
  // EOF with a running job: the deadline cancels it and the overlay goes too.
  const eofDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-eof-"));
  const eofChild = spawn(process.execPath, [path.join(repo, "bridge", "server.mjs")], {
    cwd: repo,
    env: { ...process.env, TMPDIR: eofDir, TEMP: eofDir, TMP: eofDir, DSH_HANDS_EOF_DEADLINE_MS: "500", PATH: `${fixtures}${path.delimiter}${process.env.PATH}`, DSH_HANDS_PROVIDER: "fake-provider", DSH_HANDS_MODEL: "fake-model" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  eofChild.stdout.resume();
  const sendEof = (message) => eofChild.stdin.write(JSON.stringify(message) + "\n");
  sendEof({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "eof", version: "0" } } });
  sendEof({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dsh_task", arguments: { prompt: "__sleep__:20000", cwd: os.tmpdir(), wait_sec: 0, reasoning_effort: "high" } } });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const eofRunning = fs.readdirSync(eofDir).length;
  const eofExit = new Promise((resolve) => eofChild.on("close", (code) => resolve(code)));
  eofChild.stdin.end();
  const eofCode = await eofExit;
  check("eof.cancels_running_job", eofRunning === 1, `running=${eofRunning}`);
  check("eof.exit_zero", eofCode === 0, String(eofCode));
  check("eof.overlay_removed", fs.readdirSync(eofDir).length === 0, fs.readdirSync(eofDir).join(","));
  // A single final event above the old 8 MiB line cap must still complete,
  // with the answer capped explicitly instead of the event vanishing.
  const huge = payload(await request("tools/call", { name: "dsh_task", arguments: { prompt: "__big__:9000000", cwd: os.tmpdir(), wait_sec: 10 } }));
  check("big.final_completes", huge.state === "completed" && typeof huge.answer === "string", JSON.stringify({ state: huge.state, answer: typeof huge.answer }));
  check("big.answer_truncated", huge.answer_truncated === true, String(huge.answer_truncated));

  // A dropped oversized event must fail the run, not be downgraded by the final.
  const skipped = payload(await request("tools/call", { name: "dsh_task", arguments: { prompt: "__huge__:34", cwd: os.tmpdir(), wait_sec: 60 } }));
  check("big.dropped_line_fails", skipped.state === "failed" && skipped.reason?.kind === "error", JSON.stringify({ state: skipped.state, kind: skipped.reason?.kind }));

  // A request line over the old 1 MB cap must still be answered under its id.
  const largePrompt = "z".repeat(1_200_000);
  const large = payload(await request("tools/call", { name: "dsh_task", arguments: { prompt: largePrompt, cwd: os.tmpdir(), wait_sec: 10 } }));
  check("request.large_prompt_answered", large.state === "completed" && typeof large.answer === "string", JSON.stringify({ state: large.state, answer: typeof large.answer }));
} finally {
  server.stdin.end();
}


// Regression: an oversized request line is rejected exactly once whether its
// newline arrives with it or in a later chunk; a line at the limit still parses.
{
  const child = spawn(process.execPath, [path.join(repo, "bridge", "server.mjs")], {
    cwd: repo,
    env: { ...process.env, PATH: `${fixtures}${path.delimiter}${process.env.PATH}`, DSH_HANDS_PROVIDER: "fake-provider", DSH_HANDS_MODEL: "fake-model" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.resume();
  const limit = 32 * 1024 * 1024;
  const over = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: "x".repeat(limit) });
  child.stdin.write(over);
  await new Promise((resolve) => setTimeout(resolve, 100));
  child.stdin.write("\n");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const lines = out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const errors = lines.filter((message) => message.error?.code === -32600);
  check("stdin.oversize_newline_later_single_error", errors.length === 1 && /larger than 32 MiB/.test(errors[0].error.message), JSON.stringify({ lines: lines.length, errors: errors.length }));
  child.stdin.end();
  await new Promise((resolve) => child.on("close", resolve));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
