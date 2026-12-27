"""Harbor agent that runs SideCar's agent loop on a Terminal-Bench task (#664).

Harbor starts the task container; this agent then runs SideCar outside it, as
one `vitest` process per task (tests/llm-eval/tb.eval.ts):

- The task's work directory is bind-mounted from a host folder (the queue's
  `--mounts`), so SideCar's file tools work on the same files the container
  sees. SIDECAR_TB_HOST_ROOT names the host folder and SIDECAR_TB_TASK_ROOT
  the path the container sees it at.
- `run_command` goes into the container: the agent writes a wrapper named
  `bash` that runs `docker exec -i ... bash "$@"`, and puts it on $SHELL, which
  SideCar's persistent shell uses on Linux.

Model calls stay on the host, so tasks without internet access need nothing
special. Grading is Harbor's, in its separate verifier container.

    PYTHONPATH=<repo> harbor run -p <task> \
        --agent-import-path bench.tb.sidecar_agent:SideCarAgent \
        --mounts '[{"type":"bind","source":"<host>/app","target":"/app"}]'

Environment read here (set by the queue script):
    SIDECAR_TB_REPO       the SideCar checkout to run (Linux node_modules)
    SIDECAR_TB_HOST_ROOT  the mounted host folder
    SIDECAR_TB_TASK_ROOT  where the container sees it (default /app)
    SIDECAR_TB_MODEL, SIDECAR_TB_TIMEOUT_MS, SIDECAR_THINKING_EFFORT, ...
                          passed through to the runner
"""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import signal
import stat
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

RUNNER = "tests/llm-eval/tb.eval.ts"


def wrapper_script(container: str, workdir: str, user: str | int | None) -> str:
    """The `bash` SideCar's shell session starts: the same bash, in the container."""
    user_flag = f" -u {shlex.quote(str(user))}" if user not in (None, "") else ""
    return (
        "#!/bin/sh\n"
        f"exec docker exec -i{user_flag} -w {shlex.quote(workdir)} {shlex.quote(container)} bash \"$@\"\n"
    )


def runner_env(base: dict[str, str], *, instruction: Path, shell: Path, out: Path, task: str) -> dict[str, str]:
    """The runner's environment: the caller's, plus where things are for this task."""
    env = dict(base)
    env.update(
        {
            "SIDECAR_TB_INSTRUCTION": str(instruction),
            "SIDECAR_TB_OUT": str(out),
            "SIDECAR_TB_TASK": task,
            "SHELL": str(shell),
        }
    )
    env.setdefault("SIDECAR_TB_TASK_ROOT", "/app")
    return env


class SideCarAgent(BaseAgent):
    @staticmethod
    def name() -> str:
        return "sidecar"

    def version(self) -> str | None:
        return os.environ.get("SIDECAR_TB_VERSION")

    async def setup(self, environment: BaseEnvironment) -> None:
        # The container's hostname is its id, which `docker exec` accepts.
        result = await environment.exec("hostname")
        self._container = (result.stdout or "").strip()
        if result.return_code != 0 or not self._container:
            raise RuntimeError(f"could not read the task container's id: {result.stderr}")
        task_root = os.environ.get("SIDECAR_TB_TASK_ROOT", "/app")
        probe = await environment.exec(f"test -d {shlex.quote(task_root)}")
        if probe.return_code != 0:
            raise RuntimeError(f"{task_root} is not a directory in the task container")

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        repo = os.environ.get("SIDECAR_TB_REPO")
        if not repo or not Path(repo, RUNNER).exists():
            raise RuntimeError(f"SIDECAR_TB_REPO must name a SideCar checkout containing {RUNNER}")
        if not os.environ.get("SIDECAR_TB_HOST_ROOT"):
            raise RuntimeError("SIDECAR_TB_HOST_ROOT must name the mounted host folder")

        work = Path(self.logs_dir)
        work.mkdir(parents=True, exist_ok=True)
        bin_dir = work / "bin"
        bin_dir.mkdir(exist_ok=True)
        shell = bin_dir / "bash"
        task_root = os.environ.get("SIDECAR_TB_TASK_ROOT", "/app")
        shell.write_text(wrapper_script(self._container, task_root, environment.default_user))
        shell.chmod(shell.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        instruction_path = work / "instruction.md"
        instruction_path.write_text(instruction)
        out = work / "sidecar"
        task = self.session_id.split("__")[0] if self.session_id else "task"
        env = runner_env(dict(os.environ), instruction=instruction_path, shell=shell, out=out, task=task)

        with open(work / "runner.log", "wb") as log:
            proc = await asyncio.create_subprocess_exec(
                "npx", "vitest", "run", "--config", "vitest.eval.config.ts", RUNNER,
                cwd=repo,
                env=env,
                stdout=log,
                stderr=asyncio.subprocess.STDOUT,
                start_new_session=True,
            )
            try:
                code = await proc.wait()
            except BaseException:
                # Harbor's timeout cancels run(): take the runner and its shells down with it.
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                raise
            finally:
                self._fill_context(out / "summary.json", context)
        if code != 0:
            self.logger.warning(f"SideCar runner exited {code}; see {work / 'runner.log'}")

    def _fill_context(self, summary_path: Path, context: AgentContext) -> None:
        try:
            summary = json.loads(summary_path.read_text())
        except (OSError, ValueError):
            return
        tokens = summary.get("tokens") or {}
        context.n_input_tokens = tokens.get("input")
        context.n_output_tokens = tokens.get("output")
        context.n_cache_tokens = tokens.get("cacheRead")
        context.metadata = {
            k: summary.get(k)
            for k in ("model", "scaffoldVersion", "thinking", "durationMs", "termination", "failure", "toolCalls", "turns")
        }
