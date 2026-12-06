import { fields, found, id, list, number, oneOf, unique } from '../contract.js';
import { formats } from '../exhibits/content.js';
import { issuePrincipal } from '../trust/identity.js';
import { append } from '../trust/ledger.js';
import { canonical, registerKey } from '../trust/signatures.js';
import { activeSwap, boothProfile, expiryCheck, terminalProfile } from './profiles.js';

export function enrollTerminal(store, actor, data, at) {
  fields(data, ['terminal', 'venue', 'keyId', 'publicKey', 'formats', 'capacity']);
  const terminal = id(data.terminal, 'terminal');
  const venue = id(data.venue, 'venue');
  found(store.one('SELECT 1 FROM channels WHERE venue = ? LIMIT 1', venue), 'VENUE_UNKNOWN');
  const supported = list(data.formats, 'formats', 1, formats.length).map(
    format => oneOf(format, formats, 'format')
  );
  unique(supported, 'formats');
  const capacity = number(data.capacity, 'capacity', 1, 48 * 1024 * 1024);
  const credential = issuePrincipal(store, terminal, 'terminal');
  registerKey(store, {
    name: data.keyId,
    purpose: 'terminal',
    owner: terminal,
    material: data.publicKey,
    at
  });
  store.run('INSERT INTO terminals VALUES (?, ?, ?, ?, ?, ?)',
    terminal, venue, data.keyId, canonical(supported), capacity, at);
  append(store, at, 'terminal.enrolled', actor.name, terminal, {
    venue, keyId: data.keyId, formats: supported, capacity
  });
  return { terminal, venue, keyId: data.keyId, formats: supported, capacity, token: credential.token };
}

export { terminalProfile, checkCompatibility } from './profiles.js';

export function screenState(store, terminal, exhibit, at) {
  const profile = terminalProfile(store, terminal);
  const channel = found(store.one('SELECT epoch, active_digest FROM channels WHERE venue = ? AND exhibit = ?',
    profile.venue, id(exhibit, 'exhibit')), 'CHANNEL_UNKNOWN');
  const installation = store.one(`SELECT i.epoch, i.manifest, i.lease, r.received_at,
      w.withdrawn_at, k.disabled_at
    FROM installations i
    JOIN receipts r ON r.lease = i.lease
    JOIN manifests m ON m.digest = i.manifest
    JOIN signing_keys k ON k.name = m.signer
    LEFT JOIN withdrawals w ON w.manifest = m.digest
    WHERE i.terminal = ? AND i.exhibit = ?`, terminal, exhibit);
  const installed = installation ? {
    manifest: installation.manifest,
    epoch: installation.epoch,
    lease: installation.lease,
    confirmedAt: installation.received_at
  } : null;
  let playback;
  if (profile.suspendedAt !== null) {
    playback = { state: 'blocked', reason: 'terminal_suspended' };
  } else if (!installation) {
    playback = { state: 'empty', reason: 'installation_missing' };
  } else if (installation.withdrawn_at !== null || installation.disabled_at !== null) {
    playback = {
      state: 'blocked',
      reason: installation.withdrawn_at !== null ? 'manifest_withdrawn' : 'exhibit_key_disabled'
    };
  } else {
    playback = {
      state: installation.manifest === channel.active_digest ? 'current' : 'update_available',
      manifest: installation.manifest
    };
  }
  // Booth-level screen authority: at most one terminal may hold a usable
  // playback grant for the fixed booth at any moment.
  const booth = boothProfile(store, profile.venue, exhibit);
  if (booth) {
    const arranged = expiryCheck(store, activeSwap(store, booth.name), at);
    if (arranged) {
      if (arranged.incoming_terminal === terminal) {
        playback = { state: 'blocked', reason: 'handover_pending', swap: arranged.swap };
      } else if (arranged.outgoing_terminal === terminal) {
        if (arranged.confirm_by <= at) {
          playback = { state: 'blocked', reason: 'handover_window_closed', swap: arranged.swap };
        }
      } else {
        playback = { state: 'blocked', reason: 'booth_not_authorized', booth: booth.name };
      }
    } else if (booth.authorized_terminal !== terminal) {
      playback = { state: 'blocked', reason: 'booth_not_authorized', booth: booth.name };
    }
  }
  return {
    terminal, venue: profile.venue, exhibit,
    ...(booth ? { booth: booth.name } : {}),
    installed, playback,
    offered: { manifest: channel.active_digest, epoch: channel.epoch }
  };
}
