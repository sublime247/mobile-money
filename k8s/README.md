# Kubernetes Deployment Guide

This directory contains the manifests required to deploy the Mobile Money to Stellar bridge on a Kubernetes cluster.

## Prerequisites

- A running Kubernetes cluster (Minikube, EKS, GKE, etc.)
- `kubectl` configured to point to your cluster.
- A PostgreSQL instance accessible from the cluster.

## Deployment Steps

1. **Configure Secrets:**
   Update `secret.yaml` with your base64-encoded credentials for `DATABASE_URL` and `STELLAR_SECRET_KEY`.

2. **Apply Manifests:**
   Run the following command from the root directory:

   ```bash
   kubectl apply -f k8s/
   ```

3. Helm Chart:
   A Helm chart is available under `k8s/helm` to deploy the backend, Redis, Bull worker, and autoscaling.
   Install the chart with:

   ```bash
   helm install mobile-money k8s/helm --namespace mobile-money --create-namespace
   ```

4. Verify Deployment:
   ```bash
    kubectl get pods -l app=mobile-money
    kubectl get svc mobile-money-service
   ```

## Autoscaling

| Deployment            | Manifest                  | Replicas | Metrics                                                                             |
| --------------------- | ------------------------- | -------- | ----------------------------------------------------------------------------------- |
| `mobile-money`        | `hpa.yaml`                | 2–10     | CPU (80% of request), memory (400Mi average)                                        |
| `mobile-money-worker` | `keda-scaled-object.yaml` | 2–20     | Queue depth (20 pending jobs per replica), CPU (80% of request), memory (400Mi average) |

Both need [metrics-server](https://github.com/kubernetes-sigs/metrics-server). The worker also needs
[KEDA](https://keda.sh) v2, which creates a HorizontalPodAutoscaler named `mobile-money-worker-hpa`
from the ScaledObject. Use only one autoscaler per Deployment.

### Upgrading from earlier manifests

`worker-hpa.yaml` held a second ScaledObject for the worker Deployment and was removed.
`kubectl apply` does not delete it, so if your cluster has it, remove it before applying:

```bash
kubectl delete scaledobject mobile-money-worker-scaler --ignore-not-found
```

## Disruption budgets

`pdb.yaml` sets `maxUnavailable: 1` for the API and the workers. Both run at least 2 replicas, so node
drains and cluster upgrades evict one pod at a time and always leave one available.

```bash
kubectl get pdb,hpa
```

## Validating changes

`tests/infra/k8sManifests.test.ts` checks the manifests without a cluster: schemas for the PDB, HPA and
ScaledObject, resource requests and limits on every container, and that selectors and scale targets match
a Deployment.

```bash
npx jest tests/infra/k8sManifests.test.ts
```
