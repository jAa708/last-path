# Last Path · Privacy policy

Effective 20 December 2026.

Last Path is a Forge app that runs entirely on Atlassian's Forge platform, inside the Atlassian site where it is
installed.

**What it stores.** In Forge app storage on your site: the service dependency map (configuration item names,
redundancy groups, business services with user counts and cost per hour), maintenance windows, and the planned window
and configuration items of each tracked change (keyed by Jira work item key), plus a short log of applied re-slots
(work item key, old and new window, reason, time). It does not store Atlassian account IDs, names, email addresses or
any other personal data.

**What it writes to Jira.** When you load the demo it creates demo work items labelled `last-path-demo`. When you apply
a re-slot it adds a comment to each moved work item and updates the work item property `last-path`.

**What leaves your site.** Nothing. The app makes no calls to external services (no data egress) and uses no
third-party analytics. Rovo, if you use the CAB Prep agent, runs inside your Atlassian site under Atlassian's terms.

**Retention and deletion.** Data stays in your site's Forge storage until you uninstall the app, after which Atlassian
deletes Forge-hosted app data according to its hosted storage lifecycle. Demo work items are ordinary Jira work items
you can delete like any other.

**Contact.** Questions: open an issue at https://github.com/jAa708/last-path/issues
