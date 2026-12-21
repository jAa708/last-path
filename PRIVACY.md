# Last Path · Privacy policy

Effective 21 December 2026.

Last Path is a Forge app that runs entirely on Atlassian's Forge platform, inside the Atlassian site where it is
installed.

**What it stores.** In Forge app storage on your site:

- the service dependency map: configuration item names, redundancy groups, and business services with user counts
  and cost per hour;
- the maintenance windows (weekly rules) and freezes;
- settings: the schedule's time zone, the rollback time, the JQL search and the ids and names of the fields Last Path
  reads changes from, a summary of the last sync (counts, and up to 20 examples of item names that are not in the
  map, with their work item keys), and for the demo its project, its week and the ids of its work items;
- for each tracked change: the work item id and key, its summary as of the last time it was saved or synced, its
  planned window, its configuration items, its own rollback time if it has one, and whether it came from the Jira
  search or was added by hand;
- the last verdict written to each tracked work item;
- the ids of tracked work items Last Path could not read at its last check (at most once an hour, when someone opens
  the board);
- a cache of the "facts to verify", recomputed every hour or sooner when the schedule moves on;
- recovery records for an operation that was interrupted (loading, resetting or removing the demo): the previous
  map, the work item ids and keys involved and the progress so far. They are kept until the operation is finished
  or cancelled from Last Path setup;
- short, random aliases for tracked work item ids, so findings can be referred to without exposing Jira ids. An
  alias is dropped when its work item leaves the schedule;
- short-lived markers that stop the same operation from running twice. One of them, which blocks a second CAB pack
  within a minute, includes the Atlassian account ID of the person who asked for the pack. The job that links a new
  CAB pack to its changes also keeps that account ID for one hour, so only that person can finish the links.

A proposed re-slot plan holds the keys, summaries and windows of the work items it would move. It also holds the
Atlassian account ID of the person who asked for it, so that only that person can apply it. The app refuses a plan
older than one hour. Forge storage deletes expired entries on its own schedule, which can take longer than the hour.
Last Path stores no names, email addresses or other profile data. A work item summary is free text and can contain
anything its author wrote.

When someone opens the board (at most once an hour), Last Path removes from its storage the changes that ended more
than 14 days ago, and asks Jira to remove their `last-path` property. If Jira refuses or does not answer, Last Path
keeps a small cleanup marker and tries again on later visits.

**What people see.**
- Work item keys and summaries appear only to people who can see that work item in Jira. If Jira cannot confirm what
  someone can see, other work items are not named. The work item someone is looking at, or asks the agent about after
  Jira showed it to them, is always named.
- Service names, maintenance windows and configuration items are not restricted: everyone who can use the app sees the
  service map. A finding that involves a work item you cannot see shows it as "a work item you cannot see", with the
  time it runs and the configuration items it takes down, because they are needed to explain the finding. Its key and
  summary are never shown.
- Comments on moved work items and the CAB pack are read by everyone who can see them. They name a related change only
  if it is in the same project and has no issue security level; when the project cannot be confirmed, no related
  change is named. Any other change appears as "a restricted change", "a change in another project" or "another
  change".

**What it reads from Jira.** When changes come from Jira, Last Path runs the administrator's JQL search as the app and
reads, for each work item it returns, the key, summary, status, resolution and the fields chosen in setup (planned
start, planned end and the items taken down). It does this when someone opens the board, before the Rovo agent or an
MCP tool answers (at most every two minutes), and when an administrator clicks Sync now. Keys and summaries are then
shown only as described below.

**What it writes to Jira.**
- *Load demo:* creates demo work items labelled `last-path-demo`. In a project whose work type has planned start and
  end fields, it fills them (and the items field) with the demo's times.
- *Save a change in its sidebar, or apply a re-slot,* when the change comes from Jira: writes the planned start and
  end (and, from the sidebar, the items field) into that work item, as the person who clicked, with their edit
  permission.
- *Apply a re-slot:* adds a comment to each moved work item that mentions the person who applied it, when that person
  may comment there (the board reports any comment Jira did not add or confirm). The comment is an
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
- **Reset demo to its starting state** puts back the demo map, the demo times and the demo changes, and untracks any
  other change (removing its `last-path` property). Comments, links and CAB packs created in the meantime stay in
  Jira.
- **Remove demo…** clears the map, the windows, the schedule and the stored verdicts, and asks Jira to remove the
  `last-path` property from tracked work items. You choose whether it also deletes the demo work items, with your own
  delete permission.
- After you uninstall, Atlassian deletes Forge-hosted app data according to its hosted storage lifecycle.
- What Last Path wrote into Jira stays in Jira until you remove it, because it is ordinary Jira data: comments, issue
  properties, demo work items and CAB packs.

**Contact.** Questions: open an issue at https://github.com/jAa708/last-path/issues
