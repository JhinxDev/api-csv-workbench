# Command line, REST and MCP

All three use the same engine and the same run files, so a run started one way can be checked or retried another way.

## Command line

```text
api-csv serve [--demo] [--port N] [--open]
api-csv demo
api-csv connectors
api-csv preview --connector NAME [--inputs FILE] [--limit N]
api-csv run     --connector NAME [--inputs FILE] [--max-pages N] [--max-requests N] [--out DIR]
api-csv status | resume | retry | pause  <run-id>
api-csv runs
api-csv export <run-id> --out DIR
api-csv mcp
api-csv doctor
```

Use `node src/cli.mjs` (or `api-csv.cmd` on Windows). Run `node src/cli.mjs --help` for every option.

- `--json` prints one object on stdout: `{ "ok": true, "result": ... }` or `{ "ok": false, "error": { "code", "message", "details" } }`.
- Exit code `0`: complete. `2`: rows may be missing (failed or incomplete inputs, paused, stopped). `1`: error.
- `serve --demo` offers only the demo connectors, so nothing leaves your computer.
- `--out` must be a folder that does not exist yet. It is checked before anything is fetched.
- Runs are stored in `work/` inside the app folder. Change it with `--data` or `APICSV_DATA`.
- `Ctrl+C` during a run pauses it after the current request.

`export` writes `rows.csv`, `rows.xlsx` (sheets `Rows`, `Inputs` and `Run`), `report.json` and `manifest.json` with SHA-256 hashes. It refuses an existing folder and the folder appears complete or not at all.

## REST

`npm start` serves the dashboard and this API on `127.0.0.1` only. Responses use the same `{ ok, result }` envelope.

| Method and path | Body or query |
| --- | --- |
| `GET /api/meta` | |
| `GET /api/connectors` | |
| `GET /api/connectors/:name/sample` | |
| `POST /api/preview` | `{ "connector", "csv"?, "limit"? }` |
| `GET /api/runs` | |
| `POST /api/runs` | `{ "connector", "csv"?, "maxPages"?, "maxRequests"?, "start"? }` |
| `GET /api/runs/:id` | |
| `POST /api/runs/:id/pause` | `{}` |
| `POST /api/runs/:id/resume` | `{ "maxRequests"? }` |
| `POST /api/runs/:id/retry` | `{}` |
| `GET /api/runs/:id/rows` | `after`, `limit` (up to 500), `input` |
| `GET /api/runs/:id/events` | `after`, `limit`, `input` |
| `GET /api/runs/:id/stream` | server-sent events with progress |
| `GET /api/runs/:id/report` | |
| `GET /api/runs/:id/rows.csv` | download |
| `GET /api/runs/:id/rows.xlsx` | download |

`POST` requests need `Content-Type: application/json`. `POST` requests from another website, and any request with a `Host` other than `127.0.0.1` or `localhost`, are refused.

```sh
curl -s http://127.0.0.1:4780/api/runs -H "Content-Type: application/json" -d '{"connector":"demo-shop-orders"}'
```

## MCP

`node src/cli.mjs mcp` is a Model Context Protocol server over stdio. Point an AI client at it:

```json
{
  "mcpServers": {
    "api-csv": { "command": "node", "args": ["/path/to/api-csv-workbench/src/cli.mjs", "mcp"] }
  }
}
```

Tools: `list_connectors`, `preview`, `start_run`, `list_runs`, `run_status`, `pause_run`, `resume_run`, `retry_failed`, `get_rows`, `export_run`.

- Protocol revisions `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`.
- `export_run` only writes inside the data folder. No tool accepts a file path or a URL.
- Keys come from the environment the client starts the server in. They are never tool arguments.
- Runs still going when the client disconnects are paused and can be resumed.
- Row values come from third-party APIs. The tool descriptions tell the model to treat them as data, not instructions.
