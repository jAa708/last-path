---
name: map-a-service
description: Turn a description, a wiki page, a list of servers or infrastructure code into a draft service map for Last Path, so a Jira administrator can review it instead of typing it. Use it when someone wants to add a service, says an item is missing, or asks how to get started with the map.
allowed-tools: find-items map-health draft-service-map
---

# Map a service

A service map answers two questions for each service: what does it need, and how many of each kind must stay up. Start with
one service. A small map that is right beats a large one that is guessed.

## 1. Collect what is known

From the person's message, page or file, list:

- the service, by the name the business uses;
- the items it needs: servers, databases, switches, storage, network links;
- which of those items can replace each other.

Never invent an item, a count or a cost. Leave out what nobody told you.

## 2. Look at what is already there, before you ask anything

Call `find-items` with each name or type. Shared items (network, storage, sign-in, databases) are often on the map already.
Reuse their ids. A draft may point to ids that exist only in the current map.

`find-items` also lists the redundancy groups those items belong to, with their id and minimum. When the service uses such a
group, write only `depends,<service>,<group id>`. Do not write the group or its members again, do not depend on each member
(that would say the service needs all of them), and do not ask for its minimum: the map has it. Tell the person which group
and minimum you reused.

Items and groups on the map keep their name, type, data centre and minimum unless your draft says otherwise. If the map already
has a group you drafted, with the same members or with more detail, Last Path keeps the saved one and says so. Report that too.

## 3. Ask only what is missing

For each group that is not on the map, ask the one question documents rarely answer: "How many of these must stay up for the
service to work?" Ask for all of them in one message. With more than five, ask first about the groups that most services
share, and leave the rest out of the question. If the person does not know, leave `k` out for that group. The draft then
assumes 1 and lists it as a fact to confirm.

Ask about a busy hour, not a quiet one: one read replica of two can be enough at night and too few on a weekday morning.

## 4. Write the draft

Follow `references/map-format.md`. Call `draft-service-map` with the text in `map` and, in `source`, where the facts came
from ("wiki page Payroll architecture", "message from the database team").

One draft per person: a new one replaces the one you have waiting.

If the answer lists errors, correct those lines and send the whole draft again. Nothing is saved until it is valid.

## 5. Hand it over

Report from the answer: what the draft adds, what it changes, and every group with its minimum, first the assumed ones. Say
that nothing has changed yet, and that a Jira administrator reviews it in **Last Path setup > Service map**.
If it replaced a waiting draft, repeat the service names from the reply.

To check a service that is already mapped, call `map-health` with its name and report its single points of failure.
