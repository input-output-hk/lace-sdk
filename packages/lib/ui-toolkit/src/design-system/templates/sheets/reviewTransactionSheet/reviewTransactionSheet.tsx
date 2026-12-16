import type { ImageURISource, ViewStyle } from 'react-native';

import React from 'react';
import { Platform, StyleSheet } from 'react-native';

import { spacing } from '../../../../design-tokens';
import {
  type AssetToSend,
  type FeeEntry,
} from '../../../../utils/sendSheetUtils';
import { Column, CustomTag, Divider, Icon, Row, Text } from '../../../atoms';
import { Sheet } from '../../../organisms';
import { ExpandableAddress } from '../sendDetails/expandableAddress';
import { SendAssetRow } from '../sendDetails/sendAssetRow';

import type { IconName } from '../../../atoms/icons/Icon';

type Address = {
  value: string;
  resolvedValue?: string;
  proprietaryState: 'Foreign' | 'Own';
};

type TransactionDetail = {
  tickerValueAndSymbol: string;
  currencyValueAndName: string;
};

interface ReviewTransactionSheetProps {
  labels: {
    accountLabel: string;
    sendingLabel: string;
    recipientsAddressLabel: string;
    expiresByLabel: string;
    notesLabel: string;
    amountLabel: string;
    estimatedFeeLabel: string;
    totalAndFeesLabel: string;
    totalBreakDownLabel: string;
    /** Label of the withdrawals row; the row shows only with `withdrawalsValue`. */
    withdrawalsLabel?: string;
  };
  values: {
    accountValue: {
      name: string;
      image?: ImageURISource;
      blockchainName?: IconName;
    };
    recipientsAddressValue: Address;
    expiresByDate: {
      date: string;
      time: string;
    };
    notesValue: string;
    amountValue: TransactionDetail;
    estimatedFeeValue: FeeEntry;
    totalAndFeesValue: TransactionDetail;
    assetsToSend: AssetToSend[];
    /** What the transaction withdraws, e.g. staking rewards; omit when none. */
    withdrawalsValue?: TransactionDetail;
  };
  /** Optional node rendered inside `Sheet.Scroll` immediately after the
   *  account row (before the sending / recipient rows). Used by the wallet
   *  app to surface an inline security-alert for a compromised source
   *  account without navigating away from the review sheet. */
  belowAccountSlot?: React.ReactNode;
}

export const ReviewTransactionTemplate = ({
  labels,
  values,
  belowAccountSlot,
}: ReviewTransactionSheetProps) => {
  const {
    accountLabel,
    sendingLabel,
    recipientsAddressLabel,
    expiresByLabel,
    notesLabel,
    // amountLabel,
    estimatedFeeLabel,
    totalAndFeesLabel,
    totalBreakDownLabel,
    withdrawalsLabel,
  } = labels;
  const {
    accountValue,
    recipientsAddressValue,
    expiresByDate,
    notesValue,
    estimatedFeeValue,
    totalAndFeesValue,
    assetsToSend,
    withdrawalsValue,
  } = values;

  const recipientAddressLabelColor =
    recipientsAddressValue.proprietaryState === 'Foreign'
      ? 'primary'
      : 'negative';

  return (
    <Sheet.Scroll keyboardAware style={styles.scroll}>
      <Column style={styles.container} gap={spacing.L}>
        <Row justifyContent="space-between">
          <Text.M variant="secondary" testID="review-transaction-account-label">
            {accountLabel}
          </Text.M>
          <CustomTag
            label={accountValue.name}
            imageSource={accountValue.image}
            icon={
              accountValue.blockchainName ? (
                <Icon name={accountValue.blockchainName} size={16} />
              ) : undefined
            }
            color="white"
            testID="review-transaction-account-value"
          />
        </Row>
        {belowAccountSlot}
        <Divider />
        <Row
          justifyContent="space-between"
          gap={spacing.M}
          alignItems="flex-start">
          <Text.M variant="secondary" testID="review-transaction-sending-label">
            {sendingLabel}
          </Text.M>
          <Column
            alignItems="flex-end"
            gap={spacing.M}
            style={styles.assetValues}>
            {assetsToSend?.map((asset, index) => (
              <SendAssetRow
                key={asset.token.tokenId}
                amount={asset.value}
                name={asset.token.displayShortName}
                image={asset.token.metadata?.image}
                secondaryAmount
                testID={`review-transaction-asset-${index}`}
                testIDs={{
                  avatar: `review-transaction-asset-${index}-avatar`,
                  amount: `review-transaction-asset-${index}-value`,
                  name: `review-transaction-asset-${index}-short-name`,
                  fullName: `review-transaction-asset-${index}-full-name`,
                }}
              />
            ))}
          </Column>
        </Row>
        <Divider />

        <Row justifyContent="space-between" gap={spacing.S}>
          <Text.M
            numberOfLines={2}
            style={styles.recipientsAddressLabel}
            variant="secondary"
            testID="review-transaction-recipients-address-label">
            {recipientsAddressLabel}
          </Text.M>
          <Column
            gap={spacing.XS}
            alignItems="flex-end"
            style={styles.recipientValues}>
            <CustomTag
              label={recipientsAddressValue.proprietaryState}
              backgroundType="semiTransparent"
              color={recipientAddressLabelColor}
              size="S"
              testID="review-transaction-recipients-address-proprietary-state"
            />

            <ExpandableAddress
              value={recipientsAddressValue.value}
              testID="review-transaction-recipients-address-value"
            />
            {!!recipientsAddressValue.resolvedValue && (
              <ExpandableAddress
                value={recipientsAddressValue.resolvedValue}
                testID="review-transaction-recipients-address-resolved-value"
              />
            )}
          </Column>
        </Row>
        <Divider />
        {!!expiresByDate.date && !!expiresByDate.time && (
          <>
            <Row justifyContent="space-between">
              <Text.M
                variant="secondary"
                testID="review-transaction-expires-by-label">
                {expiresByLabel}
              </Text.M>
              <Column alignItems="flex-end">
                <Text.M testID="review-transaction-expires-by-date">
                  {expiresByDate.date}
                </Text.M>
                <Text.M
                  variant="secondary"
                  testID="review-transaction-expires-by-time">
                  {expiresByDate.time}
                </Text.M>
              </Column>
            </Row>
            <Divider />
          </>
        )}
        {!!notesValue && (
          <>
            <Row justifyContent="space-between" gap={spacing.M}>
              <Text.M
                variant="secondary"
                testID="review-transaction-notes-label">
                {notesLabel}
              </Text.M>
              <Text.M
                style={styles.notesValue}
                variant="secondary"
                testID="review-transaction-notes-value">
                {notesValue}
              </Text.M>
            </Row>
            <Divider />
          </>
        )}

        <Text.M
          style={styles.totalBreakDownLabel}
          testID="review-transaction-total-breakdown-label">
          {totalBreakDownLabel}
        </Text.M>
        <Divider />
        <Row justifyContent="space-between">
          <Text.M
            variant="secondary"
            testID="review-transaction-estimated-fee-label">
            {estimatedFeeLabel}
          </Text.M>
          <Column alignItems="flex-end">
            <Text.M testID="review-transaction-estimated-fee-value">
              {`${estimatedFeeValue.value} ${estimatedFeeValue.token.displayShortName}`}
            </Text.M>
            {!!estimatedFeeValue.amount && (
              <Text.M
                variant="secondary"
                testID="review-transaction-estimated-fee-amount">
                {`${estimatedFeeValue.amount} ${estimatedFeeValue.currency}`}
              </Text.M>
            )}
          </Column>
        </Row>
        <Divider />
        {!!withdrawalsValue && (
          <>
            <Row justifyContent="space-between">
              <Text.M
                variant="secondary"
                testID="review-transaction-withdrawals-label">
                {withdrawalsLabel}
              </Text.M>
              <Column alignItems="flex-end">
                <Text.M testID="review-transaction-withdrawals-value">
                  {withdrawalsValue.tickerValueAndSymbol}
                </Text.M>
                {!!withdrawalsValue.currencyValueAndName && (
                  <Text.M
                    variant="secondary"
                    testID="review-transaction-withdrawals-amount">
                    {withdrawalsValue.currencyValueAndName}
                  </Text.M>
                )}
              </Column>
            </Row>
            <Divider />
          </>
        )}
        <Row justifyContent="space-between">
          <Text.M
            variant="secondary"
            testID="review-transaction-total-and-fees-label">
            {totalAndFeesLabel}
          </Text.M>
          <Column alignItems="flex-end">
            <Text.M testID="review-transaction-ticker-value-and-symbol">
              {totalAndFeesValue.tickerValueAndSymbol}
            </Text.M>
            <Text.M
              variant="secondary"
              testID="review-transaction-currency-value-and-name">
              {totalAndFeesValue.currencyValueAndName}
            </Text.M>
          </Column>
        </Row>
      </Column>
    </Sheet.Scroll>
  );
};

const styles = StyleSheet.create({
  // Expansion must not shift amounts when a web scrollbar becomes necessary.
  scroll: {
    ...Platform.select({ web: { scrollbarGutter: 'stable' } as ViewStyle }),
  },
  container: {
    paddingHorizontal: spacing.M,
    flex: 1,
  },
  totalBreakDownLabel: { alignSelf: 'center' },
  assetValues: { flex: 1, minWidth: 0 },
  notesValue: { flex: 1, minWidth: 0, textAlign: 'right' },
  recipientsAddressLabel: {
    maxWidth: '50%',
  },
  recipientValues: {
    flex: 1,
  },
});
