#!/usr/bin/env bash
set -euo pipefail

CLUSTER_NAME="school-bus"

echo "=========================================================="
echo "  School Bus Alert Platform: Kind Setup Script"
echo "=========================================================="

# 1. Prerequisite checks
for cmd in docker kind kubectl; do
  if ! command -v "$cmd" &> /dev/null; then
    echo "ERROR: Required tool '$cmd' is not installed or not in PATH."
    exit 1
  fi
done

# 2. Create kind cluster if it does not exist
if kind get clusters | grep -q "^${CLUSTER_NAME}$"; then
  echo ">>> Kind cluster '${CLUSTER_NAME}' already exists."
else
  echo ">>> Creating kind cluster '${CLUSTER_NAME}'..."
  kind create cluster --name "${CLUSTER_NAME}"
fi

# 3. Build Docker images
echo ">>> Building microservice Docker images..."
docker build -t school-bus/mock-gateway:latest -f services/mock-gateway/Dockerfile .
docker build -t school-bus/legacy-notifier:latest -f services/legacy-notifier/Dockerfile .
docker build -t school-bus/pilot-notifier:latest -f services/pilot-notifier/Dockerfile .
docker build -t school-bus/control-api:latest -f services/control-api/Dockerfile .

# 4. Load images into kind cluster
echo ">>> Loading Docker images into kind cluster '${CLUSTER_NAME}'..."
kind load docker-image school-bus/mock-gateway:latest --name "${CLUSTER_NAME}"
kind load docker-image school-bus/legacy-notifier:latest --name "${CLUSTER_NAME}"
kind load docker-image school-bus/pilot-notifier:latest --name "${CLUSTER_NAME}"
kind load docker-image school-bus/control-api:latest --name "${CLUSTER_NAME}"

# 5. Apply Kubernetes manifests in order
echo ">>> Deploying Kubernetes manifests to namespace 'school-bus'..."
kubectl apply -f deploy/k8s/namespace.yaml
kubectl apply -f deploy/k8s/rbac.yaml
kubectl apply -f deploy/k8s/redis.yaml
kubectl apply -f deploy/k8s/mongodb.yaml
kubectl apply -f deploy/k8s/mock-gateway.yaml
kubectl apply -f deploy/k8s/legacy-notifier.yaml
kubectl apply -f deploy/k8s/pilot-notifier.yaml
kubectl apply -f deploy/k8s/control-api.yaml

# 6. Wait for deployments to be ready
echo ">>> Waiting for deployments to be ready..."
kubectl rollout status deployment/redis -n school-bus --timeout=90s
kubectl rollout status deployment/mongodb -n school-bus --timeout=90s
kubectl rollout status deployment/mock-gateway -n school-bus --timeout=90s
kubectl rollout status deployment/legacy-notifier -n school-bus --timeout=120s
kubectl rollout status deployment/pilot-notifier -n school-bus --timeout=120s
kubectl rollout status deployment/control-api -n school-bus --timeout=120s

echo "=========================================================="
echo "  Deployments Ready!"
echo "  To access the interactive Dashboard:"
echo "    kubectl port-forward svc/control-api 3000:3000 -n school-bus"
echo "  Open your browser to: http://localhost:3000"
echo "=========================================================="
