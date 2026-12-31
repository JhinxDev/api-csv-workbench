# Connector reference

A connector is one JSON file that describes one API request. Put it in `connectors/`, or point `--connectors` (or `APICSV_CONNECTORS`) at your own folder. The file name must be the connector `name` plus `.json`. Unknown fields are reported as errors, so a typo cannot be silently ignored.

```sh
node src/cli.mjs connectors   # lists every connector and why one is invalid
node src/cli.mjs preview --connector my-crm --inputs regions.csv
```

## Fields

| Field | Required | What it is |
| --- | --- | --- |
| `name` | yes | Lowercase letters, digits and dashes |
| `title` | yes | Shown in the dashboard |
| `description` | no | One or two sentences |
| `baseUrl` | yes | `https://` address of the API, without query or credentials |
| `request.path` | yes | Path starting with `/`, may contain `{column}` placeholders |
| `request.query` | no | Query parameters; values may contain `{column}` placeholders |
| `request.headers` | no | Fixed headers. `Host`, `Authorization`, `Cookie` and similar cannot be set. Never put a key here: the connector is saved with each run |
| `auth` | no | See below |
| `pagination` | no | See below; `{ "type": "none" }` by default |
| `rateLimit.requestsPerSecond` | no | 0.05 to 100, default 2 |
| `records` | no | Dot path to the list of records, such as `data.items`. Leave empty when the response is the list |
| `total` | no | Dot path to the total number of results. Strongly recommended: it is how missing rows are noticed. It must hold a whole number (`1009`, not `"1,009"`); otherwise the input is flagged as not checked |
| `key` | yes | Path, or up to five paths, that identify one record, such as `id` |
| `fields` | yes | `{ "column name": "dot.path" }`, 1 to 60 columns, in spreadsheet order |

`{city}` in a path or query takes the value of the `city` column of each input row. Values are URL encoded.

In `fields`, a list of plain values becomes `a; b; c`, and an object becomes JSON text. The column names `input_row`, `page`, `source_url`, `fetched_at`, `run_id` and anything starting with `input_` are reserved for provenance.

## Authentication

The key never goes in the file. Name an environment variable that starts with `APICSV_`, and set it in the terminal you start the app from. The prefix means a connector cannot read other secrets on your computer.

| `auth.type` | Other fields | Sent as |
| --- | --- | --- |
| `none` | none | nothing |
| `bearer` | `env` | `Authorization: Bearer <key>` |
| `header` | `env`, `header` | your header, such as `X-API-Key: <key>` |
| `query` | `env`, `param` | `?param=<key>`, removed from stored source URLs |
| `basic` | `env` holding `user:password` | `Authorization: Basic ...` |

## Pagination

| `pagination.type` | Fields | Stops when |
| --- | --- | --- |
| `none` | none | after one request |
| `page` | `param`, `start` (default 1), optional `sizeParam` with `size` | the total is reached, a page is empty, or (without a total) a page is shorter than the first one |
| `offset` | `param`, `limitParam`, `size` | same as `page` |
| `cursor` | `param`, `next` (dot path to the next cursor), optional `sizeParam` with `size` | the cursor is missing or empty |
| `link` | optional `next` (dot path to the next URL); otherwise the `Link` header | there is no next link |

The same page, cursor or link twice in a row fails the input instead of looping.

## Errors and what happens

| From the API | Effect |
| --- | --- |
| 408, 429, 500, 502, 503, 504, timeouts, dropped connections | Retried up to three times, waiting as `Retry-After` asks. A 429 that outlasts the retries, or asks for more than 60 s, stops the run so you can resume later; the other cases fail that input |
| 401, 403 | The run stops at once: every input would fail the same way |
| 400, 404, 422 | That input fails, the others continue |
| Five inputs in a row failing with server or network errors | The run stops: the API looks down |
| A redirect, or a next link to another host | The run stops |
| A record without the `key` field | The run stops: fix the connector |
