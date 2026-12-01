// The coupling the refusal screen's defensive arm rests on.
//
// `DappRefusal`'s `states-other-network` branch splits on `statedNetwork`, and
// its `case null` exists only because TypeScript cannot see that the case is
// impossible. If the coupling ever breaks, that arm renders "this transaction
// doesn't say which network it's for" about a transaction that plainly names
// one — a refusal for the wrong stated reason, which the trusted-surface
// recipe calls out as its own failure direction.
//
// Body-level rather than CBOR: both functions read the same `networkEvidence`
// walk, so synthetic bodies exercise the predicate directly and a fixture
// cannot quietly stop reaching it. It lives here rather than beside the
// screen because the coupling is this module's property.
import { Cardano } from '@lace-lib/vendor';
import { describe, expect, it } from 'vitest';

import {
  networkBindingRefusal,
  statedNetworkLabel,
} from '../src/dapp-connector/network-binding';

const MAINNET_ADDRESS =
  'addr1q8efgfeppsxhsn9z5dctap25pkktnt9d4qcdpus2cd6hfsascx48pncjuk8chmlhzta9qn73z528mn2jmulljt94u6aqynvst6';
const TESTNET_ADDRESS =
  'addr_test1qp6l79jg5ahsrkfyrprs9eaaek0g0tfg3m4tln0vkmq29m8gnpz7wtsycpytk4tn3fe85fqhw7enll66ud9ex6yeu4wqtc5sdg';
/** Classifies as `'unreadable'`: `Cardano.Address.fromString` returns nothing. */
const UNREADABLE_ADDRESS = 'not-an-address';

const ADDRESSES = {
  mainnet: MAINNET_ADDRESS,
  testnet: TESTNET_ADDRESS,
  unreadable: UNREADABLE_ADDRESS,
} as const;

const STATED_NETWORK_IDS = {
  absent: undefined,
  mainnet: Cardano.NetworkId.Mainnet,
  testnet: Cardano.NetworkId.Testnet,
} as const;

const body = (
  networkId: Cardano.NetworkId | undefined,
  outputs: (keyof typeof ADDRESSES)[],
): Cardano.TxBody =>
  ({
    fee: 0n,
    inputs: [],
    networkId,
    outputs: outputs.map(kind => ({
      address: ADDRESSES[kind] as Cardano.PaymentAddress,
      value: { coins: 0n },
    })),
  } as unknown as Cardano.TxBody);

/** Every body shape the evidence walk can see, from its two readable sources. */
const CASES = Object.entries(STATED_NETWORK_IDS).flatMap(([stated, id]) =>
  (
    [
      [],
      ['mainnet'],
      ['testnet'],
      ['unreadable'],
      ['mainnet', 'testnet'],
      ['mainnet', 'unreadable'],
      ['testnet', 'unreadable'],
      ['mainnet', 'testnet', 'unreadable'],
    ] as (keyof typeof ADDRESSES)[][]
  ).map(outputs => ({
    body: body(id, outputs),
    name: `networkId=${stated} outputs=[${outputs.join(',')}]`,
  })),
);

describe('a cross-network cause always carries the network it named', () => {
  // Anti-tautology: a body set that never reaches the cause would make every
  // implication below vacuously true.
  it('the body set actually produces the cause under both wallet networks', () => {
    const reached = [
      Cardano.NetworkId.Mainnet,
      Cardano.NetworkId.Testnet,
    ].flatMap(walletNetwork =>
      CASES.filter(
        ({ body: txBody }) =>
          networkBindingRefusal(txBody, walletNetwork) ===
          'states-other-network',
      ),
    );

    expect(reached.length).toBeGreaterThan(4);
  });

  it.each([Cardano.NetworkId.Mainnet, Cardano.NetworkId.Testnet])(
    'wallet on network %i: the cause holds on exactly the bodies that name a network',
    walletNetwork => {
      for (const { body: txBody, name } of CASES) {
        const isCrossNetwork =
          networkBindingRefusal(txBody, walletNetwork) ===
          'states-other-network';
        const label = statedNetworkLabel(txBody, walletNetwork);

        // Both directions: the cause never lacks a label (the screen's `case
        // null` stays unreachable), and a label never appears without it (no
        // other cause may claim a network the body did not name).
        expect(isCrossNetwork, name).toBe(label !== null);
      }
    },
  );

  it('the label never names the wallet’s own network', () => {
    for (const walletNetwork of [
      Cardano.NetworkId.Mainnet,
      Cardano.NetworkId.Testnet,
    ])
      for (const { body: txBody, name } of CASES) {
        const label = statedNetworkLabel(txBody, walletNetwork);
        if (label === null) continue;
        const own =
          walletNetwork === Cardano.NetworkId.Mainnet ? 'mainnet' : 'testnet';
        expect(label, name).not.toBe(own);
      }
  });
});
