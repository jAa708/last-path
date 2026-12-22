import React, { useState } from 'react';
import { Box, Button, Inline, LoadingButton, SectionMessage, Stack, Text, User } from '@forge/react';
import { plural } from '../api';
import { Failure, Small } from '../parts';

const entries = [['services', 'service'], ['groups', 'group'], ['cis', 'item']];

function describeCounts(counts, empty) {
  const names = entries.filter(([key]) => counts[key] > 0).map(([key, noun]) => plural(counts[key], noun));
  const last = names.pop();
  if (!last) return empty;
  return names.length ? `${names.join(', ')} and ${last}` : last;
}

export function MapDrafts({ list, error, onRetry, tz, assets, editing, locked, busy, onReview, onDiscard }) {
  const [confirmId, setConfirmId] = useState(null);
  if (!list.length && !error) return null;
  const timestamp = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz });
  return (
    <Stack space="space.100">
      {error ? <Failure title="Map drafts could not load" error={error} onRetry={onRetry} /> : null}
      {list.length ? (
        <SectionMessage appearance="information" title="Map draft to review">
          <Stack space="space.200">
            {assets ? <Box><Text>Choose “Edit in Last Path instead” to review and add a draft.</Text></Box>
              : editing ? <Box><Text>Close the current map form to review a draft.</Text></Box> : null}
            {list.map((draft) => (
              <Stack key={draft.id} space="space.050">
                <Inline space="space.075" alignBlock="center"><Text>Saved by</Text><User accountId={draft.accountId} /></Inline>
                <Small>{`Saved ${timestamp.format(draft.createdAt)} ${tz}.`}</Small>
                {draft.source ? <Small>{`From ${draft.source}`}</Small> : null}
                <Box><Text>{`Adds ${describeCounts(draft.counts.added, 'no entries')}. Changes ${describeCounts(draft.counts.changed, 'no existing entries')}.`}</Text></Box>
                {confirmId === draft.id ? (
                  <Stack space="space.050">
                    <Box><Text>Discard this draft?</Text></Box>
                    <Inline space="space.100">
                      <Button appearance="warning" isDisabled={locked} onClick={() => {
                        setConfirmId(null);
                        return onDiscard(draft.id);
                      }}>Discard draft</Button>
                      <Button appearance="subtle" isDisabled={locked} onClick={() => setConfirmId(null)}>Cancel</Button>
                    </Inline>
                  </Stack>
                ) : (
                  <Inline space="space.100">
                    <LoadingButton appearance="primary" isLoading={busy === `review:${draft.id}`}
                      isDisabled={locked || assets || editing} onClick={() => onReview(draft.id)}>Review</LoadingButton>
                    <LoadingButton appearance="subtle" isLoading={busy === `discard:${draft.id}`}
                      isDisabled={locked} onClick={() => setConfirmId(draft.id)}>Discard</LoadingButton>
                  </Inline>
                )}
              </Stack>
            ))}
          </Stack>
        </SectionMessage>
      ) : null}
    </Stack>
  );
}
