import React, { useState } from 'react';
import { Box, Checkbox, Heading, Inline, LoadingButton, SectionMessage, Stack, Text, xcss } from '@forge/react';
import { call } from './api';
import { Failure, Small } from './parts';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });

export function WorkflowSetting({ enabled, demo, locked, onSaved }) {
  const [draft, setDraft] = useState(enabled);
  const [previous, setPrevious] = useState(enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);
  const save = async () => {
    if (locked || busy || draft === previous) return;
    setBusy(true);
    setError(null);
    try {
      const setting = await call('saveWorkflow', { enabled: draft, previous, demo });
      setPrevious(setting.enabled);
      setSaved(true);
      if (onSaved) await onSaved();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading size="small">Alerts on changes</Heading>
        <Checkbox label="Comment on a change when it creates an outage or leaves a service with no redundancy"
          isChecked={draft} onChange={() => { setDraft(!draft); setSaved(false); }} isDisabled={locked || busy} />
        <Small>Last Path updates one comment as the risk changes or clears. It skips pinned and completed changes. In service projects, the comment is an internal note.</Small>
        {demo ? <Small>This setting applies only to demo work items while the demo is loaded.</Small> : null}
        <Inline><LoadingButton isLoading={busy} isDisabled={locked || busy || draft === previous} onClick={save}>Save comment setting</LoadingButton></Inline>
        {saved ? <SectionMessage appearance="success"><Text>Comment setting saved.</Text></SectionMessage> : null}
        {error ? <Failure error={error} /> : null}
      </Stack>
    </Box>
  );
}
