/**
 * How much one CIP-209 request may carry. The limits are part of the rules:
 * every connector refuses the same request, and a connector that checks a
 * request before it stores anything checks it against these.
 */

/**
 * The most hex characters one CIP-209 signing request may carry: the CBOR of
 * a `balanceAndSignTx` call, or the entries of a `signSubTxs` call added up.
 * It is four times what the largest transaction the ledger accepts takes, so
 * any single transaction fits. A `signSubTxs` list fits while its entries
 * add up to no more than that: more than four transactions of the largest
 * size do not. It bounds what one request can make the wallet hold and
 * decode.
 */
export const MAX_CIP209_REQUEST_HEX_LENGTH = 131_072;

/**
 * The most entries one `signSubTxs` request may carry. One approval covers
 * the whole list, so the limit bounds what the user is asked to review at
 * once.
 */
export const MAX_SIGN_SUB_TXS_ENTRIES = 16;
