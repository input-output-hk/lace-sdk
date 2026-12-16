import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, type TextStyle } from 'react-native';

import { spacing } from '../../../../design-tokens';
import { Avatar, Icon, Row, Text } from '../../../atoms';
import { getAssetImageUrl, truncateText } from '../../../util';

interface SendAssetRowProps {
  amount: string;
  name: string;
  image?: string;
  /** The avatar's text when there is no image; `name` otherwise. */
  avatarFallback?: string;
  secondaryAmount?: boolean;
  testID: string;
  testIDs: { avatar: string; amount: string; name: string; fullName: string };
}

export const SendAssetRow = ({
  amount,
  name,
  image,
  avatarFallback,
  secondaryAmount = false,
  testID,
  testIDs,
}: SendAssetRowProps) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const summary = truncateText(name);
  const canExpand = summary !== name;

  return (
    <Row
      gap={spacing.S}
      alignItems="flex-start"
      justifyContent="flex-end"
      style={styles.container}
      testID={testID}>
      <Row gap={spacing.S} alignItems="center" style={styles.amountGroup}>
        <Avatar
          content={{
            ...(image && { img: { uri: getAssetImageUrl(image) } }),
            fallback: avatarFallback ?? name,
          }}
          size={25}
          shape="squared"
          testID={testIDs.avatar}
        />
        <Text.M
          align="right"
          style={styles.amount}
          variant={secondaryAmount ? 'secondary' : 'primary'}
          testID={testIDs.amount}>
          {amount}
        </Text.M>
      </Row>
      {canExpand ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={name}
          accessibilityState={{ expanded: isExpanded }}
          aria-expanded={isExpanded}
          onPress={() => {
            setIsExpanded(previous => !previous);
          }}
          style={[styles.identity, isExpanded && styles.expandedIdentity]}>
          <Row
            gap={spacing.XS}
            alignItems="flex-start"
            justifyContent="flex-end"
            testID={isExpanded ? testIDs.fullName : undefined}>
            <Text.M
              align="right"
              numberOfLines={isExpanded ? undefined : 1}
              ellipsizeMode="middle"
              selectable={isExpanded}
              style={styles.value}
              testID={testIDs.name}>
              {isExpanded ? name : summary}
            </Text.M>
            <Icon name={isExpanded ? 'CaretUp' : 'CaretDown'} size={16} />
          </Row>
        </Pressable>
      ) : (
        <Text.M align="right" style={styles.shortName} testID={testIDs.name}>
          {name}
        </Text.M>
      )}
    </Row>
  );
};

const styles = StyleSheet.create({
  container: { width: '100%', minWidth: 0, flexWrap: 'wrap' },
  amountGroup: { maxWidth: '100%', minHeight: 44 },
  amount: {
    flexShrink: 1,
    minWidth: 0,
    ...Platform.select({ web: { overflowWrap: 'anywhere' } as TextStyle }),
  },
  identity: {
    flexShrink: 1,
    maxWidth: '100%',
    minWidth: 0,
    minHeight: 44,
    justifyContent: 'center',
  },
  expandedIdentity: { flexBasis: 80, flexGrow: 1 },
  shortName: {
    alignSelf: 'center',
    flexShrink: 1,
    maxWidth: '100%',
    minWidth: 0,
    ...Platform.select({ web: { overflowWrap: 'anywhere' } as TextStyle }),
  },
  value: {
    flexShrink: 1,
    minWidth: 0,
    ...Platform.select({ web: { overflowWrap: 'anywhere' } as TextStyle }),
  },
});
