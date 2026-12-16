import React from 'react';
import { StyleSheet, View } from 'react-native';

import { spacing } from '../../../design-tokens';
import { Text } from '../../atoms';
import { DropdownMenu } from '../../molecules/dropdownMenu/dropdownMenu';

export interface DerivationTypeOption {
  value: string;
  label: string;
  description: string;
}

export const HardwareDerivationField = ({
  derivationType,
  derivationTypeLabel,
  derivationTypeOptions,
  onDerivationTypeChange,
}: {
  derivationType?: string;
  derivationTypeLabel?: string;
  derivationTypeOptions?: DerivationTypeOption[];
  onDerivationTypeChange?: (type: string) => void;
}) => {
  if (
    !derivationTypeOptions ||
    !derivationType ||
    !onDerivationTypeChange ||
    !derivationTypeLabel
  )
    return null;
  const selectedDerivationOption = derivationTypeOptions.find(
    option => option.value === derivationType,
  );
  return (
    <View>
      <Text.S variant="primary" style={styles.label}>
        {derivationTypeLabel}
      </Text.S>
      <DropdownMenu
        items={derivationTypeOptions.map(o => ({
          id: o.value,
          text: o.label,
        }))}
        title={selectedDerivationOption?.label ?? derivationType}
        selectedItemId={derivationType}
        onSelectItem={index => {
          const selected = derivationTypeOptions[index];
          if (selected) onDerivationTypeChange(selected.value);
        }}
        maxVisibleItems={4}
        testID="hardware-setup-derivation-type"
      />
      <View style={styles.tooltipContainer}>
        {derivationTypeOptions.map(o => (
          <Text.XS key={o.value} variant="secondary" style={styles.tooltipLine}>
            {o.label}: {o.description}
          </Text.XS>
        ))}
      </View>
    </View>
  );
};
const styles = StyleSheet.create({
  label: { marginBottom: spacing.S },
  tooltipContainer: {
    marginTop: spacing.S,
    gap: spacing.XS,
  },
  tooltipLine: {
    lineHeight: 18,
  },
});
