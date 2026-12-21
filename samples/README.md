# Sample service maps for Last Path

- `riverside-map.csv`: the whole demo company (Riverside Retail: 45 CIs, 19 redundancy groups, 8 services), exported
  from `src/engine/demo.js`. Importing it gives back the same map and the same findings as the built-in demo.
- `tiny-map.csv`: a 15-line web shop. The import report lists `g-db` as a group whose k you still need to confirm,
  and suggests `app-1` + `app-2` as a redundant pair.

To try one, open Last Path's setup page, paste the whole file (comments included) into the map import box and read the
report before saving. Rows are `type,id,name,extra`; `#` lines are comments; `member,<group>,a+b` is one path of two
things in series. The importer also accepts the Last Path JSON (a topology object).
