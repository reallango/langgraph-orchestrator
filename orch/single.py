"""Single-coder run: one local model picks the files, edits them with Aider, runs the checks and repairs until they
pass. No reviewer and no second model: whoever asked for the task (Claude or another AI) verifies the result.
A plain loop, so this path does not need LangGraph."""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from . import aider_runner, checks, llm, repo
from .audit import Run
from .config import S

FIND_SYSTEM = """You are about to implement a coding task in this repository yourself. First decide which files to touch.
Reply with ONLY a JSON object with these keys:
  "summary": one sentence describing the change,
  "files_to_edit": repo-relative paths to modify or create (at most {max_files}),
  "context_files": existing repo-relative paths worth reading but not editing (at most 8),
  "steps": short ordered implementation steps in plain language (no code).
Prefer the smallest set of files that does the job. Never list test files under files_to_edit unless the task asks
for tests."""

EDIT_RULES = ("Implement the task with the smallest correct change. Only edit the files given. Never delete or rename "
              "existing functions or exports. Keep unrelated code exactly as it is.")


def _fp(text: str) -> str:
    return hashlib.sha1(re.sub(r"\d+", "#", text).strip().encode()).hexdigest()


def _clip(text: str, n: int) -> str:
    return text if len(text) <= n else text[:n] + f"\n...[truncated {len(text) - n} chars]"


def find_files(run: Run, wt: Path, task: str, model: str, base: str, hints: list[str], max_files: int) -> dict:
    tracked = repo.tracked_files(wt)
    hinted = [h for h in (repo.safe_rel(wt, h) for h in hints) if h]
    user = (f"TASK:\n{task}\n\nREPO FILES ({len(tracked)}):\n" + "\n".join(tracked[:800])
            + (f"\n\nFILE CONTENTS (named by the requester):\n{repo.read_capped(wt, hinted, S.context_chars)}" if hinted else ""))
    run.log("find-prompt.md", user)
    p, raw = llm.chat_json(model, [{"role": "system", "content": FIND_SYSTEM.format(max_files=max_files)},
                                   {"role": "user", "content": user}], base=base, key="ollama")
    run.log("find-response.md", raw)
    edit = [f for f in (repo.safe_rel(wt, f) for f in p.get("files_to_edit") or []) if f]
    ctx = [f for f in (repo.safe_rel(wt, f) for f in p.get("context_files") or []) if f and f in tracked and f not in edit]
    # Files the requester named are always visible to the coder, as edit targets when the model chose them.
    ctx += [h for h in hinted if h not in edit and h not in ctx and h in tracked]
    steps = [str(x) for x in p.get("steps") or [] if str(x).strip()]
    return {"summary": str(p.get("summary") or task.splitlines()[0])[:200], "files_to_edit": edit,
            "context_files": ctx[:12], "steps": steps}


def run_single(repo_path: str, task: str, *, model: str, base: str, check_cmds: list[str] | None = None,
               setup_cmds: list[str] | None = None, hint_files: list[str] | None = None, max_repairs: int = 2,
               max_files: int = 8, base_ref: str = "HEAD", run_id: str | None = None) -> dict:
    """base is the OpenAI-compatible URL of the model's host (Ollama: http://host:11434/v1)."""
    run = Run(task, repo_path, run_id)
    check_cmds, setup_cmds = check_cmds or [], setup_cmds or []
    try:
        return _run(run, repo_path, task, model, base, check_cmds, setup_cmds, hint_files or [], max_repairs,
                    max_files, base_ref)
    except Exception as e:  # infrastructure failure: record it, don't lose the audit trail
        run.event("error", error=f"{type(e).__name__}: {e}"[:2000])
        run.save_meta(status="error", reason=f"{type(e).__name__}: {e}"[:2000])
        return run.meta


def _finish(run: Run, status: str, reason: str = "", **meta) -> dict:
    run.save_meta(status=status, reason=reason, **meta)
    run.event("finish", status=status, reason=reason[:1000])
    lines = [f"# Run {run.id}: {status.upper()}", f"Task: {run.meta.get('task', '')}",
             f"Branch: {run.meta.get('branch')} (base {str(run.meta.get('base_sha', ''))[:10]})",
             f"Model: {run.meta.get('model')}", f"Files: {', '.join(meta.get('files', run.meta.get('files', [])) or []) or 'n/a'}",
             f"Repair rounds: {run.meta.get('cycles', 0)}", f"Reason: {reason or 'n/a'}"]
    (run.dir / "summary.md").write_text("\n".join(lines), encoding="utf-8")
    return run.meta


def _run(run: Run, repo_path, task, model, base, check_cmds, setup_cmds, hints, max_repairs, max_files, base_ref):
    wt, branch, base_sha = repo.create_worktree(repo_path, run.dir, run.id, base_ref)
    run.save_meta(branch=branch, base_sha=base_sha, model=model, worktree=str(wt), mode="single")
    run.event("preflight", model=model, branch=branch, base=base_sha)

    for i, cmd in enumerate(setup_cmds):  # once per run, e.g. installing dependencies
        rc, out = repo.sh(cmd, wt, timeout=S.check_timeout, shell=True)
        run.log(f"setup-{i}.txt", f"$ {cmd}\n(exit {rc})\n{out}")
        run.event("setup", cmd=cmd, rc=rc, out=_clip(out, 1500) if rc else "")
        if rc != 0:
            return _finish(run, "error", f"setup command failed (exit {rc}): {cmd}\n{_clip(out, 1500)}")

    p = find_files(run, wt, task, model, base, hints, max_files)
    run.log("plan.json", json.dumps(p, indent=2))
    run.event("plan", summary=p["summary"], files=p["files_to_edit"], context=p["context_files"])
    if not p["files_to_edit"]:
        return _finish(run, "failed", "the model named no files to edit")
    if len(p["files_to_edit"]) > max_files:
        return _finish(run, "failed", f"the change needs {len(p['files_to_edit'])} files (limit {max_files}); "
                                      "split the task", files=p["files_to_edit"])

    steps = "\n".join(f"{i}. {t}" for i, t in enumerate(p["steps"], 1))
    findings, last_fp, cycle = "", None, 0
    while True:
        instruction = f"{EDIT_RULES}\n\nTASK:\n{task}"
        if steps:
            instruction += f"\n\nPLAN:\n{steps}"
        if findings:
            instruction += ("\n\nThe files contain your previous attempt, which failed the checks. Edit the EXISTING "
                            "code in place to fix the problems. Never add a second copy of a function; replace it.\n"
                            f"{_clip(findings, 6000)}")
        run.log(f"code-instruction-c{cycle}.md", instruction)
        rc, out = aider_runner.run_aider(wt, model, instruction, p["files_to_edit"], p["context_files"], run.dir,
                                         base=base, key="ollama")
        run.log(f"aider-output-c{cycle}.txt", out)
        committed = repo.commit_all(wt, f"{p['summary'][:72]}" if cycle == 0 else f"fix: checks (round {cycle})")
        changed = repo.changed_files(wt, base_sha)
        run.event("code", cycle=cycle, aider_rc=rc, committed=committed, files=changed)
        if not changed:
            return _finish(run, "failed", f"the model produced no changes (aider exit {rc})", cycles=cycle,
                           files=p["files_to_edit"])

        ok, verified, report = checks.run_checks(wt, check_cmds, changed)
        run.log(f"checks-c{cycle}.txt", report)
        run.event("check", cycle=cycle, passed=ok, verified=verified, report=_clip(report, 3000) if not ok else "")
        head = repo.git(["rev-parse", "HEAD"], wt)
        if ok:
            return _finish(run, "passed", "" if verified else "no checks ran", cycles=cycle, verified=verified,
                           files=changed, head_sha=head)
        fp = _fp(report)
        if cycle >= max_repairs or fp == last_fp:
            why = "same failure twice; the model is not making progress" if fp == last_fp else \
                f"checks still fail after {cycle} repair round(s)"
            return _finish(run, "failed", f"{why}\n{_clip(report, 2000)}", cycles=cycle, verified=verified,
                           files=changed, head_sha=head)
        findings, last_fp, cycle = f"Checks failed:\n{report}", fp, cycle + 1
