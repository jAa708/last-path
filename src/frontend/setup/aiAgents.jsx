import React from 'react';
import { Box, CodeBlock, Heading, Inline, Label, Link, LinkButton, List, ListItem, Stack, Text, Textfield, xcss } from '@forge/react';
import { AskCabPrep, Small, useRovo } from '../parts';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const content = xcss({ maxWidth: '820px' });
// Use the fixed ID from api.js even when Jira provides no extension context.
const server = 'https://mcp.atlassian.com/forge/beab026c-3b77-4029-bd1b-0fed859c32bd';
const docs = 'https://github.com/jAa708/last-path/blob/main/docs';
const questions = [
  'Which changes could take a service down this Saturday?',
  'Which single item would hurt us most if it failed?',
  'Prepare this week\'s CAB',
];

const Card = ({ children }) => <Box xcss={card}><Box xcss={content}><Stack space="space.150">{children}</Stack></Box></Box>;

export function AiAgents() {
  const rovo = useRovo();
  return (
    <Stack space="space.200">
      <Card>
        <Heading size="small">Ask CAB Prep in Rovo</Heading>
        <Text>CAB Prep explains each risk, tests other times and prepares the CAB. It asks you before it changes anything in Jira.</Text>
        {rovo ? (
          <Inline space="space.100" shouldWrap>
            {questions.map((q) => <AskCabPrep key={q} enabled={rovo} prompt={q} text={q} appearance="default" />)}
          </Inline>
        ) : (
          <Stack space="space.050">
            <Box><Text>Open Ask Rovo → CAB Prep (Last Path) and try one of these.</Text></Box>
            <List type="unordered">{questions.map((q) => <ListItem key={q}>{q}</ListItem>)}</List>
          </Stack>
        )}
      </Card>
      <Card>
        <Heading size="small">Connect other AI agents (MCP)</Heading>
        <Text>Coding agents, chat clients and pipelines can ask Last Path before they touch a server. Ten tools read and check. One drafts a service map for you to review here. None of them edits Jira.</Text>
        <List type="ordered">
          <ListItem>An organization admin opens Atlassian Administration → Apps → Sites → your site → Connected apps → Last Path → Tools.</ListItem>
          <ListItem>Under Expose tools to MCP-compatible apps, choose Enable tools.</ListItem>
          <ListItem>Add this server to any MCP client that signs in with OAuth 2.1.</ListItem>
        </List>
        <Stack space="space.050">
          <Label labelFor="lp-mcp-address">MCP server address</Label>
          <Textfield id="lp-mcp-address" value={server} isReadOnly />
        </Stack>
        <Stack space="space.050">
          <Small>In Claude Code, run this once:</Small>
          <CodeBlock language="shell" shouldWrapLongLines text={`claude mcp add --transport http last-path ${server}`} />
        </Stack>
        <Text>In a pipeline, the deployment-gate tool answers pass, fail or review. <Link href={`${docs}/mcp.md`} openNewTab>See the eleven tools and real answers</Link></Text>
      </Card>
      <Card>
        <Heading size="small">Check every change before CAB approval</Heading>
        <Text>One Jira Automation rule can ask CAB Prep about each change and post the answer on it.</Text>
        <List type="ordered">
          <ListItem>In your change project, trigger the rule when a user moves a change to Awaiting CAB approval.</ListItem>
          <ListItem>Use CAB Prep (Last Path) with write actions off to explain the change.</ListItem>
          <ListItem>{'Post {{agentResponse}} as a comment on the change.'}</ListItem>
        </List>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <LinkButton href="/jira/settings/automation">Open Jira automation</LinkButton>
          <Link href={`${docs}/automation-rovo-agent.md`} openNewTab>Read the setup steps</Link>
        </Inline>
      </Card>
    </Stack>
  );
}
