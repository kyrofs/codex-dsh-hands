#!/usr/bin/env node
// codex-dsh-hands — MCP server that gives Codex hands on the Linux box where
// dsh lives. Runs on the Linux side (node server.mjs), spawned by Codex on
// Windows through ssh.
//
// Tools: dsh_probe, dsh_task, dsh_job, dsh_cancel.

import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { JobRunner, serve } from "./core.mjs";

const NAME = "codex-dsh-hands";
const VERSION = "0.1.0";
const MAX_MESSAGE = 200_000;
const APPROVAL_POLICIES = ["ask", "never"];

const runner = new JobRunner();

function defaultWorkspace() {
  return process.env.DSH_HANDS_WORKSPACE || process.cwd();
}

function probe() {
  const started = Date.now();
  const version = spawnSync("dsh", ["--version"], { encoding: "utf8", timeout: 30_000 });
  return {
    ok: version.status === 0,
    dsh_version: (version.stdout || version.stderr || "").trim() || null,
    error: version.error?.message ?? (version.status === 0 ? null : `exit ${version.status}`),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    dsh_home: process.env.DSH_HOME ?? null,
    cwd: process.cwd(),
    default_workspace: defaultWorkspace(),
    probe_ms: Date.now() - started,
  };
}

function buildArgs({ sessionId, permissionMode, approvalPolicy, addDirs }) {
  // dsh headless has no --cwd: the working directory is the spawn cwd.
  const args = ["--profile", "headless", "--json"];
  if (sessionId) args.push("--session-id", sessionId);
  if (permissionMode) args.push("--permission-mode", permissionMode);
  if (approvalPolicy) args.push("--approval-policy", approvalPolicy);
  for (const dir of addDirs) args.push("--add-dir", dir);
  // `-` reads the task from stdin: keeps user text out of argv on every OS.
  args.push("-");
  return args;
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
    return;
  }
  switch (event.type) {
    case "session":
      job.result.session_id = event.sessionId ?? job.result.session_id;
      job.result.session_cwd = event.cwd ?? job.result.session_cwd;
      break;
    case "text":
      if (typeof event.text === "string") job.result.text = (job.result.text ?? "") + event.text;
      break;
    case "status":
      job.result.phase = typeof event.phase === "string" ? event.phase : job.result.phase;
      if (event.reason) job.result.reason = normalizeReason(event.reason);
      break;
    case "tool_call":
      job.result.tool_calls = (job.result.tool_calls ?? 0) + 1;
      job.result.last_tool = event.tool ?? job.result.last_tool;
      break;
    case "final":
      job.result.session_id = event.sessionId ?? job.result.session_id;
      job.result.reason = normalizeReason(event.reason);
      if (typeof event.text === "string" && event.text) job.result.answer = event.text;
      break;
    default:
      break;
  }
}

function dshOnExit(job) {
  if (!job.result.answer && job.result.text) job.result.answer = job.result.text;
  delete job.result.text;
  if (job.result.answer && job.result.answer.length > MAX_MESSAGE) {
    job.result.answer = job.result.answer.slice(0, MAX_MESSAGE) + "\n…[truncated]";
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

function seconds(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

async function dshTask(args) {
  const prompt = String(args.prompt ?? "").trim();
  if (!prompt) throw new Error("prompt is required");
  const cwd = String(args.cwd ?? defaultWorkspace());
  if (!path.isAbsolute(cwd)) throw new Error(`cwd must be an absolute path, got: ${cwd}`);
  const approvalPolicy = args.approval_policy ? String(args.approval_policy) : null;
  if (approvalPolicy && !APPROVAL_POLICIES.includes(approvalPolicy)) {
    throw new Error(`approval_policy must be one of ${APPROVAL_POLICIES.join(", ")}`);
  }
  const addDirs = Array.isArray(args.add_dirs) ? args.add_dirs.map(String) : [];

  const argv = buildArgs({
    sessionId: args.session_id ? String(args.session_id) : null,
    permissionMode: args.permission_mode ? String(args.permission_mode) : null,
    approvalPolicy,
    addDirs,
  });

  const job = runner.start({
    label: args.session_id ? `dsh headless --session-id ${args.session_id}` : "dsh headless",
    cmd: "dsh",
    args: argv,
    cwd,
    stdin: prompt,
    timeoutMs: seconds(args.timeout_sec, 3600) * 1000,
    onLine: dshOnLine,
    onExit: dshOnExit,
  });
  await runner.wait(job, seconds(args.wait_sec, 25) * 1000);
  return runner.snapshot(job);
}

async function dshJob(args) {
  const jobId = String(args.job_id ?? "");
  const job = runner.jobs.get(jobId);
  if (!job) throw new Error(`unknown job_id: ${jobId}`);
  await runner.wait(job, seconds(args.wait_sec, 25) * 1000);
  return runner.snapshot(job);
}

function dshCancel(args) {
  const jobId = String(args.job_id ?? "");
  const job = runner.jobs.get(jobId);
  if (!job) throw new Error(`unknown job_id: ${jobId}`);
  runner.cancel(job, "cancelled by caller");
  return runner.snapshot(job, { cancelled: true });
}

const tools = [
  {
    name: "dsh_probe",
    description:
      "Health check of the Linux side: dsh version, DSH_HOME, node version, platform, default working directory. Call before dsh_task when unsure whether the bridge is alive.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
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
        cwd: { type: "string", description: "Absolute working directory on Linux, e.g. /home/kyro/project. Defaults to DSH_HANDS_WORKSPACE." },
        session_id: { type: "string", description: "session_id from a previous dsh_task to continue." },
        permission_mode: { type: "string", description: "dsh permission preset name as configured in the headless profile." },
        approval_policy: { type: "string", enum: APPROVAL_POLICIES, description: "ask (default profile policy) or never for unattended runs." },
        add_dirs: { type: "array", items: { type: "string" }, description: "Extra directories dsh may access." },
        wait_sec: { type: "integer", minimum: 0, maximum: 600, description: "How long to block before returning state=running. Default 25." },
        timeout_sec: { type: "integer", minimum: 10, maximum: 21600, description: "Hard kill after this many seconds. Default 3600." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    handler: dshTask,
  },
  {
    name: "dsh_job",
    description: "Poll a running dsh job by job_id. Same payload shape as dsh_task.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        wait_sec: { type: "integer", minimum: 0, maximum: 600, description: "Block up to this long. Default 25." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    handler: dshJob,
  },
  {
    name: "dsh_cancel",
    description: "Kill a running dsh job (process group) by job_id.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
      additionalProperties: false,
    },
    handler: async (args) => dshCancel(args),
  },
];

if (process.argv.includes("--selftest")) {
  const info = probe();
  process.stdout.write(JSON.stringify(info, null, 2) + "\n");
  process.exit(info.ok ? 0 : 1);
} else {
  serve({ name: NAME, version: VERSION, tools, runner });
}
