# Set up Last Path for your team

## Set it up for your team

You need two things: a map that says which items can cover for each other, and changes that name the items they take
down. Start with one service whose owner knows the answer. A service with two redundant pairs is about a dozen lines of
CSV. Setup has a tab for each step.

1. **Service map.** In Assets, choose a schema and your business service type, or filter with AQL. Follow outgoing
   dependency references only and untick unrelated links such as owners. When a service links to several items of the same
   type, Last Path suggests a group. Confirm it only if they really can replace each other. Otherwise the service needs
   every item. No Assets? Use the [sample files](../samples/README.md), or the
   [starter schema](assets-starter-schema.md) in a sandbox.
2. **Changes and windows.** Enter a JQL search such as `issuetype = Change AND statusCategory != Done`, then pick
   **Planned start**, **Planned end** and the field that names the items taken down: an Assets object field, text, labels
   with a prefix, components or a select list. Preview the matches and choose **Connect and sync**. Add your
   maintenance windows, weekly or monthly (“second Tuesday, 22:00 to 04:00”), and freezes. The form shows the next three dates of each one. Last Path keeps its own list because it cannot read them from Jira’s change calendar.
3. **Costs and rules.** Set the time kept free after each change to undo it, the business hours for cost estimates and
   who can apply a plan.
4. **CAB and AI agents.** Choose where CAB packs are created and copy the MCP address.

Last Path reads up to [**2,000 objects**](../src/backend/assetsMap.js) in one schema. The hourly refresh keeps the previous
map if a read fails or a confirmed group’s membership changes. Last Path never writes to Assets.

Jira Service Management’s **Affected services** field says which services a change concerns, not which items it takes
down. A change without items is **Not checked** until somebody adds them. If its title names them, as in “Patch web-4”, the sidebar offers
them with one click, and **Map health** lists up to 20 such changes so that you can add them together. With an Assets field, add them in Jira.

## Use it at the CAB

| What you see | What to do |
|---|---|
| Outage | Separate the listed changes. Each can leave the service up on its own. |
| No spare left | The service still runs. Restore a spare before another failure can take it down. |
| No spare while it runs (information only) | A single change leaves a new point of failure. Treat this as information, separate from the joint verdict. |
| Planned outage | One change takes the service down by itself. Arrange downtime approval. |
| Safe | No outage or joint lost spare was found for this change. Check warnings and no-spare notes. |
| Not checked | Supply missing items, fix unknown IDs or extend the service map. |

**Create CAB pack** writes an agenda in Jira, or updates the open one for the same period. It lists the decisions to take
and links the changes. Under **Facts to confirm**, the board lists the redundancy numbers that a verdict depends on. When an owner
says a number is right, an administrator marks it there. The board and the next packs stop asking for 90 days, or until the group changes. You can also
[use CAB Prep in Jira Automation](automation-rovo-agent.md).

For rolling work, label a change `last-path-rolling` for one item at a time, `last-path-batch-2` for two or
`last-path-batch-25pct` for a quarter rounded up. For a short interruption inside a long booking, use a label such as
`last-path-downtime-20m`. Keep fixed work in place with `last-path-pinned`.
