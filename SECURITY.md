# Security

Report problems on [GitHub Issues](https://github.com/JhinxDev/api-csv-workbench/issues). Do not include real keys or real data.

This is a single-user tool that runs on your computer. It is not a hosted service and has not had an independent security audit.

## What is defended

- **Outbound requests.** Only the connector's host is called, over HTTPS (`--allow-private`, below, is the exception). Redirects are never followed and next-page links may not leave the host. The address actually connected to is checked, so a name that resolves to a private or link-local address is refused. Responses are limited in size, also after decompression, and in time.
- **Keys.** Read only from `APICSV_` environment variables. Not written to run files, exports, logs or error messages. If a response contains the key, the run stops before that page is saved. This check looks for the key as sent (plain, URL encoded, JSON escaped or Base64 for basic auth) and cannot recognise a transformed copy, and it skips keys shorter than six characters.
- **Spreadsheets.** CSV cells that would run as a formula are prefixed with an apostrophe. Excel files hold text and numbers only, never formulas.
- **The dashboard.** Listens on `127.0.0.1`, checks the `Host` and `Origin` headers, accepts only JSON posts, sends a strict content security policy and places API data with `textContent`.

## What is not

- There is no login. Any program or person using your computer account can use the dashboard and read the runs.
- Run files under `work/` are not encrypted. They hold your inputs, the API's answers and the connector.
- `--allow-private` lets connectors reach your own network. Use it only with connectors you trust.
- Read a connector before you use one from someone else: it chooses the host your key is sent to.
