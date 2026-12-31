# Dashboard design notes

A dense, calm work screen for watching a run and finding what went wrong. Tokens live at the top of `web/app.css`.

- **Colour.** Dark neutral base with one deep purple accent for the primary action and the current step. Green, amber and red only ever mean complete, short and failed, and always come with a word and an icon.
- **Type.** System sans serif stack with Inter first, no web fonts. 14px body, 12px minimum, tabular numbers. Monospace only for the connector JSON.
- **Layout.** Fluid width. Setup column plus run view; inputs and activity side by side as a master and detail pair, stacked under 1240px. Under 900px setup becomes a drawer.
- **Motion.** Short state changes only, all removed with reduced motion.
- **Access.** Keyboard reachable with visible focus, a skip link, and table semantics for inputs and rows.

Check changes at 1600 by 1000 and 390 by 844.
