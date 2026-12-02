import { Cardano } from '@lace-lib/cardano-core';
import { describe, expect, it } from 'vitest';

import {
  BodyLockedError,
  CannotBalanceError,
  EvaluationFailedError,
  InvalidSuppliedTransactionError,
  MissingCostModelError,
  UnresolvedInputError,
  UnsatisfiedGuardError,
} from '../src';

import type * as Crypto from '@lace-lib/cardano-crypto';

const credential: Cardano.Credential = {
  type: Cardano.CredentialType.ScriptHash,
  hash: 'ab'.repeat(28) as Crypto.Hash28ByteBase16,
};

/**
 * The errors of balancing a supplied transaction are told apart by their
 * `name` where the class itself is out of reach: code that receives them
 * across a package or bundle boundary, such as the dApp connector rules that
 * map each one to the error a dApp is answered with, matches these exact
 * strings. Renaming a class or its `name` breaks that mapping, so a change
 * here must be made there too.
 */
describe('names of the supplied transaction errors', () => {
  it.each<{ name: string; error: () => Error }>([
    { name: 'BodyLockedError', error: () => new BodyLockedError([]) },
    {
      name: 'CannotBalanceError',
      error: () => new CannotBalanceError('insufficientFunds', 'no funds'),
    },
    {
      name: 'EvaluationFailedError',
      error: () => new EvaluationFailedError('a script failed'),
    },
    {
      name: 'UnsatisfiedGuardError',
      error: () => new UnsatisfiedGuardError(credential, 'script'),
    },
    {
      name: 'InvalidSuppliedTransactionError',
      error: () => new InvalidSuppliedTransactionError('not a transaction'),
    },
    {
      name: 'UnresolvedInputError',
      error: () =>
        new UnresolvedInputError({
          txId: Cardano.TransactionId('ab'.repeat(32)),
          index: 0,
        }),
    },
    {
      name: 'MissingCostModelError',
      error: () => new MissingCostModelError(Cardano.PlutusLanguageVersion.V3),
    },
  ])('$name is named as other code matches it', ({ name, error }) => {
    expect(error().name).toBe(name);
  });
});
