# scripts/setup-kind.ps1
# One-command local Kubernetes cluster setup on Windows using Kind

$ErrorActionPreference = "Stop"
$ClusterName = "school-bus"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  School Bus Alert Platform: Windows Kind Setup Script" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. Prerequisite checks
foreach ($cmd in @("docker", "kind", "kubectl")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        Write-Error "Required tool '$cmd' is not installed or not in PATH."
        exit 1
    }
}

# 2. Create kind cluster if it does not exist
$clusters = kind get clusters
if ($clusters -contains $ClusterName) {
    Write-Host ">>> Kind cluster '$ClusterName' already exists." -ForegroundColor Yellow
} else {
    Write-Host ">>> Creating kind cluster '$ClusterName'..." -ForegroundColor Green
    kind create cluster --name $ClusterName
}

# 3. Build Docker images
Write-Host ">>> Building microservice Docker images..." -ForegroundColor Green
docker build -t school-bus/mock-gateway:latest -f services/mock-gateway/Dockerfile .
docker build -t school-bus/legacy-notifier:latest -f services/legacy-notifier/Dockerfile .
docker build -t school-bus/pilot-notifier:latest -f services/pilot-notifier/Dockerfile .
docker build -t school-bus/control-api:latest -f services/control-api/Dockerfile .

# 4. Load images into kind cluster
Write-Host ">>> Loading Docker images into kind cluster '$ClusterName'..." -ForegroundColor Green
kind load docker-image school-bus/mock-gateway:latest --name $ClusterName
kind load docker-image school-bus/legacy-notifier:latest --name $ClusterName
kind load docker-image school-bus/pilot-notifier:latest --name $ClusterName
kind load docker-image school-bus/control-api:latest --name $ClusterName

# 5. Apply Kubernetes manifests
Write-Host ">>> Deploying Kubernetes manifests to namespace 'school-bus'..." -ForegroundColor Green
kubectl apply -f deploy/k8s/namespace.yaml
kubectl apply -f deploy/k8s/rbac.yaml
kubectl apply -f deploy/k8s/redis.yaml
kubectl apply -f deploy/k8s/mongodb.yaml
kubectl apply -f deploy/k8s/mock-gateway.yaml
kubectl apply -f deploy/k8s/legacy-notifier.yaml
kubectl apply -f deploy/k8s/pilot-notifier.yaml
kubectl apply -f deploy/k8s/control-api.yaml

# 6. Wait for deployments
Write-Host ">>> Waiting for deployments to be ready..." -ForegroundColor Green
kubectl rollout status deployment/redis -n school-bus --timeout=90s
kubectl rollout status deployment/mongodb -n school-bus --timeout=90s
kubectl rollout status deployment/mock-gateway -n school-bus --timeout=90s
kubectl rollout status deployment/legacy-notifier -n school-bus --timeout=120s
kubectl rollout status deployment/pilot-notifier -n school-bus --timeout=120s
kubectl rollout status deployment/control-api -n school-bus --timeout=120s

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  Deployments Ready!" -ForegroundColor Green
Write-Host "  To access the interactive Dashboard:" -ForegroundColor White
Write-Host "    kubectl port-forward svc/control-api 3000:3000 -n school-bus" -ForegroundColor Yellow
Write-Host "  Open your browser to: http://localhost:3000" -ForegroundColor White
Write-Host "==========================================================" -ForegroundColor Cyan
