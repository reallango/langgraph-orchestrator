# local-coder

A small self-hosted "coding dashboard" for the owner's own machines. An AI client (Claude Code, or anything that
speaks MCP) queues a coding task on a GitHub or Azure DevOps repository. The task runs on the first idle healthy
machine with Ollama, using **one local coder model** (no reviewer model). The engine edits a clone on a branch, runs
the check commands, repairs until they pass, pushes the branch, and — when it passed and `open_pr` is on — opens a
pull request. The requester then verifies the pull request itself.

There are **zero npm dependencies**: Node 24's `node:http`, `node:crypto`, `node:sqlite` and plain browser JavaScript.

## What is in the box

- **Tasks**: FIFO queue, one task per machine, live steps (plan, edits, checks, repairs, push, PR).
- **Machines**: Ollama endpoints with a model and a context-sized model variant, live health, current task.
- **AI tokens**: bearer tokens for MCP; only their SHA-256 is stored; shown once at creation.
- **Repository credentials**: GitHub or Azure DevOps PATs, encrypted with `MASTER_KEY`, with scope patterns.
- **Repository profiles**: defaults (base branch, setup commands, check commands) per repository pattern.
- **Settings**: repair/file/context limits, timeouts, `open_pr`, branch prefix, workdir retention.
- **MCP** over streamable HTTP at `/mcp`, and a **web UI** for the owner.

## Setup

1. Generate a master key (and optionally an admin password hash):

   ```sh
   cd coder
   node scripts/hash-password.js --master-key
   ```

   `MASTER_KEY` encrypts stored repository tokens. You do not need to set it: on first start the service generates
   one into `/keys/master.key` (its own `keys` volume, root-only, so a backup of the `data` volume alone cannot
   decrypt the tokens). Keep both volumes; if the key is lost, re-enter the PATs. Setting `MASTER_KEY` (or
   `MASTER_KEY_FILE`) yourself overrides the file.
   Keep it safe: without it the stored PATs cannot be decrypted. `ADMIN_PASSWORD_HASH` is optional; without it the
   first visit uses the one-time setup code printed in the container log.

2. Build and start:

   ```sh
   cd coder
   docker compose up -d --build
   ```

   The compose file uses the repository root as the build context (the image needs `orch/` and `coder/`).

3. First login: open `http://<host>:3078/`. If `ADMIN_PASSWORD_HASH` was not set, the container log contains a
   one-time setup code:

   ```sh
   docker compose logs local-coder | grep "setup code"
   ```

   Enter it with a new admin password. The code is stored only as a SHA-256 and is removed after use.

4. Add a **machine**: name, Ollama base URL (`http://192.168.1.131:11434`), then pick a model from its `/api/tags`.
   The service creates a variant `lc-<model>-<num_ctx/1024>k` through `/api/create`, with `num_predict` 8192 when
   `/api/show` reports the `thinking` capability and 4096 otherwise. The engine uses that variant because Ollama's
   OpenAI-compatible endpoint ignores `num_ctx`.

5. Add a **repository credential** (GitHub PAT or Azure DevOps PAT) and its scopes. Use **Test** to check it.
   The secret is write-only: the UI and API never return it.

6. Add **repository profiles** if a repository needs a non-`main` base branch or standard setup/check commands.

7. Create an **AI token**, tick the credentials it may use, and copy the plaintext (shown once).

8. Give the token to the AI client (below).

## Token and scope model

- A GitHub repository is `owner/name`; an Azure DevOps repository is `org/project/repo`.
- A credential has a kind (`github` or `azure`) and one or more scope patterns:
  - `owner/*` and `owner/name` for GitHub;
  - `org/*`, `org/project/*` and `org/project/repo` for Azure DevOps.
- A trailing `*` matches one or more remaining segments. Matching is case-insensitive. The **most specific**
  matching credential is used (most fixed segments; an exact match wins a tie).
- An AI token may use only the credentials assigned to it, and only on repositories those credentials cover.
  A token never sees another token's tasks. Revoked or unknown tokens get `401`.

## Claude Code MCP configuration

```sh
claude mcp add --transport http local-coder http://<host>:3078/mcp \
  --header "Authorization: Bearer <token>"
```

The MCP server explains the workflow in its instructions and exposes:

| Tool | What it does |
| --- | --- |
| `list_tasks(all?)` | One line per task (id, status, age, repo@branch, machine/model, PR, title, latest step) + `cursor=N`. |
| `wait_for_tasks(ids?, since?, timeout_sec?)` | Long-poll until a task finishes/fails/errors/is cancelled or opens a PR; progress notifications while waiting. |
| `get_steps(id, since?, limit?, full?)` | The live steps of one task. |
| `start_task(repo, brief, title?, branch?, checks?, setup?, files?)` | Validate scope, apply profile defaults, queue, return id + queue position. |
| `cancel_task(id)` | Stop a queued or running task. |
| `list_repos(filter?)` | Repositories the token's credentials can reach. |

A typical loop: `list_repos` → `start_task` → `wait_for_tasks` → `get_steps` if something looks wrong → fetch and
review the pull request.

## How a task runs

1. The scheduler gives the oldest queued task to a whole machine that is enabled, healthy (its Ollama answered the
   last health poll), and has a model and variant. Two healthy machines run two tasks at once. A machine whose
   Ollama is stopped is never used.
2. The service (root) clones the base branch into a root-only mirror `DATA_DIR/work/<task-id>.mirror`, passing the
   PAT only through git's environment (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`, plus
   `GIT_TERMINAL_PROMPT=0`). It copies that into `DATA_DIR/work/<task-id>/repo` (no token anywhere in it), writes
   the brief to a file and chowns the task directory to a worker uid.
3. It spawns `python -m orch single ...` as that unprivileged uid/gid with a clean environment (`PATH`, `HOME`,
   `PYTHONPATH`, `ORCH_RUNS_DIR`, `ORCH_ALLOWED_ROOT`, timeouts, git author/committer). `MASTER_KEY`, repository
   tokens and the rest of `process.env` are not inherited. Each concurrent task gets a distinct uid from
   `WORKER_UID` to `WORKER_UID+15`, so cancel/timeout can kill every process of that uid (the engine starts
   subprocesses in new sessions).
4. `events.jsonl` is tailed into the task's steps. Node adds its own steps (queued, machine assigned, clone, push, PR).
5. On exit the service kills whatever the worker uid left running and reads `run.json`. The worker uid exports
   `orch/<task-id>` as a `git bundle`; the service fetches that bundle into the mirror. If it has commits beyond the
   base branch:
   - `passed` → push, then open a PR into the base branch (unless `open_pr` is off). The PR body has the brief,
     `summary.md`, the model/machine, and a note that the requester must verify it.
   - `failed` → push the branch, no PR.
   - `error` or no commits → nothing is pushed.
6. Timeouts (`task_timeout_min`) and `cancel_task` kill the run and end it as `cancelled`. A machine that goes down
   mid-task ends it as `error`. Tasks left `running` when the service restarts become `error` ("service restarted").
7. Only the newest `keep_workdirs` finished task directories are kept.

## Security model

- **Encrypted PATs**: AES-256-GCM with a key derived from `MASTER_KEY`. Secrets are never returned to the UI/API.
- **Hashed AI tokens**: only SHA-256 hashes are stored; the plaintext is shown once.
- **uid isolation**: the engine runs as an unprivileged uid that cannot read `/data/coder.db`, `MASTER_KEY` or the
  tokens. The service keeps those in its own process.
- **Root never runs git in the worker's repo**: the code under test controls that repo's config and hooks
  (`pre-push`, `core.fsmonitor`, ...), so the result comes back as a bundle and every push runs in the root-only
  mirror. A test plants such a hook and checks it never runs as root.
- **No tokens in URLs, argv or files**: git gets them through its environment only. Clone/push URLs are injectable
  for tests but contain no credentials.
- **Web**: scrypt admin password, server-side sessions, `HttpOnly`/`SameSite=Strict` cookie, CSRF header on every
  mutating request, same-origin checks, strict CSP with no inline script or style. The service speaks plain HTTP;
  put it behind an HTTPS reverse proxy on an untrusted network and set `COOKIE_SECURE=true`.
- **Container**: runs as root only to clone and chown, then drops to worker uids; compose drops all capabilities
  except `CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE`, `FOWNER` and `KILL`, and sets `no-new-privileges`.

## Honest expectations

These are small local models. Big multi-file features often fail or produce partial changes, and a failed run with
commits still pushes a branch you should look at. Prefer small, focused tasks, name the files when you know them,
and give explicit check commands (`pytest -q`, `npm test`, `Invoke-Pester`) so the coder can repair against them.
Nothing is merged automatically, and no reviewer model checked the result: **you** verify the pull request.

## Development and tests

```sh
cd coder
node --test test/
```

The tests use only `node:test` and start fake Ollama/GitHub HTTP servers and a local bare git repository. They cover
secrets, scope matching, token isolation, the scheduler, variant naming, a full fake-engine run (passed → push + PR,
failed → push without PR), cancellation, and login/CSRF.

Environment variables (all optional):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3078` | HTTP port. |
| `DATA_DIR` | `/data` | SQLite database, work directories. |
| `MASTER_KEY` | generated | Encrypts repository tokens (min 32 chars). Unset: generated into `KEY_FILE` on first start. |
| `KEY_FILE` | `/keys/master.key` | Where the generated key is kept. |
| `ADMIN_USER` | `admin` | Admin user name. |
| `ADMIN_PASSWORD_HASH` | — | scrypt hash; without it first-run setup is used. |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS. |
| `HEALTH_POLL_SEC` | `15` | Ollama health poll interval. |
| `ENGINE_CMD` | `python -m orch` | Engine command (tests point this at a fake script). |
| `ENGINE_CWD` | `/opt/orch` | Working directory for the engine. |
| `WORKER_UID` / `WORKER_GID` | `1001` | First worker uid/gid; 16 slots. |
| `GIT_BASE_URL`, `GITHUB_API_BASE`, `AZURE_BASE` | real hosts | Overrides for tests/local mirrors. |
