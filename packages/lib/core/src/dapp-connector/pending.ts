/** Callers resolve network, ownership, settlement, and expiry before projecting effects. */
export type PendingAdjustment<T> = {
  txId: string;
  spent: readonly string[];
  outputs: readonly T[];
  /** False retains guards without synthesizing outputs after settlement or unknown submission. */
  offerOutputs: boolean;
  /** Unknown submissions may also forbid outputs already present in a provider snapshot. */
  withheldOutputs?: readonly T[];
};

/** Spend evidence wins over every producer, independent of acceptance order. Fresh outputs win deduplication. */
export const adjustPendingUtxos = <T>(
  fresh: T[],
  effects: readonly PendingAdjustment<T>[],
  keyOf: (output: T) => string,
): T[] => {
  if (effects.length === 0) return fresh;
  const spent = new Set(effects.flatMap(effect => effect.spent));
  const withheld = new Set(
    effects.flatMap(effect => (effect.withheldOutputs ?? []).map(keyOf)),
  );
  const available = new Map(
    fresh
      .filter(
        output => !spent.has(keyOf(output)) && !withheld.has(keyOf(output)),
      )
      .map(output => [keyOf(output), output]),
  );
  for (const effect of [...effects].sort((a, b) =>
    a.txId.localeCompare(b.txId),
  )) {
    if (!effect.offerOutputs) continue;
    for (const output of effect.outputs) {
      const key = keyOf(output);
      if (!spent.has(key) && !withheld.has(key) && !available.has(key))
        available.set(key, output);
    }
  }
  return [...available.values()];
};
