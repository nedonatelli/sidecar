#!/usr/bin/env bash
# Run one Terminal-Bench task with SideCar under Harbor (#664). Linux / WSL only.
#
#   TB_TASKS=~/tb41/tasks/terminal-bench SIDECAR_TB_REPO=~/sidecar-tb \
#   bench/tb/run_task.sh <task> <model> <out-dir> [cap-minutes]
#
# 1. Copies the task image's work directory to <out-dir>/ws/<task>/root.
# 2. Runs Harbor on the task with that folder bind-mounted over the work
#    directory, and SideCar (bench/tb/sidecar_agent.py) as the agent.
# 3. Harbor writes the job, including the verifier's reward, under <out-dir>/jobs.
#
# The agent's own cap is <cap-minutes> (default 40). Harbor's timeout, the
# backstop, is set 10 minutes past it.
set -euo pipefail

TASK=${1:?task name}
MODEL=${2:?model}
OUT=${3:?output directory}
CAP_MIN=${4:-40}
: "${TB_TASKS:?TB_TASKS must name the downloaded task directory}"
: "${SIDECAR_TB_REPO:?SIDECAR_TB_REPO must name the SideCar checkout}"

TASK_DIR="$TB_TASKS/$TASK"
[ -f "$TASK_DIR/task.toml" ] || { echo "no task.toml in $TASK_DIR" >&2; exit 2; }
export PATH="$HOME/.local/node/bin:$PATH"

read -r IMG AGENT_TIMEOUT < <(python3 - "$TASK_DIR/task.toml" <<'EOF'
import sys, tomllib
d = tomllib.load(open(sys.argv[1], "rb"))
print(d["environment"].get("docker_image", ""), d.get("agent", {}).get("timeout_sec", 28800))
EOF
)
[ -n "$IMG" ] || { echo "$TASK has no prebuilt image; not supported yet" >&2; exit 2; }

docker image inspect "$IMG" >/dev/null 2>&1 || docker pull -q "$IMG" >/dev/null
WORKDIR=$(docker image inspect -f '{{.Config.WorkingDir}}' "$IMG")
WORKDIR=${WORKDIR:-/app}
case "$WORKDIR" in
  / | "") echo "$TASK works in /, which cannot be mounted over" >&2; exit 2 ;;
esac

WS="$OUT/ws/$TASK"
rm -rf "$WS"
mkdir -p "$WS/root"
CID=$(docker create "$IMG")
trap 'docker rm -f "$CID" >/dev/null 2>&1 || true' EXIT
docker cp "$CID:$WORKDIR/." "$WS/root/"
docker rm -f "$CID" >/dev/null
trap - EXIT
# The container may run as another user; it must be able to write the mount.
chmod -R a+rwX "$WS/root"

export SIDECAR_TB_HOST_ROOT="$WS/root"
export SIDECAR_TB_TASK_ROOT="$WORKDIR"
export SIDECAR_TB_MODEL="$MODEL"
export SIDECAR_TB_TIMEOUT_MS=$((CAP_MIN * 60000))
MULT=$(python3 -c "print(round(($CAP_MIN + 10) * 60 / $AGENT_TIMEOUT, 6))")
MOUNTS=$(python3 -c 'import json,sys; print(json.dumps([{"type": "bind", "source": sys.argv[1], "target": sys.argv[2]}]))' \
  "$WS/root" "$WORKDIR")

echo "[tb] $TASK image=$IMG workdir=$WORKDIR model=$MODEL cap=${CAP_MIN}m"
PYTHONPATH="$SIDECAR_TB_REPO" harbor run \
  -p "$TASK_DIR" \
  --agent-import-path bench.tb.sidecar_agent:SideCarAgent \
  -o "$OUT/jobs" -n 1 \
  --agent-timeout-multiplier "$MULT" \
  --mounts "$MOUNTS"
