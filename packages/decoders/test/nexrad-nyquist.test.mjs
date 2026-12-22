import test from 'node:test';
import assert from 'node:assert/strict';
import { CutAssembler, MessageDecoder } from '../dist/nexrad/index.js';

/** One message 31 radial with an optional RAD block and a two-gate VEL moment. */
function radialMessage({ azimuth, nyquist, status = 1 }) {
    const blocks = nyquist === undefined ? 1 : 2;
    const radAt = 32 + 4 * blocks;
    const velAt = radAt + (nyquist === undefined ? 0 : 20);
    const body = new Uint8Array(velAt + 30);
    const v = new DataView(body.buffer);
    const text = (at, s) => body.set(Buffer.from(s, 'ascii'), at);
    text(0, 'KTLX');
    v.setUint16(8, 1);
    v.setFloat32(12, azimuth);
    body[21] = status;
    body[22] = 2;
    v.setFloat32(24, 0.5);
    v.setUint16(30, blocks);
    if (nyquist !== undefined) {
        v.setUint32(32, radAt);
        text(radAt, 'RRAD');
        v.setInt16(radAt + 16, Math.round(nyquist * 100));
        v.setUint32(36, velAt);
    } else v.setUint32(32, velAt);
    text(velAt, 'DVEL');
    v.setUint16(velAt + 8, 2);
    v.setInt16(velAt + 12, 250);
    body[velAt + 19] = 8;
    v.setFloat32(velAt + 20, 2);
    v.setFloat32(velAt + 24, 129);
    body.set([131, 127], velAt + 28);
    const message = new Uint8Array(28 + body.length);
    const header = new DataView(message.buffer);
    header.setUint16(12, (body.length + 16) / 2);
    header.setUint8(15, 31);
    header.setUint16(24, 1);
    message.set(body, 28);
    return message;
}

function cutOf(...radials) {
    const assembler = new CutAssembler('VEL', 2);
    const seen = [];
    const decoder = new MessageDecoder((radial) => {
        seen.push(radial.nyquistMps);
        assembler.accept(radial);
    });
    for (const radial of radials) decoder.push(radialMessage(radial));
    decoder.finish();
    return { seen, field: assembler.snapshot() };
}

test('the Nyquist velocity reaches the radial and the assembled cut, per row', () => {
    const { seen, field } = cutOf({ azimuth: 0.5, nyquist: 24.09 }, { azimuth: 1.5 }, { azimuth: 2.5, nyquist: 33.04, status: 2 });
    assert.deepEqual(seen, [24.09, undefined, 33.04]);
    assert.equal(field.nyquistMps.length, 3);
    assert.equal(field.nyquistMps[0], Math.fround(24.09));
    assert.ok(Number.isNaN(field.nyquistMps[1]));
});

test('a cut without radial constants carries no nyquistMps', () => {
    assert.equal('nyquistMps' in cutOf({ azimuth: 0.5, status: 2 }).field, false);
});
