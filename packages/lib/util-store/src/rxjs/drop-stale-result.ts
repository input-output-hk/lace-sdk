import { filter, map, startWith, withLatestFrom } from 'rxjs';

import type { Observable } from 'rxjs';

/**
 * State-machine side-effects deliver their results asynchronously, so a result can
 * arrive after the machine has already advanced past — or torn down from — the state
 * that owns it (a race, or an abrupt close-all teardown). Dispatching it then makes
 * {@link createStateMachine} log "handler not found for status X and event Y" and
 * no-op (return the state unchanged), so the result is lost rather than raised.
 *
 * This operator drops the side-effect's RESULT action (identified by its RTK matcher)
 * when the machine status at the moment the side-effect emits it is not one that
 * handles it, while passing every other emitted action through untouched (e.g. an
 * intermediate `txPhaseRequested`, or an activity upsert dispatched alongside the
 * result). It is scoped to a single result type, so a genuinely misrouted event from
 * another producer still surfaces — only this producer's own stale result is
 * suppressed.
 *
 * The check is not a guarantee at dispatch. The store dispatches side-effect actions a
 * timer tick after they are emitted, so the status can change between the check and the
 * dispatch. A passed result can then reach a machine that has left the handling status
 * (it logs and no-ops as above), or one that has left and re-entered it for a newer
 * request (it applies the old result to that request). When the machine can re-enter a
 * handling status while a result is in flight, also correlate the result with its
 * request and have the handler ignore a mismatch, as send-flow does with `txBuildId`.
 *
 * Keep `handledIn` in sync with the state machine's handlers for the result event.
 *
 * @param state$ - the live machine state stream (only `status` is read).
 * @param isResultAction - RTK matcher for the result action this side-effect emits.
 * @param handledIn - the statuses in which the machine handles that result.
 */
export const dropStaleResult =
  (
    state$: Observable<{ status: string }>,
    isResultAction: (action: { type: string }) => boolean,
    handledIn: ReadonlySet<string>,
  ) =>
  <A extends { type: string }>(source$: Observable<A>): Observable<A> => {
    // A synchronously-delivered result means no transition happened since the
    // side-effect fired, so the machine is still in a handling state. Seeding
    // `withLatestFrom` with a handled status keeps such a result from being dropped
    // before `state$` emits; any later state change overrides the seed.
    const [seedStatus = ''] = handledIn;
    return source$.pipe(
      withLatestFrom(state$.pipe(startWith({ status: seedStatus }))),
      filter(
        ([action, state]) =>
          !isResultAction(action) || handledIn.has(state.status),
      ),
      map(([action]) => action),
    );
  };
