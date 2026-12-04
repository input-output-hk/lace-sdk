import { DIJKSTRA_PROTOCOL_VERSION } from './reference-scripts';

import type { Cardano, Serialization } from '@lace-lib/cardano-core';

/**
 * Whether the ledger lets a batch use the reference scripts of the outputs
 * it creates: from Dijkstra on. Before it, and when the protocol parameters
 * give no version, a script is read only from a witness set or from an
 * output the batch spends or references.
 *
 * @param protocolParameters - The protocol parameters the batch is built with.
 * @returns Whether the created outputs provide their scripts.
 */
export const readsCreatedOutputScripts = ({
  protocolVersion,
}: Partial<Pick<Cardano.ProtocolParameters, 'protocolVersion'>>): boolean =>
  (protocolVersion?.major ?? 0) >= DIJKSTRA_PROTOCOL_VERSION;

/**
 * The outputs a level of a batch creates: its outputs and, for a top level
 * body, its collateral return, whose script the ledger reads whether or not
 * the output ends up created.
 *
 * @param body - The transaction or sub transaction body, which may be
 *   partial.
 * @returns The outputs, the collateral return last.
 */
export const createdOutputs = (body: {
  outputs?: readonly Cardano.TxOut[];
  collateralReturn?: Cardano.TxOut;
}): Cardano.TxOut[] => [
  ...(body.outputs ?? []),
  ...(body.collateralReturn ? [body.collateralReturn] : []),
];

/**
 * The outputs the sub transactions of a batch create, in their order.
 *
 * @param subTransactions - The sub transactions, as encoded.
 * @returns The outputs.
 */
export const subTransactionOutputs = (
  subTransactions: readonly Serialization.SubTransaction[],
): Cardano.TxOut[] =>
  subTransactions.flatMap(
    subTransaction => subTransaction.body().toCore().outputs,
  );

/**
 * The reference scripts `outputs` carry, native and Plutus. From Dijkstra a
 * script on an output any level of a batch creates is available to every
 * level of it, as one on an output the batch spends or references is.
 *
 * @param outputs - The outputs.
 * @returns The scripts, in the order of the outputs.
 */
export const outputScripts = (
  outputs: readonly Cardano.TxOut[],
): Cardano.Script[] =>
  outputs.flatMap(({ scriptReference }) =>
    scriptReference ? [scriptReference] : [],
  );
