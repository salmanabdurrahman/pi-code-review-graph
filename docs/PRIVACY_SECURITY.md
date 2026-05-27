# Privacy and security

`pi-code-review-graph` is local-first.

## Data stored locally

When enabled, package creates repo-local files:

```text
.pi/code-review-graph.json
.pi/code-review-graph/graph.db
```

Graph DB stores code structure metadata: file paths, symbol names, line ranges, import/call edges, test links, hashes, and compact JSON metadata. It does not need network access.

## Network behavior

Package runtime does not send telemetry, metrics, source code, graph data, or review results to any external service. Review prompts are sent only through existing Pi chat flow when user runs `/crg-review` or when Pi itself processes injected context.

## Secrets handling

File collection excludes common secret files by default, including `.env`, private keys, certificates, and generated/vendor directories. Keep repo secrets out of source control; graph indexing is not a secret scanner.

## Safe review behavior

Review commands are read-only. `/crg-review` adds explicit no-edit instructions to generated prompt. Package updates graph DB during build/update, but does not modify project source files.

## Local metrics

CRG records performance/debug metrics locally in:

```text
.pi/code-review-graph/metrics.jsonl
```

Events include operation name, duration, files parsed/skipped, nodes, edges, context chars, truncation count, and error messages. Metrics contain no source text and are never sent over network. Inspect with `/crg-status --metrics`.

## Optional instrumentation decision

OpenTelemetry remains out of default runtime. Official JS docs require SDK/exporter packages and ESM loader hooks for instrumentation, which is too heavy for default Pi package runtime. Future instrumentation must be explicit opt-in and preserve local-first behavior.

## Publishing security

Release workflow uses npm trusted publishing/OIDC instead of long-lived publish tokens. Provenance is expected for public package releases from public repository tags.
