import React, { type ComponentType } from 'react';
import { Platform, StyleSheet, View, type ViewStyle } from 'react-native';

import { spacing } from '../../../../design-tokens';
import { Card, Column, Divider, Icon, Row, Text } from '../../../atoms';
import { Sheet } from '../../../organisms';
import { ExpandableAddress } from '../sendDetails/expandableAddress';
import { SendAssetRow } from '../sendDetails/sendAssetRow';

import type { IconName } from '../../../atoms';

type TransactionState = 'failure' | 'processing' | 'success';

export type SentToken = {
  token: {
    tokenId: string;
    displayShortName: string;
    /** The avatar's text when there is no image; `displayShortName` otherwise. */
    avatarFallback?: string;
    decimals?: number;
    metadata?: { image?: string };
  };
  amount: string;
};

export type TransactionDetails = {
  sentTokens: SentToken[];
  recipientAddress: string;
  /** Omit when no fee is known: the card then has no fee row. */
  fee?: string;
};

interface SendResultSheetProps {
  transactionState: { status: TransactionState; blockchain: string };
  subtitle: string;
  icon: {
    name: IconName;
    strokeWidth?: number;
    size?: number;
  };
  transactionDetails?: TransactionDetails;
  errorDetails?: {
    title: string;
    description: string;
    errorCode?: string;
    timestamp?: string;
    requestId?: string;
  };
  labels?: {
    sentLabel: string;
    recipientLabel: string;
    feeLabel: string;
  };
  testID?: string;
  /**
   * Rendered under the subtitle while processing and kept in the failure
   * layout (e.g. a live verification checklist). Hidden on success.
   */
  ProcessingDetail?: ComponentType;
}

const RecipientAddress = ({
  address,
  labels,
}: {
  address: string;
  labels: { recipientLabel: string };
}) => (
  <Row justifyContent="space-between" alignItems="flex-start" gap={spacing.S}>
    <Text.M variant="secondary" testID="send-result-recipient-label">
      {labels.recipientLabel}
    </Text.M>
    <View style={styles.recipientValue}>
      <ExpandableAddress value={address} testID="send-result-recipient-value" />
    </View>
  </Row>
);

const TransactionDetailsCard = ({
  transactionDetails,
  labels,
}: {
  transactionDetails: TransactionDetails;
  labels: {
    sentLabel: string;
    recipientLabel: string;
    feeLabel: string;
  };
}) => (
  <Card cardStyle={styles.transactionDetailsCard}>
    <Column gap={spacing.L}>
      <Row
        justifyContent="space-between"
        alignItems="flex-start"
        gap={spacing.S}>
        <Text.M variant="secondary" testID="send-result-sent-label">
          {labels.sentLabel}
        </Text.M>
        <Column
          alignItems="flex-end"
          gap={spacing.S}
          style={styles.recipientValue}>
          {transactionDetails.sentTokens.map((item, index) => (
            <SendAssetRow
              key={item.token.tokenId}
              amount={item.amount}
              name={item.token.displayShortName}
              image={item.token.metadata?.image}
              avatarFallback={item.token.avatarFallback}
              testID={`send-result-sent-token-${index}`}
              testIDs={{
                avatar: `send-result-sent-avatar-${index}`,
                amount: `send-result-sent-value-${index}`,
                name: `send-result-sent-short-name-${index}`,
                fullName: `send-result-sent-full-name-${index}`,
              }}
            />
          ))}
        </Column>
      </Row>
      <Divider />
      <RecipientAddress
        address={transactionDetails.recipientAddress}
        labels={labels}
      />
      {transactionDetails.fee !== undefined && (
        <>
          <Divider />
          <View style={styles.detailRow}>
            <Text.M variant="secondary" testID="send-result-fee-label">
              {labels.feeLabel}
            </Text.M>
            <Text.M testID="send-result-fee-value">
              {transactionDetails.fee}
            </Text.M>
          </View>
        </>
      )}
    </Column>
  </Card>
);

export const SendResultTemplate = ({
  transactionState,
  subtitle,
  icon,
  transactionDetails,
  labels,
  errorDetails,
  testID,
  ProcessingDetail,
}: SendResultSheetProps) => {
  const isSuccess = transactionState.status === 'success';

  return (
    <Sheet.Scroll keyboardAware testID={testID} style={styles.scroll}>
      <Column>
        <Column
          gap={spacing.M}
          alignItems="center"
          style={styles.content}
          justifyContent="center">
          <Icon
            name={icon.name}
            size={icon.size || 48}
            strokeWidth={icon.strokeWidth}
            testID="send-result-icon"
          />
          <Text.M align="center" testID="send-result-subtitle">
            {subtitle}
          </Text.M>
        </Column>
        {!!ProcessingDetail && !isSuccess && (
          <View style={styles.processingDetail}>
            <ProcessingDetail />
          </View>
        )}
        {!!transactionDetails && isSuccess && !!labels && (
          <TransactionDetailsCard
            transactionDetails={transactionDetails}
            labels={labels}
          />
        )}
        {!!errorDetails && (
          <Card cardStyle={styles.errorDetails}>
            <Text.M variant="secondary" testID="send-result-error-title">
              {errorDetails.title}
            </Text.M>
            <Text.M testID="send-result-error-description">
              {errorDetails.description}
            </Text.M>
            {!!errorDetails.errorCode && (
              <Text.M testID="send-result-error-code">
                {errorDetails.errorCode}
              </Text.M>
            )}
            {!!errorDetails.timestamp && (
              <Text.M testID="send-result-error-timestamp">
                {errorDetails.timestamp}
              </Text.M>
            )}
            {!!errorDetails.requestId && (
              <Text.M testID="send-result-error-request-id">
                {errorDetails.requestId}
              </Text.M>
            )}
          </Card>
        )}
      </Column>
    </Sheet.Scroll>
  );
};

const styles = StyleSheet.create({
  // Expansion must not shift amounts when a web scrollbar becomes necessary.
  scroll: {
    ...Platform.select({ web: { scrollbarGutter: 'stable' } as ViewStyle }),
  },
  content: {
    paddingVertical: spacing.XXXXL,
  },
  transactionDetailsCard: {
    marginBottom: spacing.XXXL,
    backgroundColor: 'transparent',
    borderWidth: 0,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.S,
  },
  recipientValue: {
    flex: 1,
    minWidth: 0,
    alignItems: 'flex-end',
  },
  errorDetails: {
    marginBottom: spacing.XXXL,
  },
  processingDetail: {
    marginBottom: spacing.XXXL,
  },
});
