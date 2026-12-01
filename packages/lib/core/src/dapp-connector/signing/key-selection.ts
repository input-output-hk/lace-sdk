import { util } from '@lace-lib/vendor';

import type { Cardano, Crypto, GroupedAddress } from '@lace-lib/vendor';

type AccountKeyDerivationPath = ReturnType<
  typeof util.ownSignatureKeyPaths
>[number];
type TxInKeyPathMap = Awaited<ReturnType<typeof util.createTxInKeyPathMap>>;
type SpentOutputAddressMap = Awaited<
  ReturnType<typeof util.createSpentOutputAddresses>
>;

type WitnessPathInputs = {
  txBody: Cardano.TxBody;
  knownAddresses: readonly GroupedAddress[];
  txInKeyPathMap: TxInKeyPathMap;
  dRepKeyHash?: Crypto.Ed25519KeyHashHex;
  scripts: readonly Cardano.Script[] | undefined;
  spentOutputAddresses?: SpentOutputAddressMap;
};

/** Candidate own keys, including every native-script branch, not obligations. */
export const bodyAndScriptWitnessPaths = (
  inputs: WitnessPathInputs,
): AccountKeyDerivationPath[] =>
  util.ownSignatureKeyPaths(
    inputs.txBody,
    [...inputs.knownAddresses],
    inputs.txInKeyPathMap,
    inputs.dRepKeyHash,
    inputs.scripts ? [...inputs.scripts] : undefined,
    inputs.spentOutputAddresses,
  );

const pathKey = ({ role, index }: AccountKeyDerivationPath) =>
  `${role}.${index}`;

/** Keys required only by scripts. DRep is omitted from both passes to keep
 * the shell's device refusal separate from mobile's capability assessment. */
export const getScriptOnlyKeyPaths = ({
  txBody,
  knownAddresses,
  txInKeyPathMap,
  scripts,
  spentOutputAddresses,
}: {
  txBody: Cardano.TxBody;
  knownAddresses: GroupedAddress[];
  txInKeyPathMap: TxInKeyPathMap;
  scripts: Cardano.Script[] | undefined;
  spentOutputAddresses?: SpentOutputAddressMap;
}): AccountKeyDerivationPath[] => {
  const pathsWithScripts = util.ownSignatureKeyPaths(
    txBody,
    knownAddresses,
    txInKeyPathMap,
    undefined,
    scripts,
    spentOutputAddresses,
  );
  const pathsWithoutScripts = new Set(
    util
      .ownSignatureKeyPaths(txBody, knownAddresses, txInKeyPathMap)
      .map(pathKey),
  );
  return pathsWithScripts.filter(
    path => !pathsWithoutScripts.has(pathKey(path)),
  );
};
