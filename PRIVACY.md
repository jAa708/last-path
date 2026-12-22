# Last Path · Privacy policy

Effective 21 December 2026.

Last Path is a Forge app that runs entirely on Atlassian's Forge platform, inside the Atlassian site where it is
installed.

**What it stores.** Last Path keeps the following in Forge app storage on your site.

- the service map with item ids, names, types and any data centres, group members and minimums, service
  dependencies, user counts and hourly rates including any off-hours rates.
- for an Assets map, the object keys and labels, the schema id and name, the service type id or AQL filter, the
  selected number and text attribute ids and excluded reference ids, the last successful read time and any
  refresh error. For each group an administrator confirms, the app stores a local override with the minimum
  running count and an identifier derived from the service key, object type and member keys. It keeps the group
  and its members in the map. It checks those choices again on every refresh.
- the selected CAB project id and key, work type id and name, and a version for detecting concurrent edits.
- separate workflow comment settings for the site and demo. To update one comment per work item, Last Path
  keeps work item and comment ids, a random recovery token, a digest of the message, the check time and status,
  the schedule and sync versions and a random marker for changes to who can see the work. It keeps these receipts
  even when tracking stops, so tracking the same item again can reuse the note. Short-lived markers group edits
  by work item id and retry interrupted checks.
- the maintenance windows (weekly rules) and freezes.
- the schedule's time zone, the rollback time, the JQL search and the ids and names of the fields Last Path
  reads changes from, a summary of the last sync (counts, and up to 20 examples of item names that are not in the
  map, with their work item keys), and for the demo its project, its week and the ids of its work items.
- for each tracked change, the work item id and key, its summary as of the last time it was saved or synced, its
  planned window, its configuration items, its own rollback time if it has one, and whether it came from the Jira
  search or was added by hand.
- the id and name of the **Affected services** field when identified in Jira Service Management, and a flag
  for tracked Jira changes that name services without identifying the items taken down. The app does not
  store a copy of the field’s list of services.
- for each tracked change, whether its item field is empty in Jira. When it is, Last Path compares the title with the ids and names on
  the service map. It does not save what it finds as items of the change. A saved look back keeps the ids of the changes whose
  items came from the title.
- the last verdict written to each tracked work item.
- the ids of tracked work items Last Path could not read at its last check (at most once an hour, when someone opens
  the board).
- a cache of the "facts to verify", recomputed every hour or sooner when the schedule moves on.
- for each redundancy number an administrator marks as confirmed: the group's id, its two numbers, a fingerprint of its members and
  the date. Not who marked it. It stops counting after 90 days or when the group changes, is deleted the next time a number
  is marked, and is removed when the demo is reset or removed.
- recovery records for loading, resetting or removing the demo. These include the previous
  map, the work item ids and keys involved and the progress so far. They are kept until the operation is finished
  or cancelled from Last Path setup.
- short, random aliases for tracked work item ids, so findings can be referred to without exposing Jira ids. An
  alias is dropped when its work item leaves the schedule.
- short-lived markers that stop the same operation from running twice. One of them, which blocks a second CAB pack
  within a minute, includes the Atlassian account ID of the person who asked for the pack. The job that links a new
  CAB pack to its changes also keeps that account ID for one hour, so only that person can finish the links.

A proposed re-slot plan, including one requested over MCP, holds work item identifiers, proposed and original
windows, reasons for the moves and checks for changes since the proposal. It also holds the Atlassian account ID
of the person who asked for it, so that only that person can apply it. The app refuses a plan
older than one hour. A pointer from the account ID to its latest plan lasts the same hour. Forge storage deletes expired
entries on its own schedule, which can take longer than the hour.

A map draft, sent from Rovo or an MCP client, holds the CSV or JSON as it was sent, an optional note on where it came from,
the Atlassian account ID of the sender, counts of what it adds or changes and its dates. There is one per account and at
most five per site. Anyone signed in who can use the tool can send one. Only a Jira administrator can list, open, add or
discard them. A draft is removed when it is added, discarded or replaced, when the demo is reset or removed, or after 14 days.

A look back at past changes keeps one record per site: the administrator's search, the period, the counts and estimates and
up to ten findings with the ids of the work items behind them. Each new run replaces it. Loading, resetting or removing the
demo deletes it.

Last Path does not copy names or email addresses from user profiles. Free text in work item summaries, map labels
and queries can contain anything the author wrote.

When someone opens the board (at most once an hour), Last Path removes from its storage the changes that ended more
than 14 days ago, and asks Jira to remove their `last-path` property. If Jira refuses or does not answer, Last Path
keeps a small cleanup marker and tries again on later visits.

**What people see.**
- Work item keys and summaries appear only to people who can see that work item in Jira. If Jira cannot confirm what
  someone can see, other work items are not named. The work item someone is looking at, or asks the agent about after
  Jira showed it to them, is always named.
- Service names, maintenance windows and configuration items are not restricted: everyone who can use the app sees the
  service map. A finding that involves a work item you cannot see counts it as "a change you cannot see". Last Path shows the affected services, the time and the
  cost. It keeps the key, the title and the items of that change hidden.
- The sidebar reads **Affected services** with the viewer’s Jira access. It matches service ids or names to the
  map for display. Map health counts only changes the viewer can see that name services without items.
- Workflow comments, comments on moved work items and the CAB pack name a related change only if it is in the
  same project and has no issue security level. When the project cannot be confirmed, no related change is named.
  Any other change appears as "a restricted change", "a change in another project" or "another change".

**What it reads from Assets.** Setup uses your access to list the workspace, schemas, types and attributes and to
read the services and their dependencies. After you connect the map, the hourly read runs as the app. Assets returns
objects with attributes. Last Path uses ids, keys, labels, object types, outgoing references, selected numbers
and optional text attributes for item type and location. It saves the map and choices above, without storing
the raw responses, icons or unrelated attributes.
The saved AQL filter may contain names. Everyone who can use Last Path can see the resulting map.
Only connect data you can share with that audience. The app never writes to Assets.

**What it reads from Jira.** When changes come from Jira, Last Path runs the administrator's JQL search as the app and
reads, for each work item it returns, the key, summary, status, resolution, labels and the fields chosen in setup
(planned start, planned end and the items taken down). When available, it also reads **Affected services** to
identify changes that still need items. It does this when someone opens the board, before the Rovo agent or an
MCP tool answers (at most every two minutes), every hour and when an administrator clicks Sync now. It also receives
work item creation and update events. It uses the id and changed fields to check current values, membership, pins
and status as the app. It does not store event payloads. For an Assets field it reads the label, key and object
identity and may store a short identity digest to detect ambiguous matches. After a move it reads assignee and
reporter account ids as the person applying, for Jira mentions. It does not keep their profiles.

*Look back* runs the administrator's search over closed changes with the Jira access of the person asking. It reads the same
fields for up to 1,000 work items, writes nothing to Jira and does not change the schedule. A saved finding is shown only
to people who can see every work item in it.

**What it writes to Jira.**
- *Load demo:* creates demo work items labelled `last-path-demo`. In a project whose work type has planned start and
  end fields, it fills them and the items field. The two SSO reboots also carry `last-path-downtime-40m`.
  Reset restores that label, as does an administrator advancing a Jira-backed demo week. The hourly scan
  reads the labels without changing them.
- *Save a change in its sidebar, or apply a re-slot,* when the change comes from Jira: writes the planned start and
  end (and, from the sidebar, the items field) into that work item, as the person who clicked, with their edit
  permission.
- *Add items from titles in Map health:* writes only the items field of the changes you ticked, as the administrator who clicked,
  if that person can edit the work item and the field is still empty.
- *Apply safe times* adds the label `last-path-moved` as the person applying. Where they may comment, the app names
  that person, records their confirmation of **Owners agreed** on the board and mentions the assignee and reporter
  (except that person) to request re-approval if needed. The board reports unconfirmed labels and comments.
- *Workflow comments* are optional and start off outside the demo. The app posts and updates one comment on a
  change with the risk, services, times, related changes and a link to the board. It stores a recovery token on
  the comment. Both kinds of comment are internal notes in Jira Service Management and ordinary comments elsewhere.
- *Create CAB pack* creates one work item labelled `last-path-cab-pack` and mentions the person who asked for it.
  Links are limited to unrestricted changes in the destination project.
- *Every tracked change:* Last Path keeps the work item property `last-path` up to date. It holds the planned window,
  configuration items, verdict and services at risk according to the map. Jira indexes it for JQL search.
  Last Path never edits **Affected services** or copies that field’s values into the property.

**What leaves the Atlassian platform.**
- The app makes no calls to external services and uses no third-party analytics.
- The Rovo agent runs inside Atlassian's platform.
- If an administrator turns on external MCP access, the [tools](docs/mcp.md) send answers in prose and JSON
  to the connected client. This may be a third-party AI client. Answers can include service and item names,
  single points of failure, estimated costs, times, visible work item keys and summaries, warnings and proposed
  moves. The client can also send a map draft, which waits for a Jira administrator. Anyone who can use the app can send
  one. Each person has one draft at a time and the site keeps up to five. The tools cannot
  apply a plan, change the map or edit Jira.

**Retention and deletion.**
- **Reset demo to its starting state** puts back the demo map, the demo times and the demo changes, and untracks any
  other change (removing its `last-path` property). Comments, links and CAB packs created in the meantime stay in
  Jira.
- **Remove demo…** restores the saved team setup and removes demo changes from the schedule. You choose whether
  it also deletes the demo work items, with your own delete permission. If you keep them, Last Path removes the
  40-minute duration label from the two recorded SSO reboots with your edit permission. Other labels stay.
  The CAB destination stays in place.
- **Edit in Last Path instead** stops hourly Assets reads and removes the saved connection settings, including
  group overrides. The map keeps the resulting groups, item aliases and dependencies until you change it.
- After you uninstall, Atlassian deletes Forge-hosted app data according to its hosted storage lifecycle.
- What Last Path wrote into Jira stays in Jira until you remove it, because it is ordinary Jira data: comments, issue
  properties, demo work items and CAB packs.

**Contact.** Questions: open an issue at https://github.com/jAa708/last-path/issues
