# Sample service maps for Last Path

- `riverside-map.csv`: the whole demo company (Riverside Retail: 45 CIs, 19 redundancy groups, 8 services), exported
  from `src/engine/demo.js`. Importing it gives back the same map and the same findings as the built-in demo.
- `tiny-map.csv`: a 15-line web shop. The import report lists `g-db` as a group whose k you still need to confirm,
  and suggests `app-1` + `app-2` as a redundant pair.

To try one, open Last Path's setup page, paste the whole file (comments included) into the map import box and read the
report before saving. Rows are `type,id,name,extra`; `#` lines are comments; `member,<group>,a+b` is one path of two
things in series. The importer also accepts the Last Path JSON (a topology object).
- `real-world/`: three small maps, each a simplified pattern inspired by a public post-mortem (two storage networks,
  two power feeds plus generators, a control plane in several locations). `test/realworld.test.mjs` imports each one,
  runs the engine on an illustrative schedule and checks which changes Last Path calls an outage, no redundancy left or
  safe. They carry no users or costs, so imported on their own they show $0 at risk.
