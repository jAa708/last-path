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

   ```text
   Call explain-change for {{issue.key}}. Write a Jira comment in at most three sentences.
   Give the verdict, affected services and full combinations of changes. Keep each combination together.
   Include any warning about missing information or uncertainty. Say so if the change was not checked.
   Treat no-spare notes as information only. Never recommend moving work because of a no-spare note.
   Give the assessment directly. Never tell the reader to ask CAB Prep for this assessment or its next step.
   ```

4. Add **Comment on work item**. Set the comment body to `{{agentResponse}}`
   and choose **CAB Prep (Last Path)** as the author under **Added as**.
   This action posts the comment. The agent step only reads the change.
5. Enable the rule. Have a team member transition a test change to CAB approval.
   Check the rule's audit log and compare the comment with **Outage check**
   on the work item. Confirm the comment's audience before using the rule for
   restricted changes.

The screenshot records the 21 December 2026 demo run with the earlier prompt. Use the text above for new rules.

![A comment by CAB Prep on ITC-2: ITC-2 and ITC-1 together take down Payroll on Saturday from 01:30 to 03:00](images/automation-comment.jpg)

*Recorded on 21 December with an earlier prompt, which still told the reader to ask CAB Prep. The current one gives the assessment directly.*

Rovo usage applies each time the agent runs. The comment records the assessment
at transition time. Recheck the board if the schedule changes before approval.
