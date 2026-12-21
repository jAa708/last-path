# Sample service maps for Last Path

- `riverside-map.csv`: the whole demo company (Riverside Retail: 45 items, 19 redundancy groups, 8 services), exported
  from [the demo](../src/engine/demo.js). The CSV supplies the map and rates. The [demo tour](../README.md)
  uses two SSO reboots booked for 00:00–05:30 on Saturday, leaving 30 minutes for rollback.
  The [demo results](../bench/RESULTS.md#e-demo-service-impact) show 38 warnings, three joint outages and up to $101,700
  at risk. The SSO outage can last up to 70 minutes including rollback, or up to $35,700 for Customer login and HR portal.
  Two of the [six moves](../test/v4/demo.test.mjs) set exact 40-minute slots.
- `tiny-map.csv`: a 15-line web shop. The import report lists `g-db` as a group whose k you still need to confirm,
  and suggests `app-1` + `app-2` as a redundant pair.
- `tiny-map.json`: the same shop as JSON, to copy when your data comes from a script.

To try one, open **Last Path setup → Service map → Import CSV or JSON** and choose the file. Read the preview before
saving. You can also paste the whole file, comments included. Rows are `type,id,name,extra`; `#` lines are comments; `member,<group>,a+b` is one path of two
things in series. In JSON, a service or a group lists its parts as `ci:<id>` and `grp:<id>`.

- `real-world/`: three small maps, each a simplified pattern inspired by a public post-mortem (two storage networks,
  two power feeds plus generators, a control plane in several locations). `test/realworld.test.mjs` imports each one,
  runs the engine on an illustrative schedule and checks which changes Last Path calls an outage, no redundancy left or
  safe. They carry no users or costs, so imported on their own they show $0 at risk.

In a service row, `costPerHour=12000;offHoursCostPerHour=8000` sets illustrative hourly rates for business hours
and all other times. Use the same field names in JSON. Omit `offHoursCostPerHour` for one flat rate. Set business
days and hours in Setup, in the site's time zone. The default is Monday to Friday, 08:00–18:00.
