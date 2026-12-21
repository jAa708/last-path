# Last Path · Privacy policy

Effective 21 December 2026.

Last Path is a Forge app that runs entirely on Atlassian's Forge platform, inside the Atlassian site where it is
installed.

**What it stores.** In Forge app storage on your site:

- the service dependency map: configuration item names, redundancy groups, and business services with user counts
  and cost per hour;
- the maintenance windows and freezes;
- for each tracked change: the work item id and key, its summary as of the last time it was saved in Last Path, its
  planned window and its configuration items;
- the last verdict written to each tracked work item;
- the ids of tracked work items Last Path could not read at its last hourly check.

A change leaves Last Path's storage 14 days after it ends, and its `last-path` property is removed from the work
item.

A proposed re-slot plan holds the keys, summaries and windows of the work items it would move. It also holds the
Atlassian account ID of the person who asked for it, so that only that person can apply it. The app refuses a plan
older than one hour; Forge storage may keep an expired plan for up to 48 hours before deleting it. Last Path stores no
names, email addresses or other profile data. A work item summary is free text and can contain anything its author
wrote.

**What people see.**
- Work item keys and summaries appear only to people who can see that work item in Jira. If Jira cannot confirm what
  someone can see, no work item is named.
- An outage on a service you can see may involve a work item you cannot see. That work item then appears as "a work
  item you cannot see", with the time it runs and the configuration items it takes down, because they are needed to
  explain the outage. Its key and summary are never shown.
- Comments on moved work items and the CAB pack are read by everyone who can see them. They name only changes from the
  same project that have no issue security level. Any other change appears as "a restricted change" or "a change in
  another project".

**What it writes to Jira.**
- *Load demo:* creates demo work items labelled `last-path-demo`.
- *Apply a re-slot:* adds a comment to each moved work item that mentions the person who applied it. The comment is an
  internal note in Jira Service Management projects, and an ordinary comment in other project types.
- *Create CAB pack:* creates one work item labelled `last-path-cab-pack`, linked to the changes involved. It mentions
  the person who asked for it.
- *Every tracked change:* Last Path keeps the work item property `last-path` up to date. It holds the planned window,
  configuration items, verdict and affected services. Jira indexes it for JQL search.

**What leaves the Atlassian platform.**
- The app makes no calls to external services and uses no third-party analytics.
- The Rovo agent runs inside Atlassian's platform.
- MCP: if a site or organization admin turns on external MCP access for this app, the answers of its four tools go to
  the MCP client that the person connects. That can be a third-party AI client. The answers include service names,
  work item keys and summaries the person can see, times and the configuration items involved.

**Retention and deletion.**
- **Remove demo** in Last Path setup clears the map, the schedule and the stored verdicts. It removes the `last-path`
  property from tracked work items and can delete the demo work items, with your own delete permission.
- After you uninstall, Atlassian deletes Forge-hosted app data according to its hosted storage lifecycle.
- What Last Path wrote into Jira stays in Jira until you remove it, because it is ordinary Jira data: comments, issue
  properties, demo work items and CAB packs.

**Contact.** Questions: open an issue at https://github.com/jAa708/last-path/issues
