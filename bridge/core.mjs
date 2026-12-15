// Minimal MCP stdio server + job runner. Node >= 20, no dependencies.
//
// Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout. Nothing else may be
// written to stdout — diagnostics go to stderr. That is the whole reason this
// file replaces the official SDK: it must start instantly under ssh and stay
// alive for hours while child processes run.

import { spawn, spawnSync } from "node:child_process";
import process from "node:process";

const positiveInt = (raw, fallback) => {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
const MAX_JOBS = positiveInt(process.env.BRIDGE_MAX_JOBS, 4);
const DEFAULT_TIMEOUT_MS = positiveInt(process.env.BRIDGE_TIMEOUT_MS, 3_600_000);
const MAX_FINISHED = positiveInt(process.env.BRIDGE_MAX_FINISHED, 20);
const LATEST_PROTOCOL = "2025-06-18";
const KNOWN_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18"];

// Windows installs CLI tools as .cmd shims, and cmd.exe re-parses every byte of
// its command line. Each argument is quoted here and rejected if it carries a
// character the quoting cannot neutralise (a newline, a quote, a NUL).
function quoteWindowsArg(value) {
  const text = String(value);
  if (/[\r\n"\0%]/.test(text)) {
    throw new Error("argument contains a character cmd.exe cannot carry: " + JSON.stringify(text));
  }
  if (text === "") return '""';
  if (!/[\s&|<>^()!;,]/.test(text)) return text;
  // cmd.exe reads \" as an escaped quote: double a trailing backslash so the
  // closing quote still terminates the argument ("C:\Program Files\\").
  const quoted = text.replace(/\\+$/, (match) => match + match);
  return '"' + quoted + '"';
}

export function spawnable(cmd, args) {
  if (process.platform !== "win32") return { cmd, args, options: { shell: false } };
  const line = [cmd, ...args].map(quoteWindowsArg).join(" ");
  return {
    cmd: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", line],
    // The command line is already quoted for cmd.exe; Node must pass it through
    // untouched instead of quoting it a second time.
    options: { shell: false, windowsVerbatimArguments: true },
  };
}

// A signal does not wait for the process table; check before reporting success.
function alive(pid) {
  if (!pid) return false;
  // The leader is often reaped while its descendants keep the pipes open: on
  // POSIX the child leads its own group, so probe the group, not the pid.
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function log(...parts) {
  process.stderr.write(`[mcp-bridge] ${parts.join(" ")}\n`);
}

function tail(previous, chunk, limit) {
  const next = previous + chunk;
  return next.length <= limit ? next : "…" + next.slice(next.length - limit);
}

export class JobRunner {
  constructor({ maxBytes = 2_000_000, maxJobs = MAX_JOBS, maxFinished = MAX_FINISHED, maxLineBytes = 32 * 1024 * 1024 } = {}) {
    this.maxBytes = maxBytes;
    this.maxLineBytes = maxLineBytes;
    this.maxJobs = maxJobs;
    // Finished jobs are kept for polling, but not forever: a long-lived server
    // would otherwise grow without bound.
    this.maxFinished = Math.max(1, maxFinished);
    this.jobs = new Map();
    this.seq = 0;
  }

  running() {
    let count = 0;
    for (const job of this.jobs.values()) if (job.state === "running") count += 1;
    return count;
  }

  start({ label, cmd, args = [], cwd, env, stdin, onLine, onExit, onStarted, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    if (this.running() >= this.maxJobs) {
      throw new Error(`too many running jobs (max ${this.maxJobs}); cancel one first`);
    }
    const job = {
      id: `job-${Date.now().toString(36)}-${++this.seq}`,
      label,
      cmd,
      args,
      cwd,
      state: "running",
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      signal: null,
      error: null,
      cancelReason: null,
      pid: null,
      stdout: "",
      stderr: "",
      droppingLine: false,
      result: {},
      finished: false,
    };
    job.promise = new Promise((resolve) => {
      job.resolve = resolve;
    });

    const target = spawnable(cmd, args);
    const child = spawn(target.cmd, target.args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group on POSIX so cancel can kill wrappers and their children.
      detached: process.platform !== "win32",
      windowsHide: true,
      ...target.options,
    });
    job.child = child;
    job.pid = child.pid ?? null;

    // The prompt travels over stdin (the CLI takes `-` for that), so no user text
    // ever lands in an argv string that cmd.exe or sh could re-parse.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");

    const timer = setTimeout(() => this.cancel(job, "timeout"), timeoutMs);
    timer.unref?.();

    let buffer = "";
    child.stdout.setEncoding("utf8");
    const skipped = () => this.#emit(
      job,
      JSON.stringify({
        type: "status",
        phase: "error",
        reason: { kind: "error", message: "a stdout event exceeded " + this.maxLineBytes + " bytes and was skipped" },
      }),
      onLine,
    );
    child.stdout.on("data", (chunk) => {
      job.stdout = tail(job.stdout, chunk, this.maxBytes);
      let start = 0;
      if (job.droppingLine) {
        // Discard the rest of an oversized line up to the next boundary, then
        // resume parsing so later events are not lost.
        const nl = chunk.indexOf("\n");
        if (nl < 0) return;
        job.droppingLine = false;
        start = nl + 1;
      }
      for (;;) {
        const nl = chunk.indexOf("\n", start);
        if (nl < 0) {
          const rest = chunk.slice(start);
          if (rest) {
            buffer += rest;
            if (buffer.length > this.maxLineBytes) {
              // No boundary yet and already too large to ever fit: drop the
              // rest of the line as it arrives instead of growing the buffer.
              buffer = "";
              job.droppingLine = true;
              skipped();
            }
          }
          return;
        }
        const line = (buffer ? buffer + chunk.slice(start, nl) : chunk.slice(start, nl)).trimEnd();
        buffer = "";
        start = nl + 1;
        if (line.length > this.maxLineBytes) {
          // The whole line is present but too large to parse: drop it and keep
          // the following events instead of chopping it or losing them.
          skipped();
          continue;
        }
        if (line) this.#emit(job, line, onLine);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      job.stderr = tail(job.stderr, chunk, this.maxBytes);
    });

    const finish = (code, signal, error) => {
      if (job.finished) return;
      job.finished = true;
      clearTimeout(timer);
      if (buffer.trim()) this.#emit(job, buffer.trim(), onLine);
      job.exitCode = code;
      job.signal = signal;
      if (error) job.error = error.message;
      job.endedAt = Date.now();
      job.state = job.cancelRequested ? "cancelled" : code === 0 && !job.error ? "completed" : "failed";
      try {
        onExit?.(job);
      } catch (caught) {
        log("onExit failed:", caught.message);
      }
      job.resolve(job);
      this.#pruneFinished();
    };
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (code, signal) => finish(code, signal, null));
    // "close" never fires while a grandchild holds the pipes, so "exit" records
    // the code and a fallback drains the buffer before giving up on the tail.
    child.on("exit", (code, signal) => {
      setTimeout(() => {
        const rest = child.stdout.readableLength > 0 ? String(child.stdout.read() ?? "") : "";
        if (rest) {
          buffer += rest;
          const line = buffer.trim();
          if (line) this.#emit(job, line, onLine);
        }
        if (alive(job.pid)) {
          // A grandchild still holds the pipes: the run is not finished, and
          // reporting "completed" here would hide a worker that keeps running.
          this.cancel(job, "pipes held after exit");
        } else {
          finish(code, signal, null);
        }
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1_500).unref();
    });
    // Reading a pipe whose writer vanished must not throw an unhandled error.
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    this.jobs.set(job.id, job);
    try {
      onStarted?.(job.id, job);
    } catch (caught) {
      log("onStarted failed:", caught.message);
    }
    return job;
  }

  #pruneFinished() {
    // Retention follows completion time: a long job that started first must not
    // be evicted by a burst of short ones.
    const finished = [...this.jobs.values()]
      .filter((job) => job.state !== "running")
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    for (const job of finished.slice(0, Math.max(0, finished.length - this.maxFinished))) {
      this.jobs.delete(job.id);
    }
  }

  #emit(job, line, onLine) {
    try {
      onLine?.(line, job);
    } catch (caught) {
      log("onLine failed:", caught.message);
    }
  }

  cancel(job, reason = "cancelled") {
    if (!job || job.state !== "running") return false;
    // One cancel request per job: a second caller must not report that it
    // stopped a job the first one already stopped.
    if (job.cancelRequested) return false;
    job.cancelRequested = true;
    job.cancelReason = job.cancelReason ?? reason;
    try {
      if (process.platform === "win32" && job.pid) {
        // Wait for taskkill: a cancel that has not killed anything yet must not
        // answer cancelled=true from the snapshot that follows.
        const killed = spawnSync("taskkill", ["/PID", String(job.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 15_000,
        });
        if (killed.error) log("cancel failed:", killed.error.message);
      } else if (job.pid) {
        try {
          process.kill(-job.pid, "SIGKILL");
        } catch (caught) {
          if (caught.code !== "ESRCH") throw caught;
        }
      }
    } catch (caught) {
      log("cancel failed:", caught.message);
    }
    job.child?.stdout?.destroy();
    job.child?.stderr?.destroy();
    // The kill is asynchronous, so the state must not be faked here: the slot
    // stays taken until the exit event arrives. Callers that need the truth
    // await runner.wait() and read job.state, which finish() sets from
    // cancelRequested once the process is really gone.
    return true;
  }

  async wait(job, waitMs) {
    if (job.state === "running" && waitMs > 0) {
      await Promise.race([
        job.promise,
        new Promise((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
    }
    return job;
  }

  snapshot(job, extra = {}) {
    const clip = (value, limit = 4000) =>
      typeof value === "string" && value.length > limit ? "…" + value.slice(-limit) : value ?? "";
    return {
      job_id: job.id,
      state: job.state,
      label: job.label,
      exit_code: job.exitCode,
      duration_ms: (job.endedAt ?? Date.now()) - job.startedAt,
      error: job.error,
      cancel_reason: job.cancelReason,
      ...job.result,
      ...extra,
      stderr_tail: clip(job.stderr),
    };
  }
}

function send(message) {
  try {
    process.stdout.write(JSON.stringify(message) + "\n");
  } catch {
    // The client closed stdout while stdin stayed open: the pipe error handler
    // turns this into the same shutdown the EOF path uses.
  }
}

function rpcError(code, message) {
  const error = new Error(message);
  error.rpc = code;
  return error;
}

export function serve({ name, version, instructions, tools, runner, onShutdown }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  // MCP cancellation names a JSON-RPC request id, not a job id, so calls that
  // start a job record the mapping; everything else is left alone.
  const pending = new Map();
  // A cancellation can arrive before the job exists (effort overlay lookup):
  // remember the request id and stop the job as soon as it is registered.
  const earlyCancel = new Map();

  const sweepPending = () => {
    for (const [requestId, jobId] of pending) {
      if (runner.jobs.get(jobId)?.state !== "running") pending.delete(requestId);
    }
  };

  const callTool = async (id, params) => {
    const tool = byName.get(params?.name);
    if (!tool) throw rpcError(-32602, `unknown tool: ${params?.name}`);
    const registerJob = (jobId) => {
      sweepPending();
      pending.set(id, jobId);
      if (earlyCancel.has(id) && Date.now() - earlyCancel.get(id) < 60_000) {
        earlyCancel.delete(id);
        const job = runner.jobs.get(jobId);
        if (job) void runner.cancel(job, "cancelled before the job started");
      }
    };
    const schema = tool.inputSchema ?? {};
    const args = params?.arguments ?? {};
    // The schema is the contract a client sees: reject what it forbids rather
    // than coercing it later in a handler.
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw rpcError(-32602, "arguments must be an object");
    }
    for (const key of schema.required ?? []) {
      if (args[key] === undefined) throw rpcError(-32602, `missing required argument: ${key}`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(args)) {
        if (!Object.prototype.hasOwnProperty.call(schema.properties ?? {}, key)) {
          throw rpcError(-32602, `unexpected argument: ${key}`);
        }
      }
    }
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
      const value = args[key];
      if (value === undefined || !property?.type) continue;
      const ok =
        property.type === "integer" ? Number.isInteger(value) :
        property.type === "number" ? typeof value === "number" && Number.isFinite(value) :
        property.type === "array" ? Array.isArray(value) :
        property.type === "object" ? typeof value === "object" && !Array.isArray(value) :
        property.type === "string" ? typeof value === "string" :
        property.type === "boolean" ? typeof value === "boolean" : true;
      if (!ok) throw rpcError(-32602, `argument ${key} must be ${property.type}`);
    }
    try {
      const output = await tool.handler(args, { registerJob });
      const isObject = output !== null && typeof output === "object";
      const text = typeof output === "string" ? output : JSON.stringify(output, null, 2);
      // Fallback for a handler that started a job without calling back.
      if (tool.startsJob && isObject && typeof output.job_id === "string") {
        registerJob(output.job_id);
      }
      const result = { content: [{ type: "text", text }] };
      if (isObject) result.structuredContent = output;
      send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `error: ${error.message}` }], isError: true },
      });
    }
  };

  const handleNotification = (method, params) => {
    if (method !== "notifications/cancelled") return;
    const requestId = params?.requestId;
    const jobId = pending.get(requestId);
    if (!jobId) {
      if (requestId !== undefined && requestId !== null) {
        earlyCancel.set(requestId, Date.now());
        // MCP requires request ids to be unique within a session: a cancellation
        // naming an answered id is a client error, remembered only for a race
        // where the cancel overtakes its own request.
        const expiry = setTimeout(() => earlyCancel.delete(requestId), 60_000);
        expiry.unref?.();
      }
      return;
    }
    pending.delete(requestId);
    const job = runner.jobs.get(jobId);
    if (!job) return;
    runner.cancel(job, typeof params?.reason === "string" && params.reason ? params.reason : "cancelled by client");
  };

  const handle = async (raw) => {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: expected an object" } });
      return;
    }
    const { id, method, params } = message;
    // An MCP request must carry a string or integer id; null is not a request.
    if (id === null) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: id must not be null" } });
      return;
    }
    if (id === undefined) {
      handleNotification(method, params);
      return;
    }

    try {
      switch (method) {
        case "initialize": {
          const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : LATEST_PROTOCOL;
          const protocolVersion = KNOWN_PROTOCOLS.includes(asked) ? asked : LATEST_PROTOCOL;
          return send({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name, version },
              ...(instructions ? { instructions } : {}),
            },
          });
        }
        case "ping":
          return send({ jsonrpc: "2.0", id, result: {} });
        case "tools/list":
          return send({
            jsonrpc: "2.0",
            id,
            result: {
              tools: tools.map(({ name: toolName, description, inputSchema, outputSchema, annotations }) => ({
                name: toolName,
                description,
                inputSchema,
                ...(outputSchema ? { outputSchema } : {}),
                ...(annotations ? { annotations } : {}),
              })),
            },
          });
        case "tools/call":
          return void (await callTool(id, params));
        default:
          throw rpcError(-32601, `method not found: ${method}`);
      }
    } catch (error) {
      if (error.rpc) {
        send({ jsonrpc: "2.0", id, error: { code: error.rpc, message: error.message } });
      } else {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `error: ${error.message}` }], isError: true } });
      }
    }
  };

  let buffer = "";
  let inflight = 0;
  let ending = false;
  // Ids of requests still being answered: EOF must close them explicitly.
  const openIds = new Set();
  // A one-shot client writes its request, closes stdin and expects the answer:
  // exiting on EOF would drop every handler that has not finished yet.
  let exiting = false;
  let cancelling = false;
  const finishNow = () => {
    // A running job owns a child and an overlay: exiting here would leak both.
    const running = [...runner.jobs.values()].filter((job) => job.state === "running");
    if (!ending || exiting || inflight !== 0) return;
    if (running.length > 0) {
      if (!cancelling) {
        cancelling = true;
        void Promise.all(running.map((job) => runner.cancel(job, "stdin closed"))).finally(() => finishNow());
      }
      return;
    }
    exiting = true;
    void Promise.resolve(onShutdown?.()).finally(() => process.exit(0));
  };
  // A client that closes our stdout (EPIPE) is gone as surely as EOF: run the
  // shutdown path so no detached run or overlay survives the bridge.
  const onPipeError = () => {
    if (ending) return;
    ending = true;
    if (inflight > 0) {
      // Nobody can read the answer, but a running dsh still owns an overlay:
      // cancel it and leave on a bounded timer instead of waiting for EOF.
      for (const job of runner.jobs.values()) {
        if (job.state === "running") void runner.cancel(job, "stdout closed");
      }
      // The shutdown sweep removes overlays and kills in-flight captures even
      // though the client can no longer read an answer.
      setTimeout(() => {
        void Promise.resolve(onShutdown?.()).finally(() => process.exit(0));
      }, 500).unref();
      return;
    }
    finishNow();
  };
  process.stdout.on("error", onPipeError);
  // stderr may be closed on its own (2>/dev/full): that is not the client
  // hanging up, so it must not cancel a job whose answer is still pending.
  process.stderr.on("error", () => {});
  process.stdin.setEncoding("utf8");
  const MAX_LINE = 32 * 1024 * 1024;
  // After an oversized request line is dropped its tail is not JSON: discard to
  // the next newline instead of answering the remainder with -32700.
  let dropping = false;
  const acceptLine = (line) => {
    if (!line.trim()) return;
    let requestId = null;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && parsed.id !== undefined && parsed.id !== null) requestId = parsed.id;
    } catch {
      // A malformed line is answered by handle with a parse error.
    }
    if (requestId !== null) openIds.add(requestId);
    inflight += 1;
    void handle(line).finally(() => {
      inflight -= 1;
      if (requestId !== null) openIds.delete(requestId);
      finishNow();
    });
  };
  const tooLarge = () => {
    send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `request line is larger than ${MAX_LINE / (1024 * 1024)} MiB` } });
  };
  process.stdin.on("data", (chunk) => {
    let start = 0;
    if (dropping) {
      const nl = chunk.indexOf("\n");
      if (nl < 0) return;
      dropping = false;
      start = nl + 1;
    }
    for (;;) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) {
        const rest = chunk.slice(start);
        if (rest) {
          buffer += rest;
          if (buffer.length > MAX_LINE) {
            buffer = "";
            dropping = true;
            tooLarge();
          }
        }
        return;
      }
      const line = buffer ? buffer + chunk.slice(start, nl) : chunk.slice(start, nl);
      buffer = "";
      start = nl + 1;
      if (line.length > MAX_LINE) {
        tooLarge();
        continue;
      }
      acceptLine(line);
    }
  });
  process.stdin.on("end", () => {
    ending = true;
    finishNow();
    // The deadline outlives a stuck handler; it does not hold the process open.
    // finishNow() cancels running jobs once nothing is in flight; the deadline
    // only bounds a handler that never answers.
    const deadline = setTimeout(() => {
      for (const id of openIds) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "bridge is shutting down before the call finished" },
        });
      }
      openIds.clear();
      void (async () => {
        for (const job of runner.jobs.values()) {
          if (job.state === "running") await runner.cancel(job, "stdin closed");
        }
        // Children are dead now: remove overlays and captures before exiting.
        try {
          await onShutdown?.();
        } finally {
          process.exit(0);
        }
      })();
    }, Number(process.env.DSH_HANDS_EOF_DEADLINE_MS) || 30_000);
    deadline.unref?.();
  });

  log(`${name} ${version} ready (${process.platform}/${process.arch})`);
}
