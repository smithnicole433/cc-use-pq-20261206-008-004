import { ensure, found, id } from '../contract.js';

export function terminalProfile(store, name) {
  const row = found(store.one(`SELECT t.*, p.disabled_at FROM terminals t
    JOIN principals p ON p.name = t.name WHERE t.name = ?`, id(name, 'terminal')),
  'TERMINAL_UNKNOWN');
  return {
    name: row.name,
    venue: row.venue,
    keyId: row.signer,
    formats: JSON.parse(row.formats),
    capacity: row.capacity,
    enrolledAt: row.enrolled_at,
    suspendedAt: row.disabled_at
  };
}

export function checkCompatibility(terminal, items) {
  const unsupported = items.filter(item => !terminal.formats.includes(item.format));
  ensure(unsupported.length === 0, 409, 'TERMINAL_FORMAT_UNSUPPORTED',
    { slots: unsupported.map(item => item.slot) });
  const uniqueSizes = new Map(items.map(item => [item.digest, item.size]));
  const total = [...uniqueSizes.values()].reduce((sum, size) => sum + size, 0);
  ensure(total <= terminal.capacity, 409, 'TERMINAL_CAPACITY_EXCEEDED',
    { required: total, available: terminal.capacity });
  return total;
}

export function boothProfile(store, venue, exhibit) {
  return store.one('SELECT * FROM booths WHERE venue = ? AND exhibit = ?',
    id(venue, 'venue'), id(exhibit, 'exhibit'));
}

export function getBooth(store, name) {
  return found(store.one('SELECT * FROM booths WHERE name = ?', id(name, 'booth')), 'BOOTH_UNKNOWN');
}

export function activeSwap(store, booth) {
  return store.one("SELECT * FROM swaps WHERE booth = ? AND status = 'arranged'", booth);
}

// Lazily expire an arranged swap whose bounded on-site confirmation window has
// closed. Expired arrangements release the unique active-swap slot so staff can
// arrange a fresh handover.
export function expiryCheck(store, swap, at) {
  if (swap && swap.status === 'arranged' && swap.confirm_by <= at) {
    store.run("UPDATE swaps SET status = 'expired' WHERE swap = ?", swap.swap);
    return { ...swap, status: 'expired' };
  }
  return swap;
}

export function validSwapId(value) {
  ensure(typeof value === 'string' && /^[0-9a-f]{32}$/.test(value), 422, 'INVALID_SWAP_ID');
  return value;
}

export function getSwap(store, swapId) {
  return found(store.one('SELECT * FROM swaps WHERE swap = ?', validSwapId(swapId)), 'SWAP_UNKNOWN');
}

export function swapReadiness(store, swapId, terminal) {
  return store.one('SELECT * FROM swap_readiness WHERE swap = ? AND terminal = ?', swapId, terminal);
}

export function allReadiness(store, swapId) {
  return store.all('SELECT * FROM swap_readiness WHERE swap = ?', swapId);
}
