import React from 'react';
import { Box, Button, Heading, Inline, LinkButton, List, ListItem, Lozenge, Stack, Text, xcss } from '@forge/react';
import { plural, syncLine, syncTone } from '../forms';
import { Small } from '../parts';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });
const riskSearch = '/issues/?jql=lastPathVerdict%20in%20(outage%2C%20%22no-redundancy%22)';

export function Steps({ hasMap, demo, mapSource, source, rules = [], defaultWindows, tz, alerts, onOpen }) {
  const own = hasMap && mapSource !== 'demo';
  const connected = source?.mode === 'jira';
  const mapText = mapSource === 'assets' ? 'Read from Assets.' : 'Your service map is saved.';
  const mapStatus = own ? 'Done' : demo && hasMap ? 'Demo' : 'To do';
  const jiraStatus = demo ? 'Demo' : connected && syncTone(source.lastSync) === 'success' ? 'Done' : 'To do';
  const jiraText = demo ? 'Connect your search after removing the demo.'
    : connected ? syncLine(source.lastSync) : 'Connect a Jira search or track work from each item’s Outage check.';
  const windowsStatus = demo ? 'Demo' : defaultWindows ? 'Check' : rules.length ? 'Done' : 'To do';
  const monthly = rules.filter((rule) => rule.repeat && rule.repeat !== 'weekly').length;
  const recurrence = [
    rules.length > monthly && plural(rules.length - monthly, 'weekly window'),
    monthly > 0 && plural(monthly, 'monthly window'),
  ].filter(Boolean).join(' and ');
  const windowsText = demo ? 'The demo has its own windows and freeze.'
    : defaultWindows ? 'Using the default windows: Saturday and Sunday, 00:00 to 06:00. Change them if your team works at other times.'
      : rules.length ? `${recurrence} in ${tz}.` : 'Set the hours when changes can run.';
  const steps = [
    { title: 'Service map', tab: 'Service map', button: 'Open service map', status: mapStatus,
      text: own ? mapText : hasMap ? 'The demo map is loaded.' : 'Bring a map from Assets or a file, or build one in the editor.' },
    { title: 'Changes from Jira', tab: 'Changes and windows', button: 'Open Jira change settings', status: jiraStatus, text: jiraText },
    { title: 'Maintenance windows', tab: 'Changes and windows', button: 'Open window settings', status: windowsStatus,
      text: windowsText },
    { title: 'Alerts', tab: 'Changes and windows', button: 'Open alert settings',
      status: alerts ? 'On' : 'Off', text: alerts ? 'Last Path adds internal comments for risky changes.' : 'Automatic comments on risky changes are off.' },
  ];
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="medium">{demo ? 'When you are ready for your own data' : 'Set up your team'}</Heading>
        {demo ? (
          <Stack space="space.050">
            <List type="ordered">
              <ListItem>Bring your service map now (Assets, CSV or the editor). The demo keeps running.</ListItem>
              <ListItem>Remove the demo.</ListItem>
              <ListItem>Connect your Jira change search.</ListItem>
              <ListItem>Set your maintenance windows.</ListItem>
            </List>
            <Text size="small">Steps 2 and 3 switch to your team's setup when you remove the demo.</Text>
          </Stack>
        ) : null}
        {steps.map(({ title, tab, button, status, text }) => (
          <Inline key={title} space="space.150" spread="space-between" alignBlock="center" shouldWrap>
            <Stack space="space.050">
              <Inline space="space.100" alignBlock="center">
                <Text weight="bold">{title}</Text>
                <Lozenge appearance={status === 'Done' || status === 'On' ? 'success' : status === 'Check' ? 'moved' : 'default'}>{status}</Lozenge>
              </Inline>
              <Small>{text}</Small>
            </Stack>
            <Inline space="space.100" shouldWrap>
              {title === 'Alerts' ? <LinkButton appearance="subtle" href={riskSearch}>Risky changes in Jira search</LinkButton> : null}
              <Button onClick={() => onOpen(tab)}>{button}</Button>
            </Inline>
          </Inline>
        ))}
      </Stack>
    </Box>
  );
}
