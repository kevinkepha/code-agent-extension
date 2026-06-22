#!/usr/bin/env bash
set -euo pipefail

CONTAINER_NAME="${CONTAINER_NAME:-code-agent-sandbox}"
IMAGE_NAME="${IMAGE_NAME:-code-agent-sandbox:latest}"
MOUNT_PATH="${MOUNT_PATH:-/workspace}"
WORKSPACE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==================================="
echo "Code Agent Sandbox Bootstrap (Unix)"
echo "==================================="
echo "Workspace: ${WORKSPACE}"

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker command not found. Install Docker Desktop/Engine first."
  exit 1
fi

echo "Checking Docker daemon..."
if ! docker info >/dev/null 2>&1; then
  echo "ERROR: Docker daemon is not reachable. Start Docker and retry."
  exit 1
fi

echo "Building sandbox image ${IMAGE_NAME}..."
if docker buildx version >/dev/null 2>&1; then
  docker build -t "${IMAGE_NAME}" -f "${WORKSPACE}/Dockerfile.sandbox" "${WORKSPACE}"
else
  echo "buildx plugin not found; falling back to legacy builder (DOCKER_BUILDKIT=0)."
  DOCKER_BUILDKIT=0 docker build -t "${IMAGE_NAME}" -f "${WORKSPACE}/Dockerfile.sandbox" "${WORKSPACE}"
fi

echo "Recreating container ${CONTAINER_NAME}..."
docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
docker run -d \
  --name "${CONTAINER_NAME}" \
  --hostname agent-sandbox \
  -v "${WORKSPACE}:${MOUNT_PATH}" \
  -w "${MOUNT_PATH}" \
  --network bridge \
  --memory 4g \
  --cpus 2 \
  "${IMAGE_NAME}" \
  tail -f /dev/null >/dev/null

echo "Verifying runtime tools in container..."
if docker exec "${CONTAINER_NAME}" bash -lc "node -v && npm -v && python3 --version && git --version"; then
  echo "Sandbox ready: ${CONTAINER_NAME}"
else
  echo "WARNING: container started, but one or more tools failed version checks."
fi

echo
echo "Next steps:"
echo "1. Enable codeAgent.useDockerSandbox=true in VS Code settings."
echo "2. Set codeAgent.sandboxExecutionMode=native for macOS/Linux."
echo "3. Use Code Agent normally; approved commands will run in this container."
