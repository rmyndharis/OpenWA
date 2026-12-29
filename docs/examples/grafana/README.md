# Grafana Dashboard: OpenWA Overview

A ready-made Grafana dashboard for the Prometheus metrics OpenWA serves at `GET /api/metrics`. One page covers instance health, sessions, messages, webhooks and queues, HTTP traffic and process health.

Built for Grafana 10 and tested on Grafana 10.1.0 with Prometheus 2.47.0 against OpenWA 0.34.0. Newer Grafana versions import older dashboard schemas, but they have not been tried here.

## Prerequisites

1. **OpenWA with `METRICS_TOKEN` set.** The endpoint answers `404` until it is, and `401` to a scrape without the bearer token. The metric list, the token rules and a complete Prometheus scrape configuration are in [DevOps & Infrastructure](../../10-devops-infrastructure.md).
2. **A Prometheus that scrapes it**, with `metrics_path: /api/metrics` and the token as a bearer credential. With the Prometheus Operator, the Helm chart's `serviceMonitor` value does this.
3. **A Prometheus data source in Grafana.**

## Import

**From the UI.** Open **Dashboards → New → Import**, upload [`openwa-overview.json`](./openwa-overview.json) and pick your Prometheus data source. The dashboard keeps the uid `openwa-overview`, so importing a newer copy over it updates the same dashboard.

**By provisioning.** The Compose stack in the [infrastructure guide](../../10-devops-infrastructure.md) mounts `./monitoring/grafana/dashboards` at `/var/lib/grafana/dashboards` and `./monitoring/grafana/provisioning` at `/etc/grafana/provisioning`, but defines no dashboards provider. Copy [`openwa-overview.json`](./openwa-overview.json) into `monitoring/grafana/dashboards/` and add a [dashboards provider](https://grafana.com/docs/grafana/latest/administration/provisioning/#dashboards) as `monitoring/grafana/provisioning/dashboards/openwa.yml`:

```yaml
apiVersion: 1
providers:
  - name: openwa
    type: file
    options:
      path: /var/lib/grafana/dashboards
```

No data source uid needs editing: the **Data source** variable at the top of the dashboard picks one.

## Variables

| Variable        | What it selects                                                                       |
| --------------- | ------------------------------------------------------------------------------------- |
| **Data source** | Any Prometheus data source.                                                           |
| **Job**         | The `job` of your scrape configuration, listed from `openwa_up`. Defaults to all.     |
| **Instance**    | The `instance` label, one per replica, filtered by the selected job. Defaults to all. |

## What it shows

| Section                          | Panels                                                                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**                     | Scrape targets down, ready and configured sessions, restricted sessions, failed messages, webhook failures, whether the database series could be read |
| **Sessions**                     | Sessions by status, reconnect attempts and reconnect-loop alerts, restricted sessions over time                                                       |
| **Messages**                     | Stored messages by direction, failed messages, send-pacing refusals by reason                                                                         |
| **Webhooks, ingress and queues** | Webhook delivery failures, ingress dedup body mismatches, BullMQ jobs by queue and state                                                              |
| **HTTP API**                     | Requests per second by status class, 5xx ratio, p50/p95/p99 duration, busiest routes, slowest routes, errors by route and status                      |
| **Process**                      | Resident memory and heap, event-loop delay, unhandled promise rejections, uptime                                                                      |

## Reading the panels

- **Scrape targets down uses `up`, not `openwa_up`.** `openwa_up` is always `1` when it is scraped, so a dead process is only visible through the scrape itself. With **All** selected the panel counts every scrape job of the Prometheus server, not only OpenWA; choose the OpenWA job in the **Job** variable to count only its targets. A target that was never scraped successfully still counts, because `up` has a series for it.
- **Database and Redis series are the same on every replica, so those panels take the `max`.** Sessions, stored messages and queue jobs are read from the shared database or Redis; summing them across replicas would multiply the real value. Counters that belong to one process (webhook failures, reconnects, rejections, restricted sessions) are summed.
- **`openwa_messages_total` and `openwa_messages_failed_total` are gauges** of the rows currently stored, despite the `_total` suffix. Retention and deletes lower them, so the Messages panels show a level, not a send rate. For traffic, use the HTTP section.
- **Some panels are empty by design.** _Queue jobs by state_ needs Redis and the queue enabled. _Send pacing refusals_ needs `SEND_PACING_ENABLED=true`, quiet hours, a minimum gap or an hourly cap, and only gets a series once a send has been refused.
- **The Overview shows `STALE` for database stats** when `openwa_stats_available` is `0`: the sessions and message counts could not be read and may be missing or up to five minutes old.
- **Counters start at zero when a process restarts.** The panels use `rate()` and `increase()`, which handle that, so a restart does not show up as a negative spike.
- **HTTP routes are patterns, not URLs.** `/api/sessions/:sessionId` groups every session; requests that match no route appear as `(unmatched)`. The Bull Board queue dashboard is not counted.

## Keeping it in sync

`src/common/docs-grafana-dashboard.spec.ts` (part of `npm run test:docs`) reads every query in the dashboard and checks it against the series `MetricsService` emits. Run it after you rename or add a metric, or after you edit the dashboard in Grafana and export it again. It rejects a series OpenWA does not emit, `rate()` over a gauge, and a data source uid pinned to your Grafana, so keep the **Data source** variable when you export.
