import { coalesceValueQuantities } from '@lace-lib/cardano-core';

import { executionUnitsFee } from './exact-fees';
import { batchScriptUsage, minAdaRequired } from './fees';
import { referenceScriptFee } from './reference-scripts';

import type { CollateralBodyFields } from './balancing';
import type { TransactionBuilderProtocolParameters } from './types';
import type { Cardano, Serialization } from '@lace-lib/cardano-core';

/**
 * Fallback collateral amount (5 ADA), used when the fee or the
 * collateralPercentage protocol parameter is 0 and the proportional
 * `ceil(fee * collateralPercentage / 100)` cannot be derived.
 */
const COLLATERAL_COVERAGE_TARGET = 5_000_000n;

/**
 * The collateral a transaction another party supplied may always put at
 * stake (5 ADA), whatever the collateral its fee could require. Wallets
 * conventionally set aside a UTxO of 5 ADA as collateral and dApps post it
 * whole, so a lower bound would refuse the common case. Above it, only the
 * collateral the ledger could require of the batch is accepted.
 */
export const SUPPLIED_COLLATERAL_EXPOSURE_FLOOR = 5_000_000n;

/**
 * Thrown when the available collateral UTxOs cannot fund the required
 * collateral and still leave a return output that meets the min-ADA rule.
 */
export class InsufficientCollateralError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InsufficientCollateralError';
  }
}

/** Where the unused collateral returns to, and the rule its output must meet. */
export interface CollateralReturnParams {
  /** The address that receives the collateral return. */
  returnAddress: Cardano.PaymentAddress;
  /** Protocol parameters supplying `coinsPerUtxoByte` for the min-ADA rule. */
  protocolParameters: Pick<
    TransactionBuilderProtocolParameters,
    'coinsPerUtxoByte'
  >;
}

/** The reference of a UTxO, as a collateral input lists it. */
const toTxIn = ([{ txId, index }]: Cardano.Utxo): Cardano.TxIn => ({
  txId,
  index,
});

/**
 * Picks the shortest prefix of `candidates`, in their order, that covers
 * `coverAmount` and leaves either nothing or a return output that meets the
 * min-ADA rule: the largest UTxOs until they cover the amount, then the
 * next largest while the return would fall below min-ADA.
 *
 * @param candidates - Collateral UTxOs, largest first.
 * @param coverAmount - Lovelace the collateral must cover.
 * @param returnParams - The return address and the min-ADA parameters.
 * @returns The `selected` prefix, or none when no prefix leaves a valid
 *   return, and the shortest ADA-only prefix that covers the amount as
 *   `absorbable`, whose remainder total collateral may absorb.
 */
const pickCollateral = (
  candidates: Cardano.Utxo[],
  coverAmount: bigint,
  { returnAddress, protocolParameters }: CollateralReturnParams,
): { selected?: Cardano.Utxo[]; absorbable?: Cardano.Utxo[] } => {
  let absorbable: Cardano.Utxo[] | undefined;
  for (let count = 1; count <= candidates.length; count++) {
    const prefix = candidates.slice(0, count);
    const total = coalesceValueQuantities(prefix.map(([, out]) => out.value));
    if (total.coins < coverAmount) continue;

    const returnCoin = total.coins - coverAmount;
    const hasAssets = (total.assets?.size ?? 0) > 0;
    if (returnCoin === 0n && !hasAssets) return { selected: prefix };

    const minReturn = minAdaRequired(
      {
        address: returnAddress,
        value: { coins: returnCoin, assets: total.assets },
      },
      BigInt(protocolParameters.coinsPerUtxoByte),
    );
    if (returnCoin >= minReturn) return { selected: prefix };
    if (!hasAssets && absorbable === undefined) absorbable = prefix;
  }
  return { absorbable };
};

/**
 * Selects collateral inputs largest-first from `pool`, as the cardano-c
 * transaction builder does (see {@link pickCollateral}), combining at most
 * `maxCollateralInputs`.
 *
 * When no selection within that limit leaves a valid return, an ADA-only
 * selection that covers the amount is still accepted when
 * `shouldAbsorbRemainder` is set, and its remainder is absorbed into total
 * collateral. Native assets can leave the collateral inputs only through the
 * return, so a selection carrying them always needs a valid one.
 *
 * @param pool - Candidate collateral UTxOs, in any order.
 * @param coverAmount - Lovelace the selected collateral must cover.
 * @param params - The return address, the protocol parameters and whether an
 *   ADA-only remainder below min-ADA may be absorbed into total collateral.
 * @returns The selected collateral UTxOs.
 * @throws `InsufficientCollateralError` When the pool cannot fund a valid return.
 */
export const selectCollateralInputs = (
  pool: readonly Cardano.Utxo[],
  coverAmount: bigint,
  {
    returnAddress,
    protocolParameters,
    shouldAbsorbRemainder,
  }: {
    returnAddress: Cardano.PaymentAddress;
    protocolParameters: Pick<
      TransactionBuilderProtocolParameters,
      'coinsPerUtxoByte' | 'maxCollateralInputs'
    >;
    shouldAbsorbRemainder: boolean;
  },
): Cardano.Utxo[] => {
  const maxInputs = protocolParameters.maxCollateralInputs;
  const sorted = [...pool].sort((a, b) => {
    const diff = (b[1].value.coins ?? 0n) - (a[1].value.coins ?? 0n);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  });
  const { selected, absorbable } = pickCollateral(
    sorted.slice(0, maxInputs),
    coverAmount,
    { returnAddress, protocolParameters },
  );
  if (selected) return selected;
  if (absorbable && shouldAbsorbRemainder) return absorbable;

  throw new InsufficientCollateralError(
    `Collateral UTxOs cannot cover ${coverAmount} lovelace plus a valid return output (max ${maxInputs} inputs)`,
  );
};

/**
 * Computes `totalCollateral` and (when there is a remainder or native assets)
 * `collateralReturn` for a given collateral amount drawn from the
 * `collateral` inputs. The return carries every native asset on them and
 * must meet the min-ADA rule.
 *
 * An ADA-only remainder below min-ADA cannot ship as an output, so the whole
 * of the inputs is declared as total collateral with no return: the ledger
 * checks only that total collateral equals the inputs minus the return and
 * covers `ceil(fee * collateralPercentage / 100)`, and both hold. Native
 * assets can only leave the collateral inputs through a return output, so a
 * return carrying them that cannot meet min-ADA is unrecoverable.
 *
 * @param collateral - The collateral inputs.
 * @param amount - The lovelace the collateral must cover.
 * @param returnParams - The return address and the min-ADA parameters.
 * @returns The total collateral and, when one is needed, the collateral return.
 * @throws `InsufficientCollateralError` When the inputs cannot fund the
 *   amount plus a valid return output.
 */
export const buildCollateralFields = (
  collateral: Cardano.Utxo[],
  amount: Cardano.Lovelace,
  { returnAddress, protocolParameters }: CollateralReturnParams,
): { totalCollateral: Cardano.Lovelace; collateralReturn?: Cardano.TxOut } => {
  const collateralValue = coalesceValueQuantities(
    collateral.map(([, out]) => out.value),
  );
  const returnCoin = collateralValue.coins - amount;
  if (returnCoin < 0n) {
    throw new InsufficientCollateralError(
      `Collateral inputs hold ${collateralValue.coins} lovelace but the required collateral is ${amount}`,
    );
  }
  const hasAssets = (collateralValue.assets?.size ?? 0) > 0;
  if (returnCoin === 0n && !hasAssets) {
    return { totalCollateral: amount };
  }
  const returnValue: Cardano.Value = { coins: returnCoin };
  if (hasAssets) returnValue.assets = collateralValue.assets;
  const collateralReturn: Cardano.TxOut = {
    address: returnAddress,
    value: returnValue,
  };
  const minReturn = minAdaRequired(
    collateralReturn,
    BigInt(protocolParameters.coinsPerUtxoByte),
  );
  if (returnCoin < minReturn) {
    if (hasAssets) {
      throw new InsufficientCollateralError(
        `Collateral return needs ${minReturn} lovelace but only ${returnCoin} is available`,
      );
    }
    return { totalCollateral: collateralValue.coins };
  }
  return { totalCollateral: amount, collateralReturn };
};

/**
 * The lovelace the ledger collects from the collateral inputs when a script
 * of the transaction fails: the total collateral when the body states one,
 * otherwise everything the collateral inputs hold beyond the collateral
 * return.
 *
 * A stated total is taken as stated. The ledger accepts it only when it
 * equals the collateral inputs less the collateral return, and a caller
 * that must not depend on that rejection compares the two itself.
 *
 * @param collateral - The collateral inputs.
 * @param fields - The collateral return and total collateral of the body.
 * @returns The lovelace at stake.
 */
export const collateralExposure = (
  collateral: readonly Cardano.Utxo[],
  {
    collateralReturn,
    totalCollateral,
  }: Pick<Cardano.TxBody, 'collateralReturn' | 'totalCollateral'>,
): Cardano.Lovelace =>
  totalCollateral ??
  collateral.reduce((total, [, output]) => total + output.value.coins, 0n) -
    (collateralReturn?.value.coins ?? 0n);

/**
 * The collateral the ledger requires of a body that pays `fee`:
 * `ceil(fee * collateralPercentage / 100)`, or
 * {@link COLLATERAL_COVERAGE_TARGET} when that cannot be derived.
 *
 * @param fee - The fee the body pays.
 * @param protocolParameters - Supplies `collateralPercentage`.
 * @returns The lovelace the collateral must cover.
 */
export const collateralForFee = (
  fee: Cardano.Lovelace,
  protocolParameters: Pick<
    TransactionBuilderProtocolParameters,
    'collateralPercentage'
  >,
): Cardano.Lovelace => {
  const percentage = BigInt(protocolParameters.collateralPercentage);
  return percentage === 0n || fee === 0n
    ? COLLATERAL_COVERAGE_TARGET
    : (fee * percentage + 99n) / 100n;
};

/**
 * The collateral fields a body ships at `fee`, drawn from the collateral
 * reserved before balancing. The ledger requires
 * `ceil(fee * collateralPercentage / 100)` collateral, while the reservation
 * covers the larger coverage target, so the inputs are reselected from the
 * reservation for the fee and their fields derived again. When no part of the
 * reservation leaves a valid return, the whole reservation ships and absorbs
 * the remainder.
 *
 * @param fee - The fee the body pays.
 * @param reservedCollateral - The collateral reserved before balancing,
 *   largest first.
 * @param params - The return address and the protocol parameters.
 * @returns The collateral inputs, total collateral and collateral return,
 *   or no fields without a reservation.
 * @throws `InsufficientCollateralError` When the reservation cannot fund the
 *   collateral the fee needs plus a valid return output.
 */
export const collateralFieldsForFee = (
  fee: Cardano.Lovelace,
  reservedCollateral: Cardano.Utxo[],
  {
    returnAddress,
    protocolParameters,
  }: {
    returnAddress: Cardano.PaymentAddress;
    protocolParameters: Pick<
      TransactionBuilderProtocolParameters,
      'coinsPerUtxoByte' | 'collateralPercentage'
    >;
  },
): CollateralBodyFields => {
  if (reservedCollateral.length === 0) return {};
  const amount = collateralForFee(fee, protocolParameters);
  const returnParams = { returnAddress, protocolParameters };
  const collateral =
    pickCollateral(reservedCollateral, amount, returnParams).selected ??
    reservedCollateral;
  return {
    collaterals: collateral.map(toTxIn),
    ...buildCollateralFields(collateral, amount, returnParams),
  };
};

/**
 * Lovelace the collateral reservation must cover so finalisation never fails
 * on an under-sized pick.
 *
 * Collateral is reserved before balancing so the fee prices it, but the
 * amount the ledger requires is `ceil(fee * collateralPercentage / 100)`,
 * derived from the post-evaluation fee. The reservation must therefore cover
 * the worst-case fee the balancer could price,
 * `ceil(maxFee * collateralPercentage / 100)`, because the fee is only
 * corrected downward from there.
 *
 * `maxFee = maxSizeFee + maxScriptFee + referenceScriptFee`:
 * - the size component is `minFeeConstant + minFeeCoefficient * maxTxSize`;
 * - the script component prices `seedExecutionUnits`, the total the
 *   redeemers of the transaction are seeded with, plus the final execution
 *   units of the redeemers of the sub transactions, as the ledger prices the
 *   batch together;
 * - the reference-script component prices the scripts the reference inputs
 *   and the inputs known before balancing carry, and those each sub
 *   transaction's spent and reference inputs carry.
 *
 * `minFee` also charges reference scripts carried by inputs coin selection
 * picks. The bound leaves those out, since balancing chooses them after
 * collateral is reserved; it holds while no selected input carries one.
 *
 * A blunt 5 ADA floor would over-reserve: on a wallet with few cover UTxOs
 * it forces a whole large UTxO to be locked as collateral, starving the
 * transaction of funding inputs. {@link COLLATERAL_COVERAGE_TARGET} is kept
 * only for a `collateralPercentage` of zero.
 *
 * @param params - The protocol parameters, the execution units the
 *   redeemers of the transaction are seeded with in total, the UTxOs the
 *   transaction spends before balancing, the ones it references, the ones
 *   its sub transactions spend and reference, and the sub transactions.
 * @returns The lovelace the reserved collateral must cover.
 */
export const collateralCoverageTarget = ({
  protocolParameters,
  seedExecutionUnits,
  spentUtxos,
  referenceUtxos,
  batchUtxos,
  subTransactions,
}: {
  protocolParameters: TransactionBuilderProtocolParameters;
  seedExecutionUnits: Cardano.ExUnits;
  spentUtxos: readonly Cardano.Utxo[];
  referenceUtxos: readonly Cardano.Utxo[];
  batchUtxos: readonly Cardano.Utxo[];
  subTransactions: readonly Serialization.SubTransaction[];
}): bigint => {
  const percentage = BigInt(protocolParameters.collateralPercentage);
  if (percentage === 0n) return COLLATERAL_COVERAGE_TARGET;
  const maxSizeFee =
    BigInt(protocolParameters.minFeeConstant) +
    BigInt(protocolParameters.minFeeCoefficient) *
      BigInt(protocolParameters.maxTxSize);
  const batch = batchScriptUsage(
    {
      inputs: spentUtxos.map(toTxIn),
      referenceInputs: referenceUtxos.map(toTxIn),
    },
    [...spentUtxos, ...referenceUtxos, ...batchUtxos],
    subTransactions,
  );
  const maxScriptFee = executionUnitsFee(
    {
      memory: seedExecutionUnits.memory + batch.executionUnits.memory,
      steps: seedExecutionUnits.steps + batch.executionUnits.steps,
    },
    protocolParameters.prices ?? { memory: 0, steps: 0 },
  );
  const referenceFee = referenceScriptFee(
    batch.referenceScriptSize,
    protocolParameters,
  );
  return ((maxSizeFee + maxScriptFee + referenceFee) * percentage + 99n) / 100n;
};
