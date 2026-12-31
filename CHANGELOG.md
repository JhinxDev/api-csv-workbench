# Changelog

## 1.0.0

Rebuilt around one job: turn an API into a clean spreadsheet without losing rows.

**Breaking:** the single-provider search commands (`plan`, the footprint and location files, `domains.csv` and `matches.csv`) are gone. Describe the API in a connector file instead.

- Connector files in JSON: URL template, key from an environment variable, five pagination styles, rate limit, field mapping.
- Local dashboard: pick a connector, load a CSV, preview, run with live progress, pause, resume, retry only the failed rows, download CSV or Excel.
- Completeness check against the API's reported total, with short inputs flagged and recoverable.
- Excel export without extra dependencies, with rows, per-input status and run details.
- Demo with a built-in fake API that rate limits, fails and shifts its data.
- REST API and MCP server next to the command line.
- Outbound requests limited to the connector's host, with redirects, cross-host page links and private addresses refused.
- CSV formula guard extended to values after `;`, tabs and line breaks, which a semicolon-locale Excel splits into new cells.

## 0.1.0

First release: a command line batch search against one provider, with SQLite checkpoints and two CSV views.
