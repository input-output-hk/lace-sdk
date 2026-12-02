/**
 * The CIP-30 extension descriptor of CIP-209. A wallet lists it in
 * `supportedExtensions`, and a dApp passes it to `enable` to get the `cip209`
 * namespace and the amended `signTx`.
 */
export const CIP209_EXTENSION = { cip: 209 } as const;
