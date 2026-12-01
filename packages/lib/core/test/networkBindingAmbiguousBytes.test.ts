// Bytes that state a cbor integer key twice have TWO readings, while a
// signature commits to the bytes. The SDK's decoder refuses them, as the
// ledger does, so the rule refuses them as undecodable rather than judging
// whichever reading a lenient decoder would have picked. Where the decoder
// skips the repeat unread, under a body key it does not know, the rule's own
// check still refuses it.
//
// CBOR rather than synthetic bodies, unlike networkBindingCauseLabel.test.ts:
// a decoded body cannot express the condition at all, since the decoder
// refuses such bytes, so only the wire-format entry point can be asked.
import { Cardano, Serialization } from '@lace-lib/vendor';
import { describe, expect, it, vi } from 'vitest';

import {
  cborNetworkBindingRefusal,
  cborStatedNetworkLabel,
} from '../src/dapp-connector/network-binding';

/** A wallet's own testnet base address, and a payee re-tagged for mainnet. */
const OWN_TESTNET =
  '0000b7847c89d5721592fc0cc8932f50a8f8258b39b93861140a1b99fbc2f45a16a6685616e566c00fc081fe59f8bd7ab679ee15e9ce203446';
const PAYEE_MAINNET =
  '013e3056ea3325e354b0b8f54e18704593b08354ff4ff0b3669bf4808ffa5b6b0a222fc8c024de6331d3d02f86f9c7cc57bea0cc62956e1f93';

const INPUT_TX_ID = '11'.repeat(32);
const INPUTS = `81825820${INPUT_TX_ID}00`;
const FEE = '1a00030d40';
const COIN = '1a00958a20';

const output = (addressHex: string) => `a2005839${addressHex}01${COIN}`;
/** [body, witnessSet, isValid, auxiliaryData] */
const tx = (bodyHex: string) => `84${bodyHex}a0f5f6`;

const CANONICAL = `a300${INPUTS}0181${output(OWN_TESTNET)}02${FEE}`;

/** Unknown body key 99 holding `{0: 1, 0: 2}`, which the decoder skips unread. */
const UNKNOWN_KEY_WITH_DUPLICATE = '1863a200010002';
/** Unknown body key 99 holding `{0: 1, 1: 2}`, the same entry without the repeat. */
const UNKNOWN_KEY_WITHOUT_DUPLICATE = '1863a200010102';

const refusalOf = (bodyHex: string, ownUtxoReferences?: ReadonlySet<string>) =>
  cborNetworkBindingRefusal(
    tx(bodyHex),
    Cardano.NetworkId.Testnet,
    ownUtxoReferences,
  );

describe('bytes with two readings are refused, at any depth', () => {
  it('accepts the same body written once — the baseline the refusals are measured against', () => {
    expect(refusalOf(CANONICAL)).toBeNull();
  });

  it('refuses a duplicated key in the body map', () => {
    expect(refusalOf(`a500${INPUTS}018002${FEE}0f010f00`)).toBe('undecodable');
  });

  it('refuses a duplicated key INSIDE an output map, which the body map alone never sees', () => {
    // The shape that matters most: a last-wins decoder keeps the LAST address,
    // so its model shows one own output while the bytes name a mainnet payee.
    expect(
      refusalOf(
        `a300${INPUTS}0181a3005839${PAYEE_MAINNET}01${COIN}005839${OWN_TESTNET}02${FEE}`,
      ),
    ).toBe('undecodable');
  });

  it.each([
    ['a plain array', '1781'],
    ['a tag-258 set, as Conway writes one', '17d9010281'],
  ])(
    'refuses a duplicated key inside a SUB transaction body held in %s',
    (_form, subTransactionsHeader) => {
      expect(
        refusalOf(
          `a400${INPUTS}0181${output(OWN_TESTNET)}02${FEE}` +
            `${subTransactionsHeader}83a300${INPUTS}00${INPUTS}0181${output(
              OWN_TESTNET,
            )}a0f6`,
        ),
      ).toBe('undecodable');
    },
  );

  it('refuses a repeat written non-canonically, which comparing key BYTES would miss', () => {
    expect(refusalOf(`a4${'1800'}${INPUTS}00${INPUTS}018002${FEE}`)).toBe(
      'undecodable',
    );
  });

  it('does NOT refuse a repeated NON-integer key, which states one value twice', () => {
    // A `mint` map stating one policy id twice is a shape CSL emits through
    // its own `Mint.insert`, and the SDK keeps both entries, so there is no
    // second reading to refuse. A repeated key of that kind is the same value
    // written again — it cannot name two networks the way a field number can.
    const policy = '01'.repeat(28);
    const mint = `09a2581c${policy}a1444e46543101581c${policy}a1444e46543201`;

    expect(
      refusalOf(`a400${INPUTS}0181${output(OWN_TESTNET)}02${FEE}${mint}`),
    ).toBeNull();
  });

  it('answers at a STATED depth rather than at whichever depth the engine runs out of stack', () => {
    // The decoder skips a body key it does not know, so nesting under one is
    // attacker-controlled and unbounded.
    const nestedUnderUnknownKey = (levels: number) =>
      `a400${INPUTS}0181${output(OWN_TESTNET)}02${FEE}18fa${'81'.repeat(
        levels,
      )}f6`;

    expect(refusalOf(nestedUnderUnknownKey(8))).toBeNull();
    expect(refusalOf(nestedUnderUnknownKey(80))).toBe(
      'states-unreadable-element',
    );
    // The depth guard must run before the SDK traverses the entire body.
    const decode = vi.spyOn(Serialization.Transaction, 'fromCbor');
    try {
      expect(refusalOf(nestedUnderUnknownKey(40_000))).toBe(
        'states-unreadable-element',
      );
      expect(
        cborStatedNetworkLabel(
          tx(nestedUnderUnknownKey(40_000)),
          Cardano.NetworkId.Testnet,
        ),
      ).toBeNull();
      expect(decode).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
    }
  });

  it('does NOT read into an inline datum, where a repeated key is legal', () => {
    // Plutus data is an association list: `{0: h'ff', 0: h'ee'}` is a valid
    // datum a dApp may author, and refusing it would cost honest transactions.
    // The walk cannot reach it because an output's datum is tag-24-wrapped
    // BYTES.
    const datumWithRepeatedKey = 'd81847a20041ff0041ee';
    const bodyHex = `a300${INPUTS}0181a3005839${OWN_TESTNET}01${COIN}028201${datumWithRepeatedKey}02${FEE}`;

    // Non-vacuous: the datum has to survive the decode, or this passes for
    // the wrong reason — a body carrying no datum at all also answers null.
    expect(
      Serialization.Transaction.fromCbor(
        Serialization.TxCBOR(tx(bodyHex)),
      ).toCore().body.outputs[0]?.datum,
    ).toBeDefined();

    expect(refusalOf(bodyHex)).toBeNull();
  });

  it('withholds the ownership half too, so a body naming no network cannot buy its way past', () => {
    const ownReferences = new Set([`${INPUT_TX_ID}#0`]);
    const zeroOutput = `a300${INPUTS}018002${FEE}`;

    expect(refusalOf(zeroOutput, ownReferences)).toBeNull();
    expect(
      refusalOf(`a400${INPUTS}00${INPUTS}018002${FEE}`, ownReferences),
    ).toBe('undecodable');
  });

  it('refuses a duplicated key the decoder skips, inside a body key it does not know', () => {
    const body = `a400${INPUTS}0181${output(OWN_TESTNET)}02${FEE}`;

    expect(refusalOf(`${body}${UNKNOWN_KEY_WITHOUT_DUPLICATE}`)).toBeNull();
    expect(refusalOf(`${body}${UNKNOWN_KEY_WITH_DUPLICATE}`)).toBe(
      'states-unreadable-element',
    );
  });

  it('withholds the ownership half when the decoder skips the duplicated key', () => {
    const ownReferences = new Set([`${INPUT_TX_ID}#0`]);
    const zeroOutput = `a400${INPUTS}018002${FEE}`;

    expect(
      refusalOf(`${zeroOutput}${UNKNOWN_KEY_WITHOUT_DUPLICATE}`, ownReferences),
    ).toBeNull();
    expect(
      refusalOf(`${zeroOutput}${UNKNOWN_KEY_WITH_DUPLICATE}`, ownReferences),
    ).toBe('states-unreadable-element');
  });
});

/** A Plutus data map stating key 1 twice, `{1: 2, 1: 3}`: legal Plutus data. */
const PLUTUS_MAP_WITH_REPEATED_KEY = 'a201020103';
const SUB_TRANSACTION_INPUTS = `81825820${'22'.repeat(32)}00`;
const SUB_TRANSACTION_BODY = `a200${SUB_TRANSACTION_INPUTS}0181${output(
  OWN_TESTNET,
)}`;
const SCRIPT_GUARD = `8201581c${'33'.repeat(28)}`;

/** A body paying the wallet, carrying one sub transaction `[body, witness set, auxiliary data]`. */
const withSubTransaction = (
  subBody: string,
  witnessSet: string,
  auxiliaryData = 'f6',
) =>
  `a400${INPUTS}0181${output(OWN_TESTNET)}02${FEE}` +
  `1781` +
  `83${subBody}${witnessSet}${auxiliaryData}`;

describe('Plutus data inside a body is not read for repeated keys', () => {
  it('accepts a repeated key in a sub transaction redeemer', () => {
    const bodyHex = withSubTransaction(
      SUB_TRANSACTION_BODY,
      `a10581840000${PLUTUS_MAP_WITH_REPEATED_KEY}820000`,
    );

    expect(refusalOf(bodyHex)).toBeNull();
  });

  it('accepts a repeated key in a sub transaction witness-set datum', () => {
    const bodyHex = withSubTransaction(
      SUB_TRANSACTION_BODY,
      `a104d9010281${PLUTUS_MAP_WITH_REPEATED_KEY}`,
    );

    expect(refusalOf(bodyHex)).toBeNull();
  });

  it('accepts a repeated key in a required top-level guard datum', () => {
    const bodyHex =
      `a400${INPUTS}0181${output(OWN_TESTNET)}02${FEE}` +
      `1818a1${SCRIPT_GUARD}${PLUTUS_MAP_WITH_REPEATED_KEY}`;

    expect(
      Serialization.Transaction.fromCbor(
        Serialization.TxCBOR(tx(bodyHex)),
      ).toCore().body.requiredTopLevelGuards,
    ).toHaveLength(1);
    expect(refusalOf(bodyHex)).toBeNull();
  });

  it('still refuses a repeated key in an output of a sub transaction body', () => {
    const subBody =
      `a200${SUB_TRANSACTION_INPUTS}0181` +
      `a3005839${PAYEE_MAINNET}01${COIN}005839${OWN_TESTNET}`;

    expect(refusalOf(withSubTransaction(subBody, 'a0'))).toBe('undecodable');
  });

  it('still refuses a sub transaction witness set stating one of its own fields twice', () => {
    expect(
      refusalOf(withSubTransaction(SUB_TRANSACTION_BODY, 'a204800480')),
    ).not.toBeNull();
  });
});
