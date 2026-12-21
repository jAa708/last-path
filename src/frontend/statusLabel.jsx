import React from 'react';
import { Box, Inline, Text, xcss } from '@forge/react';

// A UI Kit Lozenge can ellipsize its contents even when its parent Inline
// wraps. Keep the verdict colours, but let the words flow in narrow cells.
// The Inline keeps the tint as wide as its words, not as wide as the cell.
const label = (backgroundColor) => xcss({
  backgroundColor, borderRadius: 'radius.small', maxWidth: '100%',
  paddingBlock: 'space.025', paddingInline: 'space.075',
});
const styles = {
  removed: label('color.background.danger'),
  moved: label('color.background.warning'),
  new: label('color.background.discovery'),
  success: label('color.background.success'),
  inprogress: label('color.background.information'),
  default: label('color.background.neutral'),
};

export function StatusLabel({ appearance, children }) {
  return (
    <Inline>
      <Box xcss={styles[appearance] || styles.default}>
        <Text size="small" weight="bold">{children}</Text>
      </Box>
    </Inline>
  );
}
