<p align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt="API-to-CSV Workbench" />
</p>

<h1 align="center">API-to-CSV Workbench</h1>

<p align="center">
  <strong>Turn a JSON API into a clean spreadsheet, with short results flagged.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-E11D48?style=flat-square" alt="License: MIT" /></a>
  <a href="https://github.com/JhinxDev/api-csv-workbench/releases/latest"><img src="https://img.shields.io/github/v/release/JhinxDev/api-csv-workbench?label=release&color=A855F7&style=flat-square" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/Node.js-24.x-38BDF8?style=flat-square" alt="Node.js 24" />
  <a href="https://github.com/JhinxDev/api-csv-workbench/actions/workflows/ci.yml"><img src="https://github.com/JhinxDev/api-csv-workbench/actions/workflows/ci.yml/badge.svg" alt="Verify workbench" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#what-it-guarantees">What It Guarantees</a> ·
  <a href="#adapt-it-to-your-api">Adapt It</a> ·
  <a href="#cli-rest-and-mcp">CLI, REST and MCP</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

**API-to-CSV Workbench** is a local web app and command line tool that takes a list of inputs (cities, product codes, account ids), calls a JSON API for each one, follows every page, and gives you one CSV or Excel file where each row says which input, page and URL it came from. When rows may be missing, it names the input and lets you retry only that one. Built by a solo developer; report edge cases or bugs on [GitHub Issues](https://github.com/JhinxDev/api-csv-workbench/issues).

![The dashboard after a first run: ten searches in green or amber, two failed, 198 rows saved, and a button to retry the three that need it](docs/screenshots/overview.png)

That picture is a first run against the built-in fake API: 198 rows saved, two inputs failed and one came back a row short. Nothing hides behind a green tick.

## Quick start

You need Node 24.15 or a later 24.x. There are no dependencies and no install step.

```sh
git clone https://github.com/JhinxDev/api-csv-workbench.git
cd api-csv-workbench
npm run demo
```

Open the address it prints (usually `http://127.0.0.1:4780`). The demo starts a run by itself against a fake API inside the app: invented businesses, no account, no key, no network. On Windows you can double-click `Run-Demo.cmd` instead.

| The fake API does this | What you see |
| --- | --- |
| Answers "too many requests" (429) with `Retry-After` | The run waits as long as asked, then carries on |
| Returns 503 twice | Retried with a growing pause |
| Returns 500 four times on page 2 of one search | That input is marked failed, page 1 is kept, the other searches continue |
| Adds a record while the pages are being read | One record slips past: the input is marked short, 24 of 25 |
| Has no city called Atlantis | That input stays failed, with the reason |
| Lists a business whose name is a spreadsheet formula | It is exported as text |

Press **Retry 3 failed**. The sheet goes from 198 to 208 rows, only those three inputs are requested again, and Atlantis stays failed on purpose.

![One search after the retry: the log shows the missing row being noticed, then recovered](docs/screenshots/detail.png)

<p align="center">
  <img src="docs/screenshots/phone.png" width="300" alt="The same run on a phone-sized screen" />
</p>

No browser? `npm run demo:terminal` tells the same story in the terminal and writes the files.

## What it guarantees

The tests in [`test/`](test) cover each of these.

- **Complete, or it says so.** When the API reports a total, the distinct records received for each input are counted against it. Short, changed or contradictory counts are flagged, never passed off as complete. So is a `total` you named that never arrives as a whole number.
- **No silent page limit.** An input that reaches the page limit (50 by default, up to 1,000) is marked as such. An API that silently caps its page size still gets read to the end.
- **No double rows.** Records are matched per input on the connector's `key`, so a resumed or retried page adds nothing twice.
- **Safe to stop.** Each page and the position to continue from are saved in one SQLite transaction. Pause it, close the window or kill the process, then resume.
- **Retry touches only what needs it.** A failed input continues from the page that failed; a short one is read again from page 1. Saved rows are never removed.
- **Pinned runs.** A run keeps its own copy of the connector and inputs, with SHA-256 fingerprints, so editing the files later cannot change it.
- **Provenance on every row.** Your input columns, input row number, page, source URL, fetch time and run id.
- **Polite to the API.** Requests are spaced to the rate you set, `Retry-After` is honoured, retries stop after three, and each run has a hard request limit that retries count against.
- **Only the host you named.** Redirects are refused, a "next page" link to another host stops the run, input values cannot change the host or the path, HTTPS is required, and private and link-local addresses are refused. `--allow-private` lifts that for your own internal API, and plain `http` still only goes to private addresses.
- **Keys stay out of files.** A connector reads its key from an environment variable starting with `APICSV_`. The key is not written to run files, exports or logs. If the API echoes it back, the run stops before saving that page.
- **No formula injection.** CSV cells that a spreadsheet would run as a formula get a leading apostrophe, including ones hidden after a `;` or a line break. In Excel files they are stored as text. Numbers stay numbers, and ids longer than 15 digits are written as text.

## What it does not do

- It reads JSON over `GET`. No `POST` or GraphQL, no XML, no OAuth sign-in or token refresh.
- It makes one request chain per input row. It does not feed one API's answers into another.
- Completeness can only be checked against a total. Without one, it reads until the API shows no next page, and a record that slips between pages goes unnoticed. So does one if the API adds and removes the same number of records while you page.
- A record found by two different input rows appears once for each, because each row records which input found it.
- Excel rounds numbers longer than 15 digits when it opens a CSV. Use the Excel download for long ids.
- Recovery is tested against killed processes, not power cuts or disk failure.
- It is a single-user tool on your own computer: no login, no hosting, and run files are not encrypted. See [SECURITY.md](SECURITY.md).
- Limits: 2,000 input rows, 30 columns and 1 MiB of CSV per run; 100,000 rows per run; 8 MiB per API response.

## Adapt it to your API

A connector is one JSON file in `connectors/`. No code.

```json
{
  "name": "my-crm",
  "title": "My CRM contacts",
  "baseUrl": "https://api.example.com/v2",
  "request": { "path": "/contacts", "query": { "region": "{region}" } },
  "auth": { "type": "bearer", "env": "APICSV_CRM_TOKEN" },
  "pagination": { "type": "cursor", "param": "cursor", "next": "meta.next_cursor" },
  "rateLimit": { "requestsPerSecond": 2 },
  "records": "data",
  "total": "meta.total",
  "key": "id",
  "fields": { "id": "id", "name": "full_name", "email": "email", "city": "address.city" }
}
```

Save it as `connectors/my-crm.json`, set `APICSV_CRM_TOKEN` in the terminal you start the app from, and run `npm start`. The dashboard lists the connector, asks for a CSV with a `region` column, and **Preview first rows** fetches one page so you can check the column mapping before you spend a run.

It handles page numbers, offsets, cursors, `Link` headers or next-page URLs, and single responses. Keys can be sent as a bearer token, a header, a query parameter or basic auth. Every field is described in [docs/connectors.md](docs/connectors.md).

`connectors/openlibrary.json` is a working example against a real public API ([Open Library](https://openlibrary.org/developers/api), no key, needs a network connection). Run it with `npm start`: the demo offers only the invented connectors.

## CLI, REST and MCP

The dashboard, the command line and AI agents all use the same engine.

```sh
node src/cli.mjs run --connector demo-shop-orders --json
node src/cli.mjs retry <run-id>
node src/cli.mjs export <run-id> --out reports/orders
node src/cli.mjs mcp
```

On Windows `api-csv.cmd` is short for `node src/cli.mjs`. Exit code 2 means rows may be missing, so a scheduled job can tell. The dashboard serves a JSON REST API, and `mcp` starts a Model Context Protocol server. Details are in [docs/api.md](docs/api.md).

## Check it yourself

```sh
npm run check
npm test
```

The tests run a real HTTP server, kill worker processes mid-write, and drive the command line, the REST API and the MCP server. CI runs them on Windows and Ubuntu.

## Need this for your own system?

I take on this kind of work as a freelancer: getting data out of an API, or moving it between two systems, with the failure cases handled. You can reach me on [Fiverr](https://www.fiverr.com/jhinxdev) or [Upwork](https://www.upwork.com/freelancers/~01d75489350d6ed656).

## About the data and the code

Everything in the demo is invented. The code was written with AI assistance under my direction and testing.

## License

[MIT](LICENSE). Third-party APIs keep their own terms; check them before you collect data from one.
