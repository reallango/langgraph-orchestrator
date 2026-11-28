// MCP endpoint (Streamable HTTP transport, stateless, JSON replies only). The router authenticates the AI token
// and passes the token row to every tool call, so each token only ever sees its own tasks.

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'local-coder', title: 'local-coder', version: '0.1.0' };

const INSTRUCTIONS = `Tools for queueing coding tasks on the owner's local Ollama machines. One local coder model does the
whole task (no reviewer model). YOU, the requester, must verify the resulting pull request yourself: read the diff,
run the tests, and only then merge.
Workflow: list_repos -> start_task -> wait_for_tasks -> get_steps when something looks wrong -> review the PR.
Replies are short text.
- list_tasks: one line per task (id, status, age, repo@branch, machine/model, PR, title, latest step). Ends with cursor=N.
- wait_for_tasks: blocks until a listed task finishes, fails, errors, is cancelled or opens a PR (or the timeout passes).
  One call replaces repeated polling. To keep waiting after it returned, pass the cursor it returned as since.
- get_steps: the live steps of one task (plan, edits, check output, repairs).
- start_task: queues a task. Give a small, focused brief and explicit check commands when you can; the local model
  repairs its own work until those checks pass.
- cancel_task: stops a queued or running task.
- list_repos: repositories the token's credentials can reach.
Honest expectation: these are small local models. Big multi-file features often fail or come out partial. Prefer one
small change per task with a check command. A failed task with commits pushes its branch but opens no PR; a task that
made no commits pushes nothing.`;

const SILENT_MAX_SEC = 280;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

export const TOOLS = [
  {
    name: 'list_tasks',
    title: 'List local-coder tasks',
    description: 'One line per active task, plus finished or failed ones from the last day. Statuses: queued, running, passed, failed, error, cancelled. Ends with cursor=N for wait_for_tasks.',
    inputSchema: {
      type: 'object',
      properties: { all: { type: 'boolean', description: 'List every task instead of only active and recent ones.' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'wait_for_tasks',
    title: 'Wait for local-coder tasks',
    description: 'Long-poll: returns as soon as one of the given tasks finishes, fails, errors, is cancelled or opens a PR; otherwise after timeout_sec. Without since, a task already in such a state answers at once. With since (the cursor from a previous reply), only later changes count.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Task ids (or 4+ character prefixes). Empty: any of your tasks.' },
        timeout_sec: { type: 'integer', minimum: 1, maximum: 1800, description: 'Give up after this many seconds (default 600). Clients that send no progress token are limited to 280.' },
        since: { type: 'integer', minimum: 0, description: 'Cursor from a previous list_tasks or wait_for_tasks reply.' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_steps',
    title: 'Get task steps',
    description: 'The steps of one task (queued, machine assigned, clone, plan, edits, checks, push, PR, errors), one per line, oldest first. Without since: the latest `limit` steps. Each reply ends with cursor=N; pass it as since for only newer steps.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task id or a 4+ character prefix.' },
        since: { type: 'integer', minimum: 0, description: 'Only steps after this cursor.' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum number of steps (default 50).' },
        full: { type: 'boolean', description: 'Include the full text of each step instead of the first 300 characters.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'start_task',
    title: 'Start a local-coder task',
    description: 'Queues a coding task on a repository the token may use. It runs on the first idle healthy local machine. Returns the task id and queue position for wait_for_tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'owner/name (GitHub) or org/project/repo (Azure DevOps).' },
        brief: { type: 'string', description: 'The full task description for the local coder.' },
        title: { type: 'string', description: 'Short title; also used in the branch name.' },
        branch: { type: 'string', description: 'Base branch (default: the repository profile or main).' },
        checks: { type: 'array', items: { type: 'string' }, description: 'Shell commands that must exit 0 (task overrides the profile).' },
        setup: { type: 'array', items: { type: 'string' }, description: 'Shell commands run once before coding.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files the model should read first.' },
      },
      required: ['repo', 'brief'],
      additionalProperties: false,
    },
    annotations: WRITE,
  },
  {
    name: 'cancel_task',
    title: 'Cancel a local-coder task',
    description: 'Stops a queued or running task. A running task is killed and ends as cancelled.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Task id or a 4+ character prefix.' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_repos',
    title: 'List reachable repositories',
    description: 'Repositories the token\'s credentials can reach (filtered by their scope patterns). Optional substring filter.',
    inputSchema: {
      type: 'object',
      properties: { filter: { type: 'string', description: 'Only repositories whose name contains this text.' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

// ops: { listTasks(token, {all}), waitTasks(token, {ids, timeoutSec, since}, signal), getSteps(token, args),
//        startTask(token, args), cancelTask(token, args), listRepos(token, {filter}) } -> { text }
export function createMcp(ops) {
  const inflight = new Map();

  async function callTool(name, args, token, signal, ctx) {
    switch (name) {
      case 'list_tasks':
        return (await ops.listTasks(token, { all: !!args.all })).text;
      case 'wait_for_tasks': {
        const ids = Array.isArray(args.ids) ? args.ids.map(String)
          : typeof args.ids === 'string' ? args.ids.split(',') : [];
        let timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 600, 1), 1800);
        // MCP clients abort a call that stays silent too long (Claude Code: 5 minutes over HTTP). With an event
        // stream and a progress token we send progress every 25 s and can wait the full time; without, stay under it.
        const stream = ctx.progressToken != null ? ctx.openStream?.() : null;
        let capped = false;
        if (!stream && timeoutSec > SILENT_MAX_SEC) { timeoutSec = SILENT_MAX_SEC; capped = true; }
        const t0 = Date.now();
        const timer = stream && setInterval(() => stream.send({
          jsonrpc: '2.0', method: 'notifications/progress',
          params: {
            progressToken: ctx.progressToken,
            progress: Math.round((Date.now() - t0) / 1000),
            total: timeoutSec,
            message: 'waiting for a task to change',
          },
        }), 25_000);
        try {
          const r = await ops.waitTasks(token, { ids: ids.map(s => s.trim()).filter(Boolean), timeoutSec, since: args.since }, signal);
          return r.text + (capped && r.reason === 'timeout'
            ? `\n(waited ${SILENT_MAX_SEC}s, the most this client allows without progress; call again with since=${r.cursor})`
            : '');
        } finally {
          if (timer) clearInterval(timer);
        }
      }
      case 'get_steps':
        if (!args.id) throw Object.assign(new Error('id is required'), { status: 400 });
        return (await ops.getSteps(token, { id: String(args.id), since: args.since, limit: args.limit ?? 50, full: !!args.full })).text;
      case 'start_task': {
        const r = await ops.startTask(token, args);
        return `queued: id=${r.id} position=${r.queue_position} on ${r.repo}@${r.base_branch}\nNext: wait_for_tasks with ids=["${r.id}"]`;
      }
      case 'cancel_task':
        return (await ops.cancelTask(token, { id: String(args.id || '') })).text;
      case 'list_repos': {
        const repos = await ops.listRepos(token, { filter: args.filter ? String(args.filter) : '' });
        return repos.length ? `${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'}:\n${repos.join('\n')}` : 'no repositories';
      }
      default:
        return null;
    }
  }

  async function handleMessage(msg, token, signal, ctx = {}) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg && ('result' in msg || 'error' in msg) ? null : rpcError(msg?.id, -32600, 'Invalid request');
    }
    const isNotification = msg.id === undefined || msg.id === null;
    const params = msg.params || {};
    if (isNotification) {
      if (msg.method === 'notifications/cancelled') inflight.get(params.requestId)?.abort();
      return null;
    }
    switch (msg.method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return ok(msg.id, {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return ok(msg.id, {});
      case 'tools/list':
        return ok(msg.id, { tools: TOOLS });
      case 'tools/call': {
        const name = params.name;
        if (!TOOLS.some(t => t.name === name)) return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
        const ac = new AbortController();
        const onAbort = () => ac.abort();
        signal?.addEventListener('abort', onAbort);
        inflight.set(msg.id, ac);
        try {
          const toolCtx = { progressToken: params._meta?.progressToken, openStream: ctx.openStream };
          return ok(msg.id, textResult(await callTool(name, params.arguments || {}, token, ac.signal, toolCtx)));
        } catch (e) {
          if (!e.status) console.error(`[mcp] ${name}: ${e.message}`);
          return ok(msg.id, textResult(e.status ? e.message : `Internal error: ${e.message}`, true));
        } finally {
          inflight.delete(msg.id);
          signal?.removeEventListener('abort', onAbort);
        }
      }
      case 'resources/list':
        return ok(msg.id, { resources: [] });
      case 'prompts/list':
        return ok(msg.id, { prompts: [] });
      default:
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  // Returns { status, body, stream }. body null = 202 with no body. stream is set when the reply switched to an
  // event stream; the HTTP layer then sends body on it and closes it.
  async function handlePost(raw, token, signal, { openStream } = {}) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { status: 400, body: rpcError(null, -32700, 'Parse error') }; }
    if (Array.isArray(parsed)) {
      const replies = (await Promise.all(parsed.map(m => handleMessage(m, token, signal)))).filter(Boolean);
      return replies.length ? { status: 200, body: replies } : { status: 202, body: null };
    }
    let stream = null;
    const open = openStream && (() => (stream ||= openStream()));
    const reply = await handleMessage(parsed, token, signal, { openStream: open });
    return reply ? { status: 200, body: reply, stream } : { status: 202, body: null, stream };
  }

  return { handlePost };
}
