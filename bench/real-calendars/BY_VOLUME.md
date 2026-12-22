# Is your calendar busy enough?

Rows group the 74 public calendars by the maintenance windows they published per 30 days. Windows and overlaps are
**observed**. Joint outages are **simulated**: they use the middle setting of the [registered study](RESULTS.md), 200 maps per
calendar. Each figure is the median calendar of its row, per 30 days.

| Windows a month | Calendars | With any overlap | Overlapping pairs | Joint outages (simulated) | No spare left (simulated) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fewer than 5 | 63 | 27 | 0.00 | 0.00 | 0.00 |
| 5 to 10 | 1 | 1 | 1.09 | 0.00 | 0.00 |
| 10 or more | 10 | 10 | 32.5 | 0.64 | 0.42 |

**Rule of thumb: ten windows a month.** Every calendar above that line had overlaps. Below five a month there was almost
nothing to find, and a person reading the calendar is enough.

We chose these groups after seeing the results, so read the line as a guide and not as a tested threshold. A public calendar
only lists work that customers were told about. An internal change calendar usually holds more. Run **Look back** on your own
closed changes to get your own number.

Rebuild with `node bench/real-calendars/by-volume.js`.
