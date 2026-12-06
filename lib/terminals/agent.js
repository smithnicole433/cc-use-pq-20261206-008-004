import { join } from 'node:path';
import { ensure, fields, hex, id, number } from '../contract.js';
import { parseManifest } from '../exhibits/catalog.js';
import { canonical, sha256, signDocument, verifyDocument } from '../trust/signatures.js';
import { cachePackage, checkPackage } from './package-cache.js';

function swapId(value) {
  ensure(typeof value === 'string' && /^[0-9a-f]{32}$/.test(value), 422, 'INVALID_SWAP_ID');
  return value;
}

export function verifyOffer(offer, terminal, exhibit, trustedKeys, now) {
  ensure(offer.terminal === terminal && offer.exhibit === exhibit, 502, 'RELAY_OFFER_SCOPE');
  hex(offer.lease, 'lease');
  number(offer.epoch, 'epoch', 1);
  number(offer.expiresAt, 'expiresAt');
  ensure(now < offer.expiresAt, 410, 'LEASE_EXPIRED_LOCALLY');
  return verifyManifest(offer.manifest, exhibit, trustedKeys);
}

function verifyManifest(manifest, exhibit, trustedKeys) {
  fields(manifest, ['digest', 'body', 'signature']);
  const body = parseManifest(manifest.body);
  ensure(body.exhibit === exhibit && sha256(canonical(body)) === hex(manifest.digest),
    502, 'RELAY_MANIFEST_BINDING');
  ensure(trustedKeys.has(body.keyId), 403, 'SIGNER_NOT_PINNED');
  verifyDocument(trustedKeys.get(body.keyId), 'exhibit', body, manifest.signature);
  return manifest;
}

export function signedReceipt(offer, terminal, keyId, privateKey) {
  const body = {
    schema: 1,
    terminal,
    keyId,
    lease: offer.lease,
    manifest: offer.manifest.digest,
    epoch: offer.epoch,
    items: offer.manifest.body.items.map(({ slot, digest }) => ({ slot, digest }))
  };
  return { body, signature: signDocument(privateKey, 'receipt', body) };
}

export function signedReady(offer, swap, terminal, keyId, privateKey) {
  const body = {
    schema: 1,
    swap,
    terminal,
    keyId,
    lease: offer.lease,
    manifest: offer.manifest.digest,
    epoch: offer.epoch,
    items: offer.manifest.body.items.map(({ slot, digest }) => ({ slot, digest }))
  };
  return { body, signature: signDocument(privateKey, 'ready', body) };
}

export function terminalAgent({ client, terminal, keyId, privateKey, root, trustedKeys, clock = Date.now }) {
  id(terminal, 'terminal');
  id(keyId, 'keyId');
  ensure(trustedKeys instanceof Map, 422, 'INVALID_TRUST_STORE');
  return {
    async install(exhibit) {
      const offer = await client.json('/v1/offers/' + id(exhibit, 'exhibit'), 'POST');
      verifyOffer(offer, terminal, exhibit, trustedKeys, clock());
      const local = await cachePackage(client, root, offer);
      const result = await client.json('/v1/receipts', 'POST',
        signedReceipt(offer, terminal, keyId, privateKey));
      ensure(result.screen.terminal === terminal && result.screen.exhibit === exhibit &&
        result.screen.installed?.manifest === offer.manifest.digest,
      502, 'RELAY_INSTALLATION_BINDING');
      return { ...result, cacheReused: local.reused, offer };
    },
    // Prepare for an arranged handover: run the normal pickup/install path for
    // the pinned package, then declare readiness against the swap. The device
    // gains no booth playback authority until staff confirm on site.
    async prepare(exhibit, swap) {
      swapId(swap);
      const installed = await this.install(exhibit);
      const declaration = signedReady(installed.offer, swap, terminal, keyId, privateKey);
      const result = await client.json('/v1/swap-readiness', 'POST', declaration);
      ensure(result.readiness?.swap === swap && result.readiness.terminal === terminal &&
        result.readiness.manifest === installed.offer.manifest.digest &&
        result.swap?.incoming === terminal,
      502, 'RELAY_READINESS_BINDING');
      return { ...result, cacheReused: installed.cacheReused };
    },
    async playback(exhibit) {
      const screen = await client.json('/v1/screens/' + id(exhibit, 'exhibit'));
      ensure(screen.terminal === terminal && screen.exhibit === exhibit, 502, 'RELAY_SCREEN_SCOPE');
      if (screen.playback.state !== 'current' && screen.playback.state !== 'update_available') {
        return { screen, playable: null };
      }
      const manifest = hex(screen.playback.manifest);
      const { readFile, lstat } = await import('node:fs/promises');
      const directory = join(root, manifest);
      const record = join(directory, 'manifest.json');
      try {
        const stat = await lstat(record);
        ensure(stat.isFile() && stat.size <= 32_768, 409, 'LOCAL_PACKAGE_CORRUPT');
        const cached = verifyManifest(JSON.parse(await readFile(record, 'utf8')), exhibit, trustedKeys);
        ensure(cached.digest === manifest && await checkPackage(directory, cached), 409, 'LOCAL_PACKAGE_CORRUPT');
        return { screen, playable: directory };
      } catch (error) {
        if (error.code === 'ENOENT' || error.status || error instanceof SyntaxError) {
          return { screen, playable: null, reason: 'local_package_unverified' };
        }
        throw error;
      }
    }
  };
}
