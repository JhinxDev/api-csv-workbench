# Operator walkthrough

One run from start to file, using the built-in fake API. Every business and number in it is invented, and nothing leaves your computer.

## 1. Start the demo

```sh
npm run demo
```

Open the address it prints. A run starts by itself.

## 2. Read the result

Each search ends complete, short or failed. Short means rows may be missing, for example because a record was added while the pages were being read. A failed search shows the reason. Saved rows are kept either way.

## 3. Retry only what needs it

Press **Retry 3 failed**. Only those searches are requested again. One of them, a city that does not exist, stays failed on purpose.

## 4. Stop and carry on

**Pause** a run, or close the window, then resume it. Each page and the position after it are saved together, so a resumed run adds no row twice.

## 5. Download the file

Download CSV or Excel. Each row says which search, page and URL it came from. In CSV files, cells that a spreadsheet would run as a formula are kept as text.

## The same from the command line

```sh
node src/cli.mjs run --connector demo-shop-orders --json
node src/cli.mjs retry <run-id>
node src/cli.mjs export <run-id> --out reports/orders
```

Exit code 2 means rows may be missing, so a scheduled job can tell.

## Before using it on a real API

Write a connector file for it ([connectors.md](connectors.md)), read the provider's terms, and preview the first rows before a full run. Completeness can only be checked when the API reports a total.
