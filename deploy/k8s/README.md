# Kubernetes Manifests

This directory contains the Kubernetes deployment specifications for local `kind` clusters:

- `namespace.yaml`: Isolated namespace for the demo services.
- `rbac.yaml`: Scoped RBAC permissions granting `control-api` permission to delete/kill notifier pods.
- `redis.yaml`: Redis with append-only persistence (AOF).
- `mongodb.yaml`: MongoDB instance for delivery event logging.
- `mock-gateway.yaml`: Mock SMS Gateway service.
- `legacy-notifier.yaml`: Legacy notifier deployment (4 replicas) and headless service for pod discovery.
- `pilot-notifier.yaml`: Pilot notifier deployment (4 replicas) and cluster service.
- `control-api.yaml`: Control API deployment.
- `dashboard.yaml`: React dashboard UI.
