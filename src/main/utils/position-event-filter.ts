import type { PositionEvent } from './position-diff';

export interface PositionEventFilter {
  exchange?: PositionEvent['exchange'];
  symbol?: PositionEvent['symbol'];
  kind?: PositionEvent['kind'];
}

export function filterPositionEvents(
  events: PositionEvent[],
  { exchange, symbol, kind }: PositionEventFilter = {},
): PositionEvent[] {
  if (exchange === undefined && symbol === undefined && kind === undefined) return events;

  return events.filter(event =>
    (exchange === undefined || event.exchange === exchange) &&
    (symbol === undefined || event.symbol === symbol) &&
    (kind === undefined || event.kind === kind),
  );
}
