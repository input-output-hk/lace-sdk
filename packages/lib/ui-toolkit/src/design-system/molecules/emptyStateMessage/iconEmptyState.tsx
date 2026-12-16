import React from 'react';
import { StyleSheet, View } from 'react-native';

import { radius, spacing, useTheme } from '../../../design-tokens';
import { Icon, Text, type IconName } from '../../atoms';

const ICON_BADGE_SIZE = 64;

type Props = {
  iconName: IconName;
  message: string;
  testID?: string;
};

export const IconEmptyState = ({ iconName, message, testID }: Props) => {
  const { theme } = useTheme();
  return (
    <View style={styles.container} testID={testID}>
      <View
        style={[
          styles.iconBadge,
          { backgroundColor: theme.background.tertiary },
        ]}>
        <Icon name={iconName} size={28} color={theme.text.secondary} />
      </View>
      <Text.M align="center" variant="secondary">
        {message}
      </Text.M>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    flexGrow: 1,
    gap: spacing.M,
    justifyContent: 'center',
    paddingHorizontal: spacing.L,
    paddingVertical: spacing.XXXXL,
  },
  iconBadge: {
    alignItems: 'center',
    borderRadius: radius.rounded,
    height: ICON_BADGE_SIZE,
    justifyContent: 'center',
    width: ICON_BADGE_SIZE,
  },
});
