import { randomBytes } from 'node:crypto';
import { ensure, fields, found, hex, id, list, number, text, unique } from '../contract.js';
import { eligibleManifest, manifestView } from '../exhibits/catalog.js';
import { channelState } from '../exhibits/channels.js';
import { append } from '../trust/ledger.js';
import { canonical, getSigningKey, sha256, verifyDocument } from '../trust/signatures.js';
import { getLease } from './leases.js';
import {
  activeSwap, allReadiness, boothProfile, checkCompatibility, expiryCheck, getBooth, getSwap,
  swapReadiness, terminalProfile, validSwapId
} from './profiles.js';

export const minHandoverWindow = 60_000;
export const maxHandoverWindow = 24 * 60 * 60 * 1000;

export function handoverWindow(value) {
  return number(value, 'handoverMilliseconds', minHandoverWindow, maxHandoverWindow);
}

function readinessView(row) {
  if (!row) return null;
  return {
    swap: row.swap,
    terminal: row.terminal,
    lease: row.lease,
    manifest: row.manifest,
    epoch: row.epoch,
    digest: row.digest,
    receivedAt: row.received_at
  };
}

export function swapView(store, swap, at) {
  const current = expiryCheck(store, swap, at);
  const booth = getBooth(store, current.booth);
  const rows = new Map(allReadiness(store, current.swap).map(row => [row.terminal, row]));
  const readiness = [current.outgoing_terminal, current.incoming_terminal].map(
    terminal => readinessView(rows.get(terminal))
  );
  const ready = readiness[1];
  const manifest = manifestView(store, current.manifest);
  const untrusted = manifest.withdrawal !== null || manifest.keyDisabledAt !== null;
  const channel = channelState(store, current.venue, current.exhibit);
  const superseded = channel.manifest !== current.manifest;
  let canConfirm = current.status === 'arranged';
  let blockReason = null;
  if (current.status !== 'arranged') {
    blockReason = 'swap_' + current.status;
  } else if (current.confirm_by <= at) {
    canConfirm = false;
    blockReason = 'handover_window_closed';
  } else if (untrusted) {
    canConfirm = false;
    blockReason = manifest.withdrawal !== null ? 'manifest_withdrawn' : 'exhibit_key_distrusted';
  } else if (superseded) {
    canConfirm = false;
    blockReason = 'swap_manifest_superseded';
  } else if (!ready) {
    canConfirm = false;
    blockReason = 'incoming_not_ready';
  }
  return {
    swap: current.swap,
    booth: current.booth,
    venue: current.venue,
    exhibit: current.exhibit,
    outgoing: current.outgoing_terminal,
    incoming: current.incoming_terminal,
    manifest: current.manifest,
    epoch: current.epoch,
    status: current.status,
    confirmBy: current.confirm_by,
    arrangedAt: current.arranged_at,
    confirmedAt: current.confirmed_at,
    cancelledAt: current.cancelled_at,
    readiness,
    canConfirm,
    blockReason,
    // Until confirmation the old device keeps the booth grant. Its deadline is
    // the end of the bounded on-site window; after confirmation the grant moves.
    authorizedTerminal: booth.authorized_terminal,
    outgoingPlayableUntil:
      current.status === 'arranged' ? current.confirm_by : booth.playable_until,
    channelManifest: channel.manifest,
    channelEpoch: channel.epoch
  };
}

export function boothState(store, name, at) {
  const booth = getBooth(store, name);
  const arranged = expiryCheck(store, activeSwap(store, booth.name), at);
  return {
    booth: booth.name,
    venue: booth.venue,
    exhibit: booth.exhibit,
    authorizedTerminal: booth.authorized_terminal,
    playableUntil: booth.playable_until,
    activeSwap: arranged && arranged.status === 'arranged' ? arranged.swap : null
  };
}

export function listBooths(store, venue) {
  const rows = venue
    ? store.all('SELECT * FROM booths WHERE venue = ? ORDER BY name', id(venue, 'venue'))
    : store.all('SELECT * FROM booths ORDER BY name');
  return rows.map(row => ({
    booth: row.name,
    venue: row.venue,
    exhibit: row.exhibit,
    authorizedTerminal: row.authorized_terminal,
    playableUntil: row.playable_until
  }));
}

export function registerBooth(store, actor, input, at) {
  fields(input, ['booth', 'venue', 'exhibit', 'terminal']);
  const booth = id(input.booth, 'booth');
  const venue = id(input.venue, 'venue');
  const exhibit = id(input.exhibit, 'exhibit');
  found(store.one('SELECT 1 FROM channels WHERE venue = ? AND exhibit = ?', venue, exhibit),
    'CHANNEL_UNKNOWN');
  const terminal = terminalProfile(store, id(input.terminal, 'terminal'));
  ensure(terminal.venue === venue, 409, 'TERMINAL_VENUE_MISMATCH');
  ensure(!store.one('SELECT 1 FROM booths WHERE name = ?', booth), 409, 'BOOTH_EXISTS');
  ensure(!boothProfile(store, venue, exhibit), 409, 'BOOTH_FOR_SCREEN_EXISTS');
  store.run(`INSERT INTO booths (name, venue, exhibit, authorized_terminal, playable_until, registered_at)
    VALUES (?, ?, ?, ?, NULL, ?)`, booth, venue, exhibit, terminal.name, at);
  append(store, at, 'booth.registered', actor.name, booth, {
    venue, exhibit, terminal: terminal.name
  });
  return boothState(store, booth, at);
}

export function arrangeSwap(store, actor, input, at, windowDefault) {
  fields(input, ['booth', 'incoming', 'manifest'], ['confirmBy']);
  const booth = getBooth(store, input.booth);
  const arranged = expiryCheck(store, activeSwap(store, booth.name), at);
  ensure(!arranged, 409, 'SWAP_ALREADY_ARRANGED', { swap: arranged?.swap });
  const incoming = terminalProfile(store, id(input.incoming, 'incoming'));
  ensure(incoming.venue === booth.venue, 409, 'TERMINAL_VENUE_MISMATCH');
  ensure(incoming.name !== booth.authorized_terminal, 409, 'SWAP_SAME_TERMINAL');
  const manifest = hex(input.manifest, 'manifest');
  const view = eligibleManifest(store, manifest);
  ensure(view.body.exhibit === booth.exhibit, 409, 'WRONG_EXHIBIT');
  const channel = channelState(store, booth.venue, booth.exhibit);
  ensure(channel.manifest === manifest, 409, 'SWAP_MANIFEST_NOT_OFFERED',
    { epoch: channel.epoch, manifest: channel.manifest });
  checkCompatibility(incoming, view.body.items);
  const confirmBy = input.confirmBy === undefined
    ? at + handoverWindow(windowDefault)
    : number(input.confirmBy, 'confirmBy', at + minHandoverWindow, at + maxHandoverWindow);
  const swap = randomBytes(16).toString('hex');
  store.run(`INSERT INTO swaps (swap, booth, venue, exhibit, outgoing_terminal, incoming_terminal,
      manifest, epoch, confirm_by, status, arranged_by, arranged_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'arranged', ?, ?)`,
  swap, booth.name, booth.venue, booth.exhibit, booth.authorized_terminal, incoming.name,
  manifest, channel.epoch, confirmBy, actor.name, at);
  // The old device keeps playing, but only until the bounded on-site window ends.
  store.run('UPDATE booths SET playable_until = ? WHERE name = ?', confirmBy, booth.name);
  append(store, at, 'swap.arranged', actor.name, swap, {
    booth: booth.name, outgoing: booth.authorized_terminal, incoming: incoming.name,
    manifest, epoch: channel.epoch, confirmBy
  });
  return swapView(store, getSwap(store, swap), at);
}

export function confirmSwap(store, actor, swapId, at) {
  const swap = getSwap(store, validSwapId(swapId));
  ensure(swap.status === 'arranged', 409, 'SWAP_NOT_ARRANGED', { status: swap.status });
  ensure(at < swap.confirm_by, 409, 'HANDOVER_WINDOW_CLOSED', { confirmBy: swap.confirm_by });
  // Trust and channel validity are reported before readiness so staff always
  // learn whether switching is possible, even if preparation never finished.
  eligibleManifest(store, swap.manifest);
  const channel = channelState(store, swap.venue, swap.exhibit);
  ensure(channel.manifest === swap.manifest && channel.epoch === swap.epoch,
    409, 'SWAP_MANIFEST_SUPERSEDED', { epoch: channel.epoch, manifest: channel.manifest });
  const ready = swapReadiness(store, swap.swap, swap.incoming_terminal);
  ensure(ready !== undefined, 409, 'INCOMING_NOT_READY', { swap: swap.swap });
  const booth = getBooth(store, swap.booth);
  ensure(booth.authorized_terminal === swap.outgoing_terminal, 409, 'BOOTH_AUTHORITY_CHANGED');
  store.run("UPDATE swaps SET status = 'confirmed', confirmed_by = ?, confirmed_at = ? WHERE swap = ?",
    actor.name, at, swap.swap);
  store.run('UPDATE booths SET authorized_terminal = ?, playable_until = NULL WHERE name = ?',
    swap.incoming_terminal, swap.booth);
  // Fence every open offer the old device still holds for this screen: an old
  // lease or prior playback result can never reclaim the booth afterwards.
  const cancelled = store.run(`UPDATE leases SET disposition = 'cancelled', reason = 'handover_confirmed'
    WHERE terminal = ? AND exhibit = ? AND disposition = 'open'`,
  swap.outgoing_terminal, swap.exhibit).changes;
  append(store, at, 'swap.confirmed', actor.name, swap.swap, {
    booth: swap.booth, outgoing: swap.outgoing_terminal, incoming: swap.incoming_terminal,
    manifest: swap.manifest, epoch: swap.epoch, cancelled
  });
  return swapView(store, getSwap(store, swap.swap), at);
}

export function cancelSwap(store, actor, swapId, input, at) {
  fields(input, ['reason']);
  const reason = text(input.reason, 'reason');
  const swap = getSwap(store, validSwapId(swapId));
  ensure(swap.status === 'arranged', 409, 'SWAP_NOT_ARRANGED', { status: swap.status });
  ensure(at < swap.confirm_by, 409, 'HANDOVER_WINDOW_CLOSED', { confirmBy: swap.confirm_by });
  store.run(`UPDATE swaps SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?,
    cancel_reason = ? WHERE swap = ?`, actor.name, at, reason, swap.swap);
  // Cancelling restores the old device's unbounded grant; the spare keeps no
  // booth authority and its preparation can no longer be reported against this swap.
  store.run('UPDATE booths SET playable_until = NULL WHERE name = ?', swap.booth);
  append(store, at, 'swap.cancelled', actor.name, swap.swap, {
    booth: swap.booth, incoming: swap.incoming_terminal, reason
  });
  return swapView(store, getSwap(store, swap.swap), at);
}

function readyBody(body) {
  fields(body, ['schema', 'swap', 'terminal', 'keyId', 'lease', 'manifest', 'epoch', 'items']);
  number(body.schema, 'schema', 1, 1);
  validSwapId(body.swap);
  id(body.terminal, 'terminal');
  id(body.keyId, 'keyId');
  hex(body.lease, 'lease');
  hex(body.manifest, 'manifest');
  number(body.epoch, 'epoch', 1);
  list(body.items, 'items', 1, 24);
  for (const item of body.items) {
    fields(item, ['slot', 'digest']);
    id(item.slot, 'slot');
    hex(item.digest);
  }
  unique(body.items.map(item => item.slot), 'slot');
  return body;
}

// A readiness declaration is the spare device's own signed statement, bound to
// a specific handover and the exact installed version. Late declarations for a
// cancelled swap or a withdrawn/superseded package are refused, so preparation
// can never retroactively reactivate a closed handover.
export function declareReady(store, actor, request, at) {
  fields(request, ['body', 'signature']);
  const body = readyBody(request.body);
  const terminal = terminalProfile(store, actor.name);
  ensure(body.terminal === terminal.name && body.keyId === terminal.keyId,
    403, 'TERMINAL_SIGNER_MISMATCH');
  const swap = expiryCheck(store, getSwap(store, body.swap), at);
  ensure(swap.status === 'arranged', 409, 'SWAP_NOT_ARRANGED',
    { swap: swap.swap, status: swap.status });
  ensure(swap.incoming_terminal === terminal.name, 403, 'SWAP_DEVICE_MISMATCH',
    { swap: swap.swap });
  ensure(at < swap.confirm_by, 409, 'HANDOVER_WINDOW_CLOSED', { confirmBy: swap.confirm_by });
  // Handover-level validity first: a withdrawn key/package or a channel move
  // must answer with the handover reason regardless of which lease is cited.
  const manifest = eligibleManifest(store, swap.manifest);
  const channel = channelState(store, swap.venue, swap.exhibit);
  ensure(channel.manifest === swap.manifest && channel.epoch === swap.epoch,
    409, 'SWAP_MANIFEST_SUPERSEDED', { epoch: channel.epoch, manifest: channel.manifest });
  // Authenticate the device signature before trusting any lease binding in the body.
  const key = getSigningKey(store, body.keyId, 'terminal');
  ensure(key.owner === terminal.name && key.disabled_at === null, 403, 'TERMINAL_KEY_INACTIVE');
  verifyDocument(key.material, 'ready', body, request.signature);
  const encoded = canonical(body);
  const digest = sha256(encoded);
  const lease = getLease(store, terminal.name, body.lease);
  ensure(lease.exhibit === swap.exhibit && lease.venue === swap.venue &&
    lease.manifest === swap.manifest && lease.epoch === swap.epoch,
  409, 'SWAP_OFFER_MISMATCH', { swap: swap.swap });
  ensure(lease.manifest === body.manifest && lease.epoch === body.epoch,
    409, 'RECEIPT_OFFER_MISMATCH');
  const expected = new Map(manifest.body.items.map(item => [item.slot, item.digest]));
  ensure(body.items.length === expected.size &&
    body.items.every(item => expected.get(item.slot) === item.digest),
  422, 'RECEIPT_INVENTORY_MISMATCH');
  // The declaration must reference the exact lease whose receipt installed the
  // pinned package on this device.
  const installed = store.one('SELECT lease FROM installations WHERE terminal = ? AND exhibit = ?',
    terminal.name, swap.exhibit);
  ensure(installed !== undefined && installed.lease === lease.lease, 409, 'INSTALLATION_NOT_CONFIRMED',
    { swap: swap.swap });
  ensure(lease.disposition === 'confirmed', 409, 'LEASE_NOT_CONFIRMED', { swap: swap.swap });
  ensure(lease.expires_at > at, 410, 'LEASE_EXPIRED');
  const historical = swapReadiness(store, swap.swap, terminal.name);
  if (historical) {
    ensure(historical.digest === digest, 409, 'READINESS_ALREADY_RECORDED',
      { swap: swap.swap, digest: historical.digest, manifest: historical.manifest });
    return {
      readiness: readinessView(historical),
      swap: swapView(store, swap, at),
      repeated: true
    };
  }
  store.run(`INSERT INTO swap_readiness
    (swap, terminal, lease, manifest, epoch, digest, signed_body, signer, signature, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  swap.swap, terminal.name, lease.lease, swap.manifest, swap.epoch, digest,
  encoded, key.name, request.signature, at);
  append(store, at, 'swap.ready', terminal.name, swap.swap, {
    booth: swap.booth, manifest: swap.manifest, epoch: swap.epoch, lease: lease.lease, receipt: digest
  });
  return {
    readiness: readinessView(swapReadiness(store, swap.swap, terminal.name)),
    swap: swapView(store, swap, at),
    repeated: false
  };
}

export function listSwaps(store, venue, at) {
  const rows = venue
    ? store.all('SELECT * FROM swaps WHERE venue = ? ORDER BY arranged_at DESC, swap DESC',
      id(venue, 'venue'))
    : store.all('SELECT * FROM swaps ORDER BY arranged_at DESC, swap DESC');
  return rows.map(row => swapView(store, row, at));
}
