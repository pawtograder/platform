# Operations

Operational configuration guides and runbooks for running Pawtograder (primarily
the self-hosted Helm deployment on Kubernetes). Complements the deployment
bootstrap in [`../../DEPLOYMENT.md`](../../DEPLOYMENT.md) and the chart docs in
[`../../charts/pawtograder/README.md`](../../charts/pawtograder/README.md).

## Go-live runbooks

- [Production Install](./production-install.md): ordered first bring-up on a
  Rancher-managed cluster (storage, ESO/OpenBao, image builds, install, smoke).
- [Disaster Recovery](./disaster-recovery.md): backup layout, restore procedure
  (scratch and in-place), RTO/RPO, and `backup-verify` failure triage.
- [Point-in-Time Recovery & Failover](./point-in-time-recovery.md): WAL-G
  continuous archiving (PITR), the streaming standby, manual promote, and the
  promotion drill.
- [Planned Maintenance](./planned-maintenance.md): planned node/DB bounce as a
  short full-downtime window (why not read-only), the PDB + fast-shutdown that
  make it clean, and when to promote instead.
- [Rollback](./rollback.md): rolling a bad release back with forward-only
  migrations ("roll app back, leave schema forward").
- [Secrets Rotation](./secrets-rotation.md): rotating OpenBao/ESO-backed secrets
  and what breaks while you do.
- [Monitoring & Alerting](./monitoring-alerting.md): the alerts the chart ships
  (backup, ESO, cert) and how they're wired into kube-prometheus-stack.
- [Office Hours Queue Health](./office-hours-queue-health.md): the queue-health
  gauges, what normal looks like in and out of a session, and how to triage a
  queue that stays red.
- [Course Gemini API Key Operations](./course-gemini-api-key.md): the troubleshooting guide for course
  Gemini API keys, with the production flag state, the smoke test after promotion, the failure dashboard
  and the read-only queries for stored keys.
- [User-Facing Errors](./error-surfacing.md): what users see when RLS or a database
  function refuses a request, which errors reach Sentry and how they are tagged, and
  how to trace a given message back to its cause (#983).
- [Paper Exam Scanning](./paper-exam-scanning.md): the batch status machine, the
  worker's log lines and dead-letter table, what "slow" looks like at exam
  scale, and how to tell a stuck batch from a working one.
- [Handout Sync Worker](./handout-sync-worker.md): architecture, Helm/network
  prerequisites, shadow-mode validation, cutover/rollback drain procedures, and
  alert/error triage for the git-based handout sync worker.
- [Incident Response](./incident-response.md): severity definitions, first
  response, and per-component triage.
- [Data Retention & Storage Sizing](./data-retention.md): where data lives
  (Postgres / S3 / GitHub), how to size storage, how to enforce an age-based
  ("delete after N years") policy, and audit-log partition maintenance.
- [Cloud Workspaces (Forgejo and Coder)](./forgejo-coder.md): live checks for
  settings the chart doesn't supply, then for each component (Forgejo, sign-in,
  Coder, Actions runner, reconciler, push webhook, workspaces, course flag) the
  signals that exist, diagnosis commands, recovery and what it loses. Ends with
  the flags and the course risks.

## Configuration

- [Deployment Channels (A/B by course)](./deployment-channels.md): run a
  different web + edge-functions build for a subset of courses against the shared
  database (staged rollouts, dogfooding), with per-course host routing.
- [OIDC-federated cluster credentials for preview CI](./preview-oidc-cluster-credentials.md):
  replacing the static `KUBECONFIG_BASE64` with short-lived ServiceAccount
  tokens minted per job from a GitHub OIDC token via OpenBao, and the RBAC and
  admission policy it needs.
- [Read-only kubeconfig for preview CI](./preview-readonly-kubeconfig.md)
  (**superseded** by the OIDC runbook above; the two are alternatives, not
  steps): scoping the cluster credential held by the preview jobs that build
  and deploy PR-supplied code down to `get secrets`, and verifying it is
  actually restricted.

## Related

- [`../../charts/pawtograder/PRODUCTION-READINESS.md`](../../charts/pawtograder/PRODUCTION-READINESS.md):
  what's hardened in the chart and what's deferred (Postgres HA, WAL/PITR).
- [`../../DEPLOYMENT.md`](../../DEPLOYMENT.md): integration credentials (GitHub
  App, LTI, Discord, SMTP, EventBridge).
