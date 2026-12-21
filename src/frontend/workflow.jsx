import React, { useState } from 'react';
import { Box, Checkbox, Heading, Inline, LoadingButton, Stack, Text, xcss } from '@forge/react';
import { call } from './api';
import { Failure } from './parts';

const card = xcss({ padding: 'space.200', borderRadius: 'radius.large', backgroundColor: 'elevation.surface.raised', boxShadow: 'elevation.shadow.raised' });

export function WorkflowSetting({ enabled, demo, locked, onSaved }) {
  const [draft, setDraft] = useState(enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const save = async () => {
    if (locked || busy || draft === enabled) return;
    setBusy(true);
    setError(null);
    try {
      await call('saveWorkflow', { enabled: draft, previous: enabled, demo });
      await onSaved();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading size="small">Change workflow</Heading>
        <Checkbox label="Comment on a change when it creates an outage or leaves a service with no redundancy"
          isChecked={draft} onChange={() => setDraft(!draft)} isDisabled={locked || busy} />
        <Box><Text size="small">Last Path updates one comment as the risk changes or clears. It skips pinned and done changes. In service projects the comment is an internal note.</Text></Box>
        {demo ? <Box><Text size="small">This setting applies only to demo work items while the demo is loaded.</Text></Box> : null}
        <Inline><LoadingButton isLoading={busy} isDisabled={locked || busy || draft === enabled} onClick={save}>Save comment setting</LoadingButton></Inline>
        {error ? <Failure error={error} /> : null}
      </Stack>
    </Box>
  );
}
