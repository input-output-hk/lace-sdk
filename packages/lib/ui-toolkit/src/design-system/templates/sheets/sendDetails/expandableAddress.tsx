import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, type TextStyle } from 'react-native';

import { spacing } from '../../../../design-tokens';
import { Icon, Row, Text } from '../../../atoms';
import { truncateText } from '../../../util';

export const ExpandableAddress = ({
  value,
  testID,
}: {
  value: string;
  testID: string;
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const summary = truncateText(value);
  const canExpand = summary !== value;
  const text = (
    <Text.M align="right" style={styles.value} testID={testID}>
      {isExpanded ? value : summary}
    </Text.M>
  );

  if (!canExpand) return text;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={value}
      accessibilityState={{ expanded: isExpanded }}
      aria-expanded={isExpanded}
      onPress={() => {
        setIsExpanded(previous => !previous);
      }}
      style={styles.button}>
      <Row gap={spacing.XS} alignItems="flex-start" justifyContent="flex-end">
        {text}
        <Icon name={isExpanded ? 'CaretUp' : 'CaretDown'} size={16} />
      </Row>
    </Pressable>
  );
};

const styles = StyleSheet.create({
  button: { width: '100%', minHeight: 44, justifyContent: 'center' },
  value: {
    flexShrink: 1,
    minWidth: 0,
    ...Platform.select({ web: { overflowWrap: 'anywhere' } as TextStyle }),
  },
});
