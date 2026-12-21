# Post a CAB risk check when a change reaches approval

Use Jira Automation to put CAB Prep's assessment on the change before the change
advisory board (CAB) reviews it. Start with a project where Last Path tracks
changes and the team can use **CAB Prep (Last Path)** in Rovo.

1. Open **Automation** in the change project's settings and create a rule.
   Limit its scope to that project. In the rule details, select
   **Only user actions can trigger this flow** so another automation cannot start it.
2. Set the trigger to **Work item transitioned**. For the destination, select
   your workflow's CAB approval status. If several work types share that
   status, add a condition for your change work type.
3. Add **Use agent** and select **CAB Prep (Last Path)**. Keep write actions off
   for this step. Use this prompt.

   > Call explain-change for {{issue.key}}. Answer in at most three sentences.
   > Give the verdict, the affected services and the changes involved, keeping
   > each combination together. Include any warning about missing information
   > or uncertainty. If the change was not checked, say so.

4. Add **Comment on work item**. Set the comment body to `{{agentResponse}}`
   and choose **CAB Prep (Last Path)** as the author under **Added as**.
   This action posts the comment. The agent step only reads the change.
5. Enable the rule. Have a team member transition a test change to CAB approval.
   Check the rule's audit log and compare the comment with **Outage check**
   on the work item. Confirm the comment's audience before using the rule for
   restricted changes.

Rovo usage applies each time the agent runs. The comment records the assessment
at transition time. Recheck the board if the schedule changes before approval.
