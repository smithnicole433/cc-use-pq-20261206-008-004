import assert from 'node:assert/strict';
import test from 'node:test';
import { expectError, fixture } from './harness.js';
import { signedReady, signedReceipt } from '../lib/terminals/agent.js';

async function handoverScene(f) {
  const oldScreen = await f.enroll('booth-old');
  const spare = await f.enroll('booth-spare');
  const { item } = await f.content('Opening wall text for the fixed booth');
  const release = await f.release(1, [item]);
  await f.registerBooth('north-booth', oldScreen);
  await f.agent(oldScreen).install('garden');
  const arranged = await f.arrange('north-booth', spare, release);
  return { oldScreen, spare, item, release, arranged };
}

test('spare prepares through the normal path but holds no booth authority until confirmation', async t => {
  const f = await fixture(t);
  const { oldScreen, spare, release, arranged } = await handoverScene(f);
  assert.equal(arranged.status, 'arranged');
  assert.equal(arranged.authorizedTerminal, oldScreen.name);
  assert.equal(arranged.outgoingPlayableUntil, arranged.confirmBy);
  // Install + readiness declaration in one normal terminal path.
  const prepared = await f.agent(spare).prepare('garden', arranged.swap);
  assert.equal(prepared.repeated, false);
  assert.equal(prepared.readiness.manifest, release.digest);
  assert.equal(prepared.readiness.lease, prepared.swap.readiness[1].lease);
  assert.equal(prepared.swap.canConfirm, true);
  assert.equal(prepared.swap.blockReason, null);
  // The spare has a fully verified installation, yet the booth gate blocks playback.
  const spareState = await f.state(spare);
  assert.equal(spareState.installed.manifest, release.digest);
  assert.equal(spareState.playback.state, 'blocked');
  assert.equal(spareState.playback.reason, 'handover_pending');
  assert.equal(spareState.booth, 'north-booth');
  // The old device keeps playing inside the bounded window.
  const oldState = await f.state(oldScreen);
  assert.equal(oldState.playback.state, 'current');
  assert.equal(oldState.playback.manifest, release.digest);
  // Duty view shows which handover and which exact version is ready.
  const view = await f.swapView(arranged.swap);
  assert.equal(view.readiness[0], null);
  assert.equal(view.readiness[1].manifest, release.digest);
  assert.equal(view.readiness[1].terminal, spare.name);
  const confirmed = await f.confirm(arranged.swap);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.authorizedTerminal, spare.name);
  // The spare now plays the already-verified content without re-downloading.
  const after = await f.state(spare);
  assert.equal(after.playback.state, 'current');
  assert.equal(after.playback.manifest, release.digest);
  const playable = await f.agent(spare).playback('garden');
  assert.ok(playable.playable);
  // The old device cannot reclaim the booth, even after reconnecting.
  const oldAfter = await f.state(oldScreen);
  assert.equal(oldAfter.playback.state, 'blocked');
  assert.equal(oldAfter.playback.reason, 'booth_not_authorized');
  const kinds = (await f.audit()).map(entry => entry.kind);
  assert.deepEqual(kinds.filter(kind => kind.startsWith('swap.')),
    ['swap.arranged', 'swap.ready', 'swap.confirmed']);
});

test('a third terminal with an installation is gated by the booth and never inherits authority', async t => {
  const f = await fixture(t);
  const { oldScreen, spare, release, arranged } = await handoverScene(f);
  const bystander = await f.enroll('bystander');
  await f.agent(bystander).install('garden');
  // While the handover is arranged the unrelated device holds no booth grant.
  const waiting = await f.state(bystander);
  assert.equal(waiting.playback.reason, 'booth_not_authorized');
  await f.agent(spare).prepare('garden', arranged.swap);
  await f.confirm(arranged.swap);
  // Authority moved exactly once, from the old device to the named spare.
  assert.equal((await f.state(spare)).playback.state, 'current');
  assert.equal((await f.state(oldScreen)).playback.reason, 'booth_not_authorized');
  assert.equal((await f.state(bystander)).playback.reason, 'booth_not_authorized');
  const booth = await f.request('auditor', 'booths/north-booth');
  assert.equal(booth.authorizedTerminal, spare.name);
  assert.equal(booth.activeSwap, null);
  assert.equal(release.digest.length, 64);
});

test('a confirmed handover rejects a duplicate readiness declaration and reports its final state', async t => {
  const f = await fixture(t);
  const { spare, arranged } = await handoverScene(f);
  const installed = await f.agent(spare).install('garden');
  const envelope = signedReady(installed.offer, arranged.swap, spare.name, spare.keyId, spare.privateKey);
  const first = await f.declare(spare, envelope);
  assert.equal(first.repeated, false);
  await f.confirm(arranged.swap);
  // The exact same signed declaration cannot be reported against the closed handover.
  await expectError(f.declare(spare, envelope), 409, 'SWAP_NOT_ARRANGED');
  const view = await f.request('keeper', 'swaps/' + arranged.swap);
  assert.equal(view.status, 'confirmed');
  assert.equal(view.canConfirm, false);
  assert.equal(view.blockReason, 'swap_confirmed');
  assert.equal(view.authorizedTerminal, spare.name);
  assert.equal(view.outgoingPlayableUntil, null);
});

test('old device leases are fenced at confirmation and replay of old results cannot reclaim the booth', async t => {
  const f = await fixture(t);
  const { oldScreen, spare, item, arranged } = await handoverScene(f);
  await f.agent(spare).prepare('garden', arranged.swap);
  // The old device holds a fresh open lease for the screen when staff confirm.
  const openLease = await f.claim(oldScreen);
  const oldEnvelope = signedReceipt(openLease, oldScreen.name, oldScreen.keyId, oldScreen.privateKey);
  await f.confirm(arranged.swap);
  // Its open lease was fenced server-side.
  await expectError(f.client(oldScreen.name).segment(openLease.lease, item, 0, 3), 410, 'LEASE_CLOSED');
  // Even a valid new receipt from the old device stays recorded under its own
  // identity but never restores booth authority.
  const renewed = await f.claim(oldScreen);
  const replay = await f.replay(oldScreen, signedReceipt(
    renewed, oldScreen.name, oldScreen.keyId, oldScreen.privateKey));
  assert.equal(replay.screen.terminal, oldScreen.name);
  assert.equal(replay.screen.playback.reason, 'booth_not_authorized');
  assert.equal((await f.state(spare)).playback.state, 'current');
  // The stale pre-confirmation envelope cannot be used either.
  await expectError(f.replay(oldScreen, oldEnvelope), 410, 'LEASE_CLOSED');
});

test('receipts and readiness stay attributed to the device that actually signed them', async t => {
  const f = await fixture(t);
  const { oldScreen, spare, release, arranged } = await handoverScene(f);
  await f.agent(spare).prepare('garden', arranged.swap);
  await f.confirm(arranged.swap);
  const monitor = await f.request('auditor', 'terminals/' + spare.name + '/screens/garden');
  assert.equal(monitor.terminal, spare.name);
  assert.equal(monitor.installed.manifest, release.digest);
  const oldMonitor = await f.request('auditor', 'terminals/' + oldScreen.name + '/screens/garden');
  assert.equal(oldMonitor.terminal, oldScreen.name);
  assert.notEqual(oldMonitor.installed.lease, monitor.installed.lease);
  const audit = await f.audit();
  const ready = audit.find(entry => entry.kind === 'swap.ready');
  assert.equal(ready.actor, spare.name);
  assert.equal(ready.details.manifest, release.digest);
  const confirmed = audit.find(entry => entry.kind === 'swap.confirmed');
  assert.equal(confirmed.details.outgoing, oldScreen.name);
  assert.equal(confirmed.details.incoming, spare.name);
});

test('cancelled handover rejects late readiness and restores the old device grant', async t => {
  const f = await fixture(t);
  const { oldScreen, spare, release, arranged } = await handoverScene(f);
  // The spare fully installs, but staff cancel before it declares readiness.
  await f.agent(spare).install('garden');
  const cancelled = await f.cancel(arranged.swap);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.authorizedTerminal, oldScreen.name);
  assert.equal(cancelled.outgoingPlayableUntil, null);
  const offer = await f.claim(spare);
  const envelope = signedReady(offer, arranged.swap, spare.name, spare.keyId, spare.privateKey);
  await expectError(f.declare(spare, envelope), 409, 'SWAP_NOT_ARRANGED');
  // A fresh arrangement can be made; the cancelled swap cannot be revived.
  const second = await f.arrange('north-booth', spare, release);
  assert.equal(second.status, 'arranged');
  assert.notEqual(second.swap, arranged.swap);
  const late = await f.swapView(arranged.swap);
  assert.equal(late.canConfirm, false);
  assert.equal(late.blockReason, 'swap_cancelled');
  assert.equal((await f.state(oldScreen)).playback.state, 'current');
});

test('withdrawal during preload answers whether switching is possible and who may keep preparing', async t => {
  const f = await fixture(t);
  const { spare, release, arranged } = await handoverScene(f);
  // The spare takes and verifies the pinned package through the normal path.
  const offer = await f.claim(spare);
  // Withdraw the pinned version while the spare is still finishing preparation.
  const withdrawal = await f.withdraw(release, 'Rights check failed');
  assert.equal(withdrawal.channels[0].manifest, null);
  // The arranged swap now reports it cannot be confirmed and why.
  const view = await f.swapView(arranged.swap);
  assert.equal(view.canConfirm, false);
  assert.equal(view.blockReason, 'manifest_withdrawn');
  assert.equal(view.channelManifest, null);
  // Its open transfer was closed by the withdrawal; a late readiness declaration
  // for the withdrawn version cannot be reported.
  const envelope = signedReady(offer, arranged.swap, spare.name, spare.keyId, spare.privateKey);
  await expectError(f.declare(spare, envelope), 409, 'MANIFEST_UNTRUSTED');
  await expectError(f.confirm(arranged.swap), 409, 'MANIFEST_UNTRUSTED');
  // Neither device can keep preparing a package that no longer has an offer.
  await expectError(f.claim(spare), 409, 'CHANNEL_EMPTY');
});

test('bounded on-site window forces an old-device stop and expires an unconfirmed handover', async t => {
  const f = await fixture(t, { handoverMilliseconds: 120_000 });
  const { oldScreen, spare, arranged } = await handoverScene(f);
  assert.equal(arranged.confirmBy - arranged.arrangedAt, 120_000);
  await f.agent(spare).prepare('garden', arranged.swap);
  assert.equal((await f.state(oldScreen)).playback.state, 'current');
  f.advance(120_000);
  // While still technically arranged, confirmation is refused by the hard deadline.
  await expectError(f.confirm(arranged.swap), 409, 'HANDOVER_WINDOW_CLOSED');
  // The window end is a hard stop for the old device even though nothing was confirmed.
  const stopped = await f.state(oldScreen);
  assert.equal(stopped.playback.state, 'blocked');
  assert.equal(stopped.playback.reason, 'handover_window_closed');
  // The first touch after the deadline also marks the arrangement expired.
  const expired = await f.swapView(arranged.swap);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.canConfirm, false);
  assert.equal(expired.blockReason, 'swap_expired');
  await expectError(f.confirm(arranged.swap), 409, 'SWAP_NOT_ARRANGED');
  // Staff can arrange a fresh handover after the empty window.
  const second = await f.arrange('north-booth', spare, { digest: expired.manifest });
  assert.equal(second.status, 'arranged');
  assert.equal(second.authorizedTerminal, oldScreen.name);
});

test('a superseded pinned version blocks confirmation until a fresh handover is arranged', async t => {
  const f = await fixture(t);
  const { spare, arranged } = await handoverScene(f);
  await f.agent(spare).prepare('garden', arranged.swap);
  const nextItem = await f.content('Replacement edition after preload');
  const next = await f.release(2, [nextItem.item]);
  const view = await f.swapView(arranged.swap);
  assert.equal(view.blockReason, 'swap_manifest_superseded');
  assert.equal(view.channelManifest, next.digest);
  await expectError(f.confirm(arranged.swap), 409, 'SWAP_MANIFEST_SUPERSEDED');
  // A late readiness against the old package cannot sneak through.
  const offer = await f.claim(spare);
  const envelope = signedReady(offer, arranged.swap, spare.name, spare.keyId, spare.privateKey);
  await expectError(f.declare(spare, envelope), 409, 'SWAP_MANIFEST_SUPERSEDED');
});

test('arrangement validates booth, venue pairing, offered manifest and device limits', async t => {
  const f = await fixture(t);
  const oldScreen = await f.enroll('booth-old');
  const spare = await f.enroll('booth-spare');
  await f.channel('south');
  const remote = await f.enroll('remote-spare', { venue: 'south' });
  const { item } = await f.content('Booth package');
  const release = await f.release(1, [item]);
  await f.registerBooth('north-booth', oldScreen);
  await expectError(f.request('keeper', 'booths/missing', 'GET'), 404, 'BOOTH_UNKNOWN');
  await expectError(f.arrange('north-booth', oldScreen, release), 409, 'SWAP_SAME_TERMINAL');
  await expectError(f.arrange('north-booth', remote, release), 409, 'TERMINAL_VENUE_MISMATCH');
  const undersized = await f.enroll('tiny-spare', { capacity: 1 });
  await expectError(f.arrange('north-booth', undersized, release), 409, 'TERMINAL_CAPACITY_EXCEEDED');
  const arranged = await f.arrange('north-booth', spare, release);
  await expectError(f.arrange('north-booth', spare, release), 409, 'SWAP_ALREADY_ARRANGED');
  // Confirmation is refused until the spare has actually reported readiness.
  await expectError(f.confirm(arranged.swap), 409, 'INCOMING_NOT_READY');
  // Only one booth may own a given venue/exhibit screen.
  await expectError(f.registerBooth('second-booth', spare), 409, 'BOOTH_FOR_SCREEN_EXISTS');
  // Auditors may view but not arrange or confirm.
  await expectError(f.request('auditor', 'swaps', 'POST', {
    booth: 'north-booth', incoming: spare.name, manifest: release.digest
  }), 403, 'ROLE_FORBIDDEN');
  await expectError(f.request('auditor', 'swaps/' + arranged.swap + '/confirm', 'POST'),
    403, 'ROLE_FORBIDDEN');
});

test('readiness declarations bind device key, swap scope and the exact installed lease', async t => {
  const f = await fixture(t);
  const { spare, arranged } = await handoverScene(f);
  const installed = await f.agent(spare).install('garden');
  const offer = installed.offer;
  const envelope = signedReady(offer, arranged.swap, spare.name, spare.keyId, spare.privateKey);
  // Another device cannot present the spare's signed declaration: the body
  // names a terminal that does not match the calling credential.
  const other = await f.enroll('other-spare');
  await expectError(f.declare(other, envelope), 403, 'TERMINAL_SIGNER_MISMATCH');
  // A tampered body fails the signature check.
  await expectError(f.declare(spare, {
    body: { ...envelope.body, epoch: envelope.body.epoch + 1 },
    signature: envelope.signature
  }), 403, 'SIGNATURE_MISMATCH');
  // An unknown swap id is rejected at validation.
  await expectError(f.declare(spare, {
    ...envelope, body: { ...envelope.body, swap: 'f'.repeat(32) }
  }), 404, 'SWAP_UNKNOWN');
  // The honest declaration is accepted once and idempotent on replay.
  const first = await f.declare(spare, envelope);
  assert.equal(first.repeated, false);
  const again = await f.declare(spare, envelope);
  assert.equal(again.repeated, true);
  assert.equal(again.readiness.digest, first.readiness.digest);
  assert.equal((await f.audit()).filter(entry => entry.kind === 'swap.ready').length, 1);
});

test('duty views list booths and handovers, scoped by venue, and survive a restart', async t => {
  const f = await fixture(t);
  const { oldScreen, spare, release, arranged } = await handoverScene(f);
  await f.agent(spare).prepare('garden', arranged.swap);
  const booths = await f.request('auditor', 'booths?venue=north');
  assert.deepEqual(booths.booths.map(row => row.booth), ['north-booth']);
  assert.equal(booths.booths[0].authorizedTerminal, oldScreen.name);
  assert.equal(booths.booths[0].playableUntil, arranged.confirmBy);
  const booth = await f.request('keeper', 'booths/north-booth');
  assert.equal(booth.activeSwap, arranged.swap);
  const swaps = await f.request('auditor', 'swaps?venue=north');
  assert.equal(swaps.swaps.length, 1);
  assert.equal(swaps.swaps[0].readiness[1].manifest, release.digest);
  await expectError(f.request('auditor', 'swaps?venue=north&venue=south'), 400, 'INVALID_QUERY');
  await expectError(f.request('auditor', 'booths?unexpected=1'), 400, 'INVALID_QUERY');
  // Restart: booth authority, the arrangement and readiness declarations persist.
  await f.reopen();
  const restored = await f.swapView(arranged.swap);
  assert.equal(restored.status, 'arranged');
  assert.equal(restored.readiness[1].digest, swaps.swaps[0].readiness[1].digest);
  const confirmed = await f.confirm(arranged.swap);
  assert.equal(confirmed.authorizedTerminal, spare.name);
  const integrity = await f.request('auditor', 'audit/integrity');
  const entries = await f.audit();
  assert.equal(entries.at(-1).digest, integrity.digest);
  assert.ok(entries.some(entry => entry.kind === 'swap.confirmed'));
});

test('explicit confirmBy is bounded and rejected when outside the allowed on-site window', async t => {
  const f = await fixture(t);
  const { spare, release } = await handoverScene(f);
  await f.cancel((await f.request('keeper', 'swaps?venue=north')).swaps[0].swap, 'Reset');
  const now = 1_800_000_000_000;
  await expectError(f.request('keeper', 'swaps', 'POST', {
    booth: 'north-booth', incoming: spare.name, manifest: release.digest,
    confirmBy: now + 1000
  }), 422, 'INVALID_INTEGER');
  const arranged = await f.request('keeper', 'swaps', 'POST', {
    booth: 'north-booth', incoming: spare.name, manifest: release.digest,
    confirmBy: now + 90_000
  });
  assert.equal(arranged.confirmBy, now + 90_000);
});
