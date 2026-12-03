import { ActivityType } from '@lace-contract/activities';
import { Cardano, toMergedBatchView } from '@lace-lib/cardano-core';
import { BigIntMath } from '@lace-lib/cardano-util';
import { Err, Ok, type Result } from '@lace-lib/util';
import { catchError, from, map, of, switchMap } from 'rxjs';

import {
  computeNetFlows,
  type TokenTransferValue,
} from '../../compute-net-flows';
import {
  classifyExtensionTransaction,
  isAccountTokenOf,
} from '../../extensions';
import { outpointKey } from '../../util';

import { computeOwnNetCoins } from './compute-own-net-coins';
import { inputOutputTransformer } from './input-output-transform';
import {
  createTransactionInspector,
  fetchAssetsMetadata,
} from './transaction-inspectors';

import type { EnabledExtensionActivities } from '../../extensions';
import type {
  CardanoAccountMovement,
  CardanoRewardAccount,
  CardanoTokenMetadata,
  CardanoTransaction,
  ExtendedTxDetails,
  RequiredProtocolParameters,
  TxInput,
  TxSummary,
  TxMetadata,
} from '../../types';
import type { Activity, ActivityDetail } from '@lace-contract/activities';
import type { TokenId, TokenMetadata } from '@lace-contract/tokens';
import type { TokenTransferValue as SdkTokenTransferValue } from '@lace-lib/cardano-core';
import type {
  MetadataInspection,
  TransactionSummaryInspection,
} from '@lace-lib/cardano-core';
import type { Observable } from 'rxjs';
import type { Logger } from 'ts-log';

export type MapActivityToActivityDetailsParams = {
  activity: Activity;
  txDetails: ExtendedTxDetails;
  accountAddresses: Cardano.PaymentAddress[];
  rewardAccount: CardanoRewardAccount;
  protocolParameters: RequiredProtocolParameters;
  inputResolver: Cardano.InputResolver;
  getTokenMetadata: (
    tokenId: TokenId,
  ) => Observable<Result<TokenMetadata<CardanoTokenMetadata>, Error>>;
  logger: Logger;
  enabledExtensionActivities: EnabledExtensionActivities;
};

export type BuildCardanoTransactionParams = {
  logger: Logger;
  enabledExtensionActivities: EnabledExtensionActivities;
  txDetails: Pick<
    ExtendedTxDetails,
    'auxiliaryData' | 'body' | 'id' | 'inputSource' | 'witness'
  > & {
    body: Pick<
      Cardano.HydratedTxBody,
      | 'certificates'
      | 'directDeposits'
      | 'donation'
      | 'fee'
      | 'inputs'
      | 'outputs'
      | 'proposalProcedures'
      | 'subTransactions'
      | 'votingProcedures'
      | 'withdrawals'
    >;
  };
  summary: Pick<
    TransactionSummaryInspection,
    | 'coins'
    | 'collateral'
    | 'deposit'
    | 'resolvedInputs'
    | 'returnedDeposit'
    | 'unresolved'
  >;
  metadata: MetadataInspection;
  assetsInfo: Map<Cardano.AssetId, TokenMetadata<CardanoTokenMetadata>>;
  accountAddresses: Cardano.PaymentAddress[];
  rewardAccount: Cardano.RewardAccount;
  protocolParameters: RequiredProtocolParameters;
  tokenTransfer: {
    fromAddress: Map<Cardano.PaymentAddress, SdkTokenTransferValue>;
    toAddress: Map<Cardano.PaymentAddress, SdkTokenTransferValue>;
  };
};

export const cardanoMetadatumToObject = (
  metadatum: Cardano.Metadatum,
): unknown[] | string => {
  if (typeof metadatum === 'string') {
    return metadatum;
  }

  if (typeof metadatum === 'bigint') {
    return metadatum.toString();
  }

  if (metadatum instanceof Map) {
    // Properly convert both key and value, since key can be a Metadatum as well
    return [...metadatum.entries()].map(([key, value]) => ({
      [typeof key === 'object' ? `[${key.constructor.name}]` : key.toString()]:
        cardanoMetadatumToObject(value),
    }));
  }

  if (Array.isArray(metadatum)) {
    return metadatum.map(item => cardanoMetadatumToObject(item));
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(metadatum);
  } catch {
    // If UTF-8 decoding fails, return a fallback representation
    return `[Invalid UTF-8: ${metadatum.length} bytes]`;
  }
};

export const transactionMetadataTransformer = (
  metadata: Cardano.TxMetadata,
): TxMetadata[] =>
  [...metadata.entries()].map(([key, value]) => ({
    key: key.toString(),
    value: cardanoMetadatumToObject(value),
  }));

const hasRegOrDeregCertificate = (
  certificates: Cardano.HydratedCertificate[] | undefined,
): boolean =>
  !!certificates?.some(cert =>
    Cardano.isCertType(cert, Cardano.RegAndDeregCertificateTypes),
  );

const MAX_SUMMARY_ADDRESSES = 5;

const withoutAssets = <T extends Pick<TxInput, 'value'>>(
  txInOut: T,
  isOmitted: (assetId: Cardano.AssetId) => boolean,
): T => {
  const { value } = txInOut;
  if (!value?.assets || ![...value.assets.keys()].some(isOmitted)) {
    return txInOut;
  }
  return {
    ...txInOut,
    value: {
      ...value,
      assets: new Map(
        [...value.assets].filter(([assetId]) => !isOmitted(assetId)),
      ),
    },
  };
};

const buildTxSummaryFromNetFlows = (
  netFlows: {
    from: Map<Cardano.PaymentAddress, TokenTransferValue>;
    to: Map<Cardano.PaymentAddress, TokenTransferValue>;
  },
  accountAddresses: Cardano.PaymentAddress[],
  isIncoming: boolean,
): TxSummary[] | undefined => {
  const ownSet = new Set(accountAddresses);
  if (isIncoming) {
    const senderAddrs = [...netFlows.from.keys()]
      .filter(addr => !ownSet.has(addr))
      .slice(0, MAX_SUMMARY_ADDRESSES);
    if (senderAddrs.length > 0) {
      const walletEntry = [...netFlows.to.entries()].find(([addr]) =>
        ownSet.has(addr),
      );
      // Returns undefined rather than emit a TxSummary with the wrong amount when inspectors disagree on sign.
      if (!walletEntry) return undefined;
      return [
        {
          addr: senderAddrs,
          amount: walletEntry[1].coins,
          type: ActivityType.Receive,
        },
      ];
    }
  }
  const foreignRecipients = [...netFlows.to.entries()].filter(
    ([addr]) => !ownSet.has(addr),
  );
  if (foreignRecipients.length === 0) return undefined;
  return foreignRecipients
    .slice(0, MAX_SUMMARY_ADDRESSES)
    .map(([addr, value]) => ({
      addr: [addr],
      amount: value.coins,
      type: ActivityType.Send,
    }));
};

/**
 * Maps the direct deposits or the withdrawals of a transaction, marking the
 * ones of the own staking account.
 */
const toAccountMovements = (
  movements: Cardano.Withdrawal[],
  ownRewardAccount: Cardano.RewardAccount,
): CardanoAccountMovement[] =>
  movements.map(({ stakeAddress, quantity }) => ({
    rewardAccount: stakeAddress,
    amount: quantity,
    isOwn: stakeAddress === ownRewardAccount,
  }));

/**
 * The voting procedures of the top level followed by those of every sub
 * transaction, since a vote can be cast by any level of a batch. Undefined
 * when no level votes.
 */
const collectVotingProcedures = ({
  votingProcedures,
  subTransactions,
}: Pick<Cardano.HydratedTxBody, 'subTransactions' | 'votingProcedures'>):
  | Cardano.VotingProcedures
  | undefined => {
  if (!subTransactions?.length) return votingProcedures;
  const allLevels = [
    ...(votingProcedures ?? []),
    ...subTransactions.flatMap(({ body }) => body.votingProcedures ?? []),
  ];
  return allLevels.length > 0 ? allLevels : undefined;
};

/**
 * The metadata entries of the top level followed by those of every sub
 * transaction, since each level of a batch carries its own auxiliary data.
 * A label used by several levels is listed once per level. Undefined when no
 * level carries any.
 */
const collectMetadata = ({
  auxiliaryData,
  body: { subTransactions },
}: BuildCardanoTransactionParams['txDetails']): TxMetadata[] | undefined => {
  const allLevels = [
    auxiliaryData,
    ...(subTransactions ?? []).map(
      subTransaction => subTransaction.auxiliaryData,
    ),
  ].flatMap(levelAuxiliaryData =>
    levelAuxiliaryData?.blob
      ? transactionMetadataTransformer(levelAuxiliaryData.blob)
      : [],
  );
  return allLevels.length > 0 ? allLevels : undefined;
};

/**
 * Whether another party pays the fee of a batch. Value is conserved across
 * the whole batch, not per level, so who owns the inputs of the top level
 * does not settle it: the top level can hand its inputs back in full while a
 * sub transaction of the account funds the fee. The account pays none of it
 * only when every input of the top level resolved to an address that is not
 * its own and those inputs cover everything the top level pays out, the fee
 * included. Withdrawals and refunded deposits of the top level are not
 * counted as funding, since they may be the account's. An unresolved top
 * level input may be own, so it counts as the account paying, as does a top
 * level without inputs. Never true for an ordinary transaction.
 */
const isBatchFeePaidByAnotherParty = ({
  body: {
    certificates,
    directDeposits,
    donation,
    fee,
    inputs,
    outputs,
    proposalProcedures,
    subTransactions,
  },
  resolvedInputs,
  accountAddresses,
  protocolParameters,
}: Pick<
  BuildCardanoTransactionParams,
  'accountAddresses' | 'protocolParameters'
> & {
  body: Pick<
    Cardano.HydratedTxBody,
    | 'certificates'
    | 'directDeposits'
    | 'donation'
    | 'fee'
    | 'inputs'
    | 'outputs'
    | 'proposalProcedures'
    | 'subTransactions'
  >;
  resolvedInputs: TransactionSummaryInspection['resolvedInputs'];
}): boolean => {
  if (!subTransactions?.length || inputs.length === 0) return false;
  const ownAddresses = new Set(accountAddresses);
  const resolvedByOutpoint = new Map(
    resolvedInputs.map(input => [outpointKey(input), input]),
  );
  const topLevelInputs = inputs.flatMap(input => {
    const resolved = resolvedByOutpoint.get(outpointKey(input));
    return resolved && !ownAddresses.has(resolved.address) ? [resolved] : [];
  });
  if (topLevelInputs.length !== inputs.length) return false;

  const funded = BigIntMath.sum(topLevelInputs.map(({ value }) => value.coins));
  const paidOut =
    BigIntMath.sum(outputs.map(({ value }) => value.coins)) +
    BigIntMath.sum((directDeposits ?? []).map(({ quantity }) => quantity)) +
    (donation ?? 0n) +
    (Cardano.util.computeImplicitCoin(
      protocolParameters,
      { certificates, proposalProcedures },
      [],
    ).deposit ?? 0n);
  return funded >= paidOut + fee;
};

const buildCardanoTransaction = ({
  txDetails,
  enabledExtensionActivities,
  summary,
  assetsInfo,
  accountAddresses,
  rewardAccount,
  protocolParameters,
  tokenTransfer,
}: BuildCardanoTransactionParams): CardanoTransaction => {
  const { subTransactions } = txDetails.body;
  const {
    outputs,
    proposalProcedures,
    certificates,
    donation,
    directDeposits,
    withdrawals,
  } = toMergedBatchView(txDetails).body;
  const { collateral, deposit, resolvedInputs, returnedDeposit } = summary;
  // Account tokens are no holding: the details list them nowhere, as the
  // balance and tokens do not.
  const isAccountToken = isAccountTokenOf(rewardAccount);
  const addrInputs = resolvedInputs.map(input =>
    inputOutputTransformer(withoutAssets(input, isAccountToken), assetsInfo),
  );
  const addrOutputs = outputs.map(output =>
    inputOutputTransformer(withoutAssets(output, isAccountToken), assetsInfo),
  );

  let txSummary: TxSummary[] | undefined;
  if (!hasRegOrDeregCertificate(certificates)) {
    const netFlows = computeNetFlows(
      tokenTransfer.fromAddress,
      tokenTransfer.toAddress,
      accountAddresses,
    );
    txSummary = buildTxSummaryFromNetFlows(
      netFlows,
      accountAddresses,
      computeOwnNetCoins({
        accountAddresses,
        rewardAccount,
        protocolParameters,
        txBody: txDetails.body,
        inputSource: txDetails.inputSource,
        summary,
      }) > 0n,
    );
  }

  return {
    deposit,
    returnedDeposit,
    donation,
    addrInputs,
    addrOutputs,
    metadata: collectMetadata(txDetails),
    collateral,
    votingProcedures: collectVotingProcedures(txDetails.body),
    proposalProcedures,
    certificates,
    txSummary,
    ...(subTransactions?.length
      ? { subTransactionCount: subTransactions.length }
      : {}),
    ...(isBatchFeePaidByAnotherParty({
      body: txDetails.body,
      resolvedInputs,
      accountAddresses,
      protocolParameters,
    })
      ? { isFeePaidByAnotherParty: true as const }
      : {}),
    ...(directDeposits?.length
      ? { directDeposits: toAccountMovements(directDeposits, rewardAccount) }
      : {}),
    ...(withdrawals?.length
      ? { withdrawals: toAccountMovements(withdrawals, rewardAccount) }
      : {}),
    ...classifyExtensionTransaction(txDetails, enabledExtensionActivities),
    // TODO: LW-13466 add pools in case of delegation transaction. Requires stakePoolProvider
  };
};

export const mapTransactionToActivityDetails = ({
  activity,
  txDetails,
  accountAddresses,
  rewardAccount,
  protocolParameters,
  inputResolver,
  getTokenMetadata,
  logger,
  enabledExtensionActivities,
}: MapActivityToActivityDetailsParams): Observable<
  Result<ActivityDetail<CardanoTransaction>, Error>
> => {
  const txSummaryInspector = createTransactionInspector({
    accountAddresses,
    rewardAccount,
    protocolParameters,
    inputResolver,
    logger,
  });

  return from(txSummaryInspector(txDetails)).pipe(
    switchMap(({ summary, metadata, tokenTransfer }) => {
      // Account tokens are no holding, so their metadata is never fetched.
      const isAccountToken = isAccountTokenOf(
        Cardano.RewardAccount(rewardAccount),
      );
      const listedAssets = new Map(
        [...summary.assets].filter(([assetId]) => !isAccountToken(assetId)),
      );
      return fetchAssetsMetadata(
        { assets: listedAssets },
        getTokenMetadata,
      ).pipe(
        map(assetsInfo => ({ summary, metadata, tokenTransfer, assetsInfo })),
      );
    }),
    map(({ summary, metadata, tokenTransfer, assetsInfo }) => ({
      fee: summary.fee.toString(),
      cardano: buildCardanoTransaction({
        txDetails,
        logger,
        enabledExtensionActivities,
        summary,
        metadata,
        assetsInfo,
        accountAddresses,
        rewardAccount: Cardano.RewardAccount(rewardAccount),
        protocolParameters,
        tokenTransfer,
      }),
    })),
    map(({ fee, cardano }) => {
      return Ok<ActivityDetail<CardanoTransaction>>({
        ...activity,
        fee,
        address: cardano.txSummary?.[0]?.addr[0] ?? '',
        blockchainSpecific: cardano,
      });
    }),
    catchError((error: Error) => {
      return of(Err(error));
    }),
  );
};
