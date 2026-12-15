#!/usr/bin/env node
// codex-dsh-hands — MCP server that gives Codex hands on the Linux box where
// dsh lives. Runs on the Linux side (node server.mjs), spawned by Codex on
// Windows through ssh.
//
// Tools: dsh_probe, dsh_task, dsh_job, dsh_cancel.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { JobRunner, log, serve, spawnable } from "./core.mjs";

const NAME = "codex-dsh-hands";
const VERSION = "0.1.17";
const MAX_MESSAGE = 200_000;
const APPROVAL_POLICIES = ["ask", "never"];
// Levels declared per model in the headless profile's llm-pi-ai route.
const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const PROBE_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean", description: "Whether dsh answered --version on this host." },
    dsh_version: { type: ["string", "null"] },
    error: { type: ["string", "null"] },
    platform: { type: "string" },
    arch: { type: "string" },
    node: { type: "string" },
    pid: { type: "integer" },
    cwd: { type: "string" },
    default_workspace: { type: "string" },
    dsh_home: { type: ["string", "null"] },
    probe_ms: { type: "integer" },
  },
  required: ["ok"],
};

const JOB_SCHEMA = {
  type: "object",
  properties: {
    job_id: { type: "string", description: "Identifier to poll with dsh_job or stop with dsh_cancel." },
    state: { type: "string", enum: ["running", "completed", "failed", "cancelled"] },
    label: { type: "string" },
    exit_code: { type: ["integer", "null"] },
    duration_ms: { type: "integer" },
    error: { type: ["string", "null"] },
    cancel_reason: { type: ["string", "null"] },
    answer: { type: "string", description: "dsh's final message for the turn." },
    answer_truncated: { type: "boolean", description: "Answer exceeded the 200000-character cap and was cut." },
    session_id: { type: "string", description: "Pass to session_id to continue the same dsh session." },
    reasoning_effort: { type: "string", description: "Effort level this task requested, when set." },
    reason: { type: "object", description: "Normalised final reason: {kind, message}." },
    tool_calls: { type: "integer" },
    last_tool: { type: "string" },
    stderr_tail: { type: "string" },
  },
  required: ["job_id", "state"],
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const RUNS_TASK = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const CANCELS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const runner = new JobRunner();

// A bridge that dies must not leave detached dsh runs behind: cancel them and
// give the kills two seconds before the process leaves.
let shuttingDown = false;
const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  killCaptures();
  const running = [...runner.jobs.values()].filter((job) => job.state === "running");
  for (const job of running) runner.cancel(job, `signal ${signal}`);
  setTimeout(() => process.exit(0), running.length ? 2_000 : 0).unref?.();
  if (!running.length) process.exit(0);
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => shutdown(signal));

function defaultWorkspace() {
  return process.env.DSH_HANDS_WORKSPACE || process.cwd();
}

const activeCaptures = new Set();

// Overlays are removed on the job's exit event; a bridge that dies before the
// event still owns them, so shutdown removes whatever is left.
const overlays = new Set();

function killCaptures() {
  for (const child of activeCaptures) {
    try {
      if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
      else child.kill();
    } catch {
      // Already gone.
    }
  }
  activeCaptures.clear();
}

function runCapture(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const spawnArgs = spawnable(cmd, args);
    const child = spawn(spawnArgs.cmd, spawnArgs.args, {
      ...spawnArgs.options,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      // The timeout kills the group; it must exist as a group first.
      detached: process.platform !== "win32",
    });
    let settled = false;
    activeCaptures.add(child);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      activeCaptures.delete(child);
      resolve(result);
    };
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // A probe or a config dump is not where unbounded output is useful: cap
    // both streams so a broken binary cannot exhaust the bridge.
    const CAPTURE_LIMIT = 1 << 20;
    let capped = false;
    const capture = (current, chunk) => {
      if (current.length >= CAPTURE_LIMIT) {
        capped = true;
        return current;
      }
      const next = current + chunk;
      if (next.length > CAPTURE_LIMIT) capped = true;
      return next.slice(0, CAPTURE_LIMIT);
    };
    child.stdout.on("data", (chunk) => {
      stdout = capture(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = capture(stderr, chunk);
    });
    // A killed child may never emit close (a stuck grandchild keeps the pipe),
    // so the timeout settles the promise itself instead of hanging the tool.
    const timer = setTimeout(() => {
      // dsh spawns workers of its own: kill the whole group, not just the shim.
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill();
      } catch {
        child.kill();
      }
      finish({ status: null, stdout, stderr, error: new Error(`timeout after ${timeoutMs} ms`) });
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({ status: null, stdout, stderr, error });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      finish({ status, stdout, stderr, error: null });
    });
  });
}

async function probe() {
  const started = Date.now();
  // Async on purpose: a blocking probe freezes streaming of every other job.
  const version = await runCapture("dsh", ["--version"], 30_000);
  return {
    ok: version.status === 0,
    dsh_version: (version.stdout || version.stderr || "").trim() || null,
    error: version.error?.message ?? (version.status === 0 ? null : `exit ${version.status}`),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    pid: process.pid,
    dsh_home: process.env.DSH_HOME ?? null,
    cwd: process.cwd(),
    default_workspace: defaultWorkspace(),
    probe_ms: Date.now() - started,
  };
}

function buildArgs({ sessionId, permissionMode, approvalPolicy, addDirs, patchPath }) {
  // dsh headless has no --cwd: the working directory is the spawn cwd.
  const args = ["--profile", "headless"];
  // --patch is a launcher flag, so it must precede the app arguments.
  if (patchPath) args.push("--patch", patchPath);
  args.push("--json");
  if (sessionId) args.push("--session-id", sessionId);
  if (permissionMode) args.push("--permission-mode", permissionMode);
  if (approvalPolicy) args.push("--approval-policy", approvalPolicy);
  for (const dir of addDirs) args.push("--add-dir", dir);
  // `-` reads the task from stdin: keeps user text out of argv on every OS.
  args.push("-");
  return args;
}

// The task-level effort has to travel as a patch overlay, and an id-targeted
// patch replaces the entry's whole config — so the overlay must repeat the
// provider and model the profile already selects.
let cachedSelection;
async function defaultSelection() {
  const provider = process.env.DSH_HANDS_PROVIDER;
  const model = process.env.DSH_HANDS_MODEL;
  if (provider && model) return { provider, model };
  if (cachedSelection) return cachedSelection;
  const dump = await runCapture("dsh", ["--profile", "headless", "--dump-config"], 60_000);
  if (dump.error || dump.status !== 0) {
    const detail = dump.error?.message ?? `exit ${dump.status}`;
    throw new Error(`cannot read the headless profile to resolve the default model: ${detail}`);
  }
  const lines = String(dump.stdout ?? "").split("\n");
  const start = lines.findIndex((line) => line.trim() === "- id: agent-default-model");
  if (start < 0) throw new Error("headless profile has no agent-default-model entry");
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^- id: /.test(lines[i])) break;
    block.push(lines[i]);
  }
  const read = (key) =>
    block.map((line) => line.match(new RegExp(`^\\s+${key}:\\s*(\\S+)\\s*$`))).find(Boolean)?.[1];
  const resolved = { provider: read("provider"), model: read("model") };
  if (!resolved.provider || !resolved.model) {
    throw new Error("agent-default-model entry does not name a provider and model");
  }
  cachedSelection = resolved;
  return resolved;
}

// A double-quoted YAML scalar accepts exactly the JSON string grammar.
function yamlScalar(value) {
  return JSON.stringify(String(value));
}

async function writeEffortPatch(effort) {
  const { provider, model } = await defaultSelection();
  // Two tasks in the same millisecond must not share an overlay: they would
  // select each other's effort and the first cleanup would delete both.
  const file = path.join(os.tmpdir(), `dsh-codex-hands-${process.pid}-${randomUUID()}.yml`);
  const body = [
    "# Generated per run by codex-dsh-hands: selects the reasoning effort without touching the profile.",
    "- id: agent-default-model",
    "  config:",
    `    provider: ${yamlScalar(provider)}`,
    `    model: ${yamlScalar(model)}`,
    `    reasoningEffort: ${effort}`,
    "",
  ].join("\n");
  fs.writeFileSync(file, body, { mode: 0o600 });
  return file;
}

function normalizeReason(reason) {
  if (typeof reason === "string") return { kind: reason, message: null };
  if (!reason || typeof reason !== "object") return { kind: "unknown", message: null };
  return {
    kind: typeof reason.kind === "string" ? reason.kind : "unknown",
    message: reason.error?.message ?? reason.message ?? null,
  };
}

function dshOnLine(line, job) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    // A non-JSON line means the NDJSON contract changed or the process printed a
    // banner; report it instead of dropping it silently.
    job.result.non_json_lines = (job.result.non_json_lines ?? 0) + 1;
    if (job.result.non_json_lines <= 5) log("dsh printed a non-JSON stdout line:", line.slice(0, 200));
    return;
  }
  switch (event.type) {
    case "session":
      job.result.session_id = event.sessionId ?? job.result.session_id;
      job.result.session_cwd = event.cwd ?? job.result.session_cwd;
      break;
    case "text":
      if (typeof event.text === "string") {
        const kept = job.result.text ?? "";
        if (kept.length < MAX_TEXT) {
          job.result.text = (kept + event.text).slice(0, MAX_TEXT);
          if (job.result.text.length < kept.length + event.text.length) {
            job.result.answer_truncated = true;
            job.result.text_capped = true;
          }
        }
      }
      break;
    case "status":
      job.result.phase = typeof event.phase === "string" ? event.phase : job.result.phase;
      if (event.reason) job.result.reason = normalizeReason(event.reason);
      if (/stdout event exceeded .* was skipped/i.test(String(event.reason?.message ?? ""))) {
        job.result.line_skipped = true;
        job.result.answer_truncated = true;
      }
      break;
    case "tool_call":
      job.result.tool_calls = (job.result.tool_calls ?? 0) + 1;
      job.result.last_tool = event.tool ?? job.result.last_tool;
      break;
    case "final":
      job.result.session_id = event.sessionId ?? job.result.session_id;
      const finalReason = normalizeReason(event.reason);
      // A skipped oversized line is a failure fact: a "completed" final event
      // must not downgrade it to success. Any other final reason is the truth.
      if (finalReason && !(job.result.line_skipped && finalReason.kind === "completed")) {
        job.result.reason = finalReason;
      } else if (job.result.line_skipped) {
        job.result.reason = { kind: "error", message: "a stdout event exceeded the line limit and was skipped" };
      }
      if (job.result.line_skipped) job.result.answer_truncated = true;
      if (typeof event.text === "string" && event.text) {
        if (event.text.length > MAX_MESSAGE) {
          job.result.answer = event.text.slice(0, MAX_MESSAGE) + "\n…[truncated]";
          job.result.answer_truncated = true;
        } else {
          job.result.answer = event.text;
        }
      }
      break;
    default:
      break;
  }
}

const MAX_TEXT = 8 * 1024 * 1024;

function dshOnExit(job) {
  if (!job.result.answer && job.result.text) job.result.answer = job.result.text;
  delete job.result.text;
  if (job.result.answer && job.result.answer.length > MAX_MESSAGE) {
    job.result.answer = job.result.answer.slice(0, MAX_MESSAGE) + "\n…[truncated]";
    job.result.answer_truncated = true;
  }
  const reason = job.result.reason;
  if (job.state !== "cancelled" && reason?.kind === "error") job.state = "failed";
  if (!job.result.answer && reason?.kind === "error") {
    job.result.answer = `dsh error: ${reason.message ?? "unknown error"}`;
  }
  if (!job.result.answer && job.state === "failed") {
    const tail = job.stderr.trim().split("\n").slice(-12).join("\n");
    job.result.answer = `dsh failed (exit ${job.exitCode})${tail ? `:\n${tail}` : ""}`;
  }
}

function seconds(value, fallback, { min = 0, max } = {}) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`seconds value out of range: ${JSON.stringify(value)} (expected an integer ${min}..${max})`);
  }
  return value;
}

function assertCwd(cwd) {
  // path.isAbsolute("/tmp") is true on Windows too, while a POSIX path or a
  // missing directory makes the spawn fail with an unhelpful ENOENT.
  if (process.platform === "win32" && !/^([A-Za-z]:[\\/]|\\\\)/.test(cwd)) {
    throw new Error(`cwd must be a Windows path like C:\\work\\repo, got: ${cwd}`);
  }
  // POSIX: "." and ".." are directories but not what the tool promises.
  if (process.platform !== "win32" && !path.isAbsolute(cwd)) {
    throw new Error(`cwd must be an absolute POSIX path, got: ${cwd}`);
  }
  let stat;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw new Error(`cwd does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
}

function checkDir(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("add_dirs entries must be non-empty strings");
  if (/^-/.test(value) || /[\r\n]/.test(value)) throw new Error(`add_dirs entry must not start with - or contain a newline: ${value}`);
  return value;
}

async function dshTask(args, context) {
  const prompt = String(args.prompt ?? "").trim();
  if (!prompt) throw new Error("prompt is required");
  const cwd = String(args.cwd ?? defaultWorkspace());
  assertCwd(cwd);
  const approvalPolicy = args.approval_policy ? String(args.approval_policy) : null;
  for (const [name, value] of [
    ["session_id", args.session_id],
    ["permission_mode", args.permission_mode],
  ]) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (/^-/.test(text) || /[\r\n]/.test(text)) throw new Error(`${name} must not start with - or contain a newline`);
  }
  if (approvalPolicy && !APPROVAL_POLICIES.includes(approvalPolicy)) {
    throw new Error(`approval_policy must be one of ${APPROVAL_POLICIES.join(", ")}`);
  }
  if (args.add_dirs !== undefined && typeof args.add_dirs !== "string" && !Array.isArray(args.add_dirs)) {
    throw new Error("add_dirs must be a string or an array of strings");
  }
  if (Array.isArray(args.add_dirs) && args.add_dirs.some((entry) => typeof entry !== "string")) {
    throw new Error("add_dirs entries must be strings");
  }
  if (Array.isArray(args.add_dirs) && args.add_dirs.length > 32) {
    throw new Error("add_dirs accepts at most 32 entries");
  }
  if (typeof args.prompt !== "string" || !args.prompt.trim()) {
    throw new Error("prompt must be a non-empty string");
  }
  const addDirs =
    typeof args.add_dirs === "string"
      ? [checkDir(String(args.add_dirs))]
      : Array.isArray(args.add_dirs)
        ? args.add_dirs.map(String).map(checkDir)
        : [];
  const effort = args.reasoning_effort ? String(args.reasoning_effort) : null;
  if (effort && !REASONING_EFFORTS.includes(effort)) {
    throw new Error(`reasoning_effort must be one of ${REASONING_EFFORTS.join(", ")}`);
  }
  const waitMs = seconds(args.wait_sec, 25, { max: 600 }) * 1000;
  const timeoutMs = seconds(args.timeout_sec, 3600, { min: 10, max: 21_600 }) * 1000;
  const patchPath = effort ? await writeEffortPatch(effort) : null;
  if (patchPath) overlays.add(patchPath);
  const register = context?.registerJob;

  const argv = buildArgs({
    sessionId: args.session_id ? String(args.session_id) : null,
    permissionMode: args.permission_mode ? String(args.permission_mode) : null,
    approvalPolicy,
    addDirs,
    patchPath,
  });

  let job;
  try {
    job = runner.start({
      label: args.session_id ? `dsh headless --session-id ${args.session_id}` : "dsh headless",
      cmd: "dsh",
      args: argv,
      cwd,
      stdin: prompt,
      timeoutMs,
      onLine: dshOnLine,
      onStarted: (jobId) => register?.(jobId),
      onExit: (finished) => {
        dshOnExit(finished);
        if (patchPath) {
          overlays.delete(patchPath);
          fs.rmSync(patchPath, { force: true });
        }
      },
    });
  } catch (error) {
    if (patchPath) {
      overlays.delete(patchPath);
      fs.rmSync(patchPath, { force: true });
    }
    throw error;
  }
  if (effort) job.result.reasoning_effort = effort;
  await runner.wait(job, waitMs);
  return runner.snapshot(job);
}

async function dshJob(args) {
  const jobId = String(args.job_id ?? "");
  const job = runner.jobs.get(jobId);
  if (!job) throw new Error(`unknown job_id: ${jobId}`);
  await runner.wait(job, seconds(args.wait_sec, 25, { max: 600 }) * 1000);
  return runner.snapshot(job);
}

async function dshCancel(args) {
  const jobId = String(args.job_id ?? "");
  const job = runner.jobs.get(jobId);
  if (!job) throw new Error(`unknown job_id: ${jobId}`);
  const wasRunning = runner.cancel(job, "cancelled by caller");
  if (wasRunning) await runner.wait(job, 2_000);
  return runner.snapshot(job, { cancelled: wasRunning && job.state === "cancelled" });
}

const tools = [
  {
    name: "dsh_probe",
    description:
      "Health check of the Linux side: dsh version, DSH_HOME, node version, platform, default working directory. Call before dsh_task when unsure whether the bridge is alive.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: PROBE_SCHEMA,
    annotations: READ_ONLY,
    handler: async () => probe(),
  },
  {
    name: "dsh_task",
    description:
      "Run a dsh headless task on the Linux machine and return its final answer. Long tasks can outlive wait_sec: the response then has state=running and a job_id for dsh_job. Pass session_id with the returned session_id to continue the same dsh session (cwd must match). cwd must be an absolute POSIX path.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Task for dsh." },
        cwd: { type: "string", description: "Absolute working directory on Linux, e.g. /home/dev/project. Defaults to DSH_HANDS_WORKSPACE." },
        session_id: { type: "string", description: "session_id from a previous dsh_task to continue." },
        permission_mode: { type: "string", description: "dsh permission preset name as configured in the headless profile." },
        approval_policy: { type: "string", enum: APPROVAL_POLICIES, description: "ask (default profile policy) or never for unattended runs." },
        reasoning_effort: {
          type: "string",
          enum: REASONING_EFFORTS,
          description: "Reasoning effort for this task only, declared per model in the headless profile. Omit to use the profile default.",
        },
        add_dirs: {
          description: "Extra directories dsh may access: a string or an array of strings.",
          oneOf: [
            { type: "string", minLength: 1 },
            { type: "array", items: { type: "string", minLength: 1 }, maxItems: 32 },
          ],
        },
        wait_sec: { type: "integer", minimum: 0, maximum: 600, description: "How long to block before returning state=running. Default 25." },
        timeout_sec: { type: "integer", minimum: 10, maximum: 21600, description: "Hard kill after this many seconds. Default 3600." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    outputSchema: JOB_SCHEMA,
    annotations: RUNS_TASK,
    startsJob: true,
    handler: dshTask,
  },
  {
    name: "dsh_job",
    description: "Poll a running dsh job by job_id. Same payload shape as dsh_task.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "job_id returned by dsh_task (or a previous dsh_job)." },
        wait_sec: { type: "integer", minimum: 0, maximum: 600, description: "Block up to this long. Default 25." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    outputSchema: JOB_SCHEMA,
    annotations: READ_ONLY,
    handler: dshJob,
  },
  {
    name: "dsh_cancel",
    description: "Kill a running dsh job (process group) by job_id.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string", description: "job_id of the running job to kill." } },
      required: ["job_id"],
      additionalProperties: false,
    },
    outputSchema: JOB_SCHEMA,
    annotations: CANCELS,
    handler: async (args) => dshCancel(args),
  },
];

if (process.argv.includes("--selftest")) {
  const info = await probe();
  process.stdout.write(JSON.stringify(info, null, 2) + "\n");
  process.exit(info.ok ? 0 : 1);
} else {
  serve({
    name: NAME,
    version: VERSION,
    tools,
    runner,
    onShutdown: () => {
      for (const overlay of overlays) fs.rmSync(overlay, { force: true });
      overlays.clear();
      killCaptures();
    },
    instructions:
      "Hands on the Linux machine where dsh runs. dsh_probe checks the bridge; dsh_task runs a dsh " +
      "headless task there (long tasks return state=running with a job_id: poll dsh_job, stop with " +
      "dsh_cancel, continue with session_id and the same cwd; reasoning_effort overrides the model's " +
      "effort for one task). Paths are POSIX; the dsh side needs its own model credentials.",
  });
}
