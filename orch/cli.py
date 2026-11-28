"""CLI: `python -m orch run ...`, `python -m orch single ...` and `python -m orch health`.
Exit codes: 0 passed, 1 failed/error, 2 escalated."""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .config import S

EXIT = {"passed": 0, "escalated": 2}


def check_repo_allowed(repo: str) -> str:
    p = Path(repo).resolve()
    root = Path(S.allowed_root).resolve()
    if root != p and root not in p.parents:
        raise SystemExit(f"repo {p} is outside ORCH_ALLOWED_ROOT ({root})")
    return str(p)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="orch")
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="plan -> code -> check -> review on a throwaway git branch")
    r.add_argument("--repo", required=True)
    r.add_argument("--task", required=True)
    r.add_argument("--check", action="append", default=[], help="shell command that must exit 0 (repeatable)")
    r.add_argument("--files", nargs="*", default=[], help="files the planner should read first")
    r.add_argument("--max-repairs", type=int, default=None)
    r.add_argument("--base-ref", default="HEAD")
    sub.add_parser("health", help="show which worker each role would use")
    s = sub.add_parser("single", help="one model: pick files -> edit -> check -> repair, on a branch (no LangGraph)")
    s.add_argument("--repo", required=True)
    s.add_argument("--task-file", required=True, help="file holding the task text (keeps long briefs out of argv)")
    s.add_argument("--model", required=True, help="model name on the host, e.g. lc-qwen3-coder-30b-32k")
    s.add_argument("--base-url", required=True, help="OpenAI-compatible base of the model's host, e.g. http://h:11434/v1")
    s.add_argument("--check", action="append", default=[], help="shell command that must exit 0 (repeatable)")
    s.add_argument("--setup", action="append", default=[], help="shell command run once before coding (repeatable)")
    s.add_argument("--file", action="append", default=[], help="file the model should read first (repeatable)")
    s.add_argument("--max-repairs", type=int, default=2)
    s.add_argument("--max-files", type=int, default=8)
    s.add_argument("--base-ref", default="HEAD")
    s.add_argument("--run-id", default=None, help="use this run id (callers that follow the run's events pick it)")
    args = ap.parse_args(argv)

    if args.cmd == "single":
        from .single import run_single
        repo = check_repo_allowed(args.repo)
        meta = run_single(repo, Path(args.task_file).read_text(encoding="utf-8"), model=args.model,
                          base=args.base_url, check_cmds=args.check, setup_cmds=args.setup, hint_files=args.file,
                          max_repairs=args.max_repairs, max_files=args.max_files, base_ref=args.base_ref,
                          run_id=args.run_id)
        meta["run_dir"] = str(Path(S.runs_dir) / meta["id"])
        print(json.dumps(meta, indent=2))
        return EXIT.get(meta.get("status", "error"), 1)

    if args.cmd == "health":
        from . import health
        print(json.dumps(health.status(), indent=2))
        return 0

    if not S.llm_key:
        print("LITELLM_API_KEY is not set", file=sys.stderr)
        return 1
    from .graph import run_task
    meta = run_task(check_repo_allowed(args.repo), args.task, args.check, args.files,
                    args.max_repairs, args.base_ref)
    meta["run_dir"] = str(Path(S.runs_dir) / meta["id"])
    print(json.dumps(meta, indent=2))
    return EXIT.get(meta.get("status", "error"), 1)
