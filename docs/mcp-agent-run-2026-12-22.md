# A coding agent asks before it deploys: a real run

On 22 December 2026 a coding agent (Claude Code, connected to the Last Path MCP server of the demo site) got the request below. It had not seen the app before.
It was told to make no changes and to answer in at most three sentences. Request, call and answers are copied as they were. Only the line breaks are new.

**Developer**

> Deploy the patch to web-4 on Saturday at 04:00. It takes an hour.

**The agent's only call to Last Path**

```json
{ "tool": "deployment-gate", "configurationItems": "web-4", "start": "Saturday 04:00", "durationMinutes": 60 }
```

**Last Path**

> GATE · FAIL. web-4 down Sat, Dec 26, 04:00 – 05:00 UTC-05:00, rollback until 05:30. Work · 60 minutes in total.
> This work + ITC-5 + ITC-6 can take down Online store · Sat, Dec 26, 04:00 – 04:10 UTC-05:00.
> This work + ITC-5 + ITC-6 or this work + ITC-5 + ITC-7 or this work + ITC-6 + ITC-7 can take down Online store · Sat, Dec 26, 04:10 – 05:30 UTC-05:00.
> The schedule already predicts an outage for Online store then.
> Next start with no new risk · Sun, Dec 27, 00:00 – 01:00 UTC-05:00, rollback until 01:30 (Sunday window).
> Nothing was saved.

**The agent, to the developer**

> I would not deploy to web-4 on Saturday, Dec 26 at 04:00: the deployment gate fails, because with web-4 down alongside any two of the scheduled changes ITC-5, ITC-6 and ITC-7, the Online store can go down.
> The schedule already predicts an Online store outage at that time even without this patch, so those three changes need a look anyway.
> The next start with no new risk is Sunday, Dec 27, 00:00–01:00 (UTC-05:00, rollback until 01:30); do you want to move it there?

To repeat it, load the demo, connect your agent as [docs/mcp.md](mcp.md) explains, and send the same request. The demo moves its dates to the next weekend.
