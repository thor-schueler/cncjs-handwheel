'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { decide, jobLock, spindleCommand, realtimeCommand, SPINDLE_STOP } = require('../lib/guard');

const ctx = (o) => Object.assign({ enabled: true, workflow: 'paused', activeState: 'Hold', controllerType: 'Grbl', spindleStopped: false }, o);

test('spindleCommand recognises plain M3 and M5, nothing else', () => {
    assert.strictEqual(spindleCommand('M5'), 'stop');
    assert.strictEqual(spindleCommand('M05'), 'stop');
    assert.strictEqual(spindleCommand('m5 ; Stop the spindle'), 'stop');
    assert.strictEqual(spindleCommand('M3'), 'start');
    assert.strictEqual(spindleCommand('M3 S6000 ; Start the spindle'), 'start');
    assert.strictEqual(spindleCommand('M3S6000'), 'start');
    assert.strictEqual(spindleCommand('M03 S.5'), 'start');
    assert.strictEqual(spindleCommand('M4 S1000'), null);
    assert.strictEqual(spindleCommand('M30'), null);
    assert.strictEqual(spindleCommand('M5 G0 X1'), null);
    assert.strictEqual(spindleCommand('G0Z5M3'), null);
    assert.strictEqual(spindleCommand('M3 S6000 G1 X5'), null);
    assert.strictEqual(spindleCommand('M5 (stop) M3'), null);
});

test('idle workflow: everything passes', () => {
    for (const line of ['G21G91X+1F100', 'M5', 'M3 S6000', '$X', '$J=G21G91X1F100']) {
        assert.deepStrictEqual(decide(line, ctx({ workflow: 'idle' })), { action: 'pass' });
    }
});

test('guard off: everything passes', () => {
    assert.deepStrictEqual(decide('G0 X1', ctx({ enabled: false })), { action: 'pass' });
    assert.deepStrictEqual(decide('G0 X1', ctx({ enabled: false, workflow: null })), { action: 'pass' });
});

test('running, paused or unknown workflow: gcode is dropped', () => {
    for (const workflow of ['running', 'paused', null]) {
        for (const line of ['G21G91X+1F100', '$J=G21G91X1F100', 'G0 X0 Y0', '$X', '$H', 'M8', 'M4 S100', 'G92 X0Y0', '%wait']) {
            const d = decide(line, ctx({ workflow }));
            assert.strictEqual(d.action, 'drop', workflow + ' ' + line);
            assert.ok(!d.quiet);
        }
    }
});

test('M5 in Hold: real-time spindle stop, remembered', () => {
    const d = decide('M5; Stop the spindle', ctx());
    assert.deepStrictEqual(d, { action: 'realtime', byte: SPINDLE_STOP, spindleStopped: true, what: 'spindle stop' });
    assert.strictEqual(SPINDLE_STOP, '\x9e');
});

test('M3 in Hold: real-time toggle only after the guard stopped the spindle', () => {
    const d = decide('M3 S6000 ; Start the spindle', ctx({ spindleStopped: true }));
    assert.deepStrictEqual(d, { action: 'realtime', byte: SPINDLE_STOP, spindleStopped: false, what: 'spindle on' });
});

test('M5 twice or M3 without a stop: ignored quietly (0x9E is a toggle)', () => {
    const a = decide('M5', ctx({ spindleStopped: true }));
    assert.strictEqual(a.action, 'drop'); assert.strictEqual(a.quiet, true);
    const b = decide('M3 S6000', ctx({ spindleStopped: false }));
    assert.strictEqual(b.action, 'drop'); assert.strictEqual(b.quiet, true);
});

test('M3 and M5 outside Hold are dropped, with a complaint', () => {
    for (const activeState of ['Run', 'Idle', 'Alarm', null]) {
        const d = decide('M5', ctx({ activeState }));
        assert.strictEqual(d.action, 'drop'); assert.ok(!d.quiet); assert.match(d.reason, /Hold/);
    }
});

test('spindle real-time needs Grbl', () => {
    const d = decide('M5', ctx({ controllerType: 'Smoothie' }));
    assert.strictEqual(d.action, 'drop'); assert.match(d.reason, /Grbl/);
});

test('unknown workflow state: M5 still works in Hold, other gcode does not', () => {
    assert.strictEqual(decide('M5', ctx({ workflow: null })).action, 'realtime');
    assert.strictEqual(decide('G0 X1', ctx({ workflow: null })).action, 'drop');
});

test('! and ~ pause and resume a job, so the CNCjs workflow follows the machine', () => {
    assert.strictEqual(realtimeCommand('!', 'running'), 'gcode:pause');
    assert.strictEqual(realtimeCommand('~', 'paused'), 'gcode:resume');
});

test('! and ~ without a job, or when they would repeat, are the plain commands', () => {
    for (const workflow of ['idle', null]) {
        assert.strictEqual(realtimeCommand('!', workflow), 'feedhold');
        assert.strictEqual(realtimeCommand('~', workflow), 'cyclestart');
    }
    assert.strictEqual(realtimeCommand('!', 'paused'), 'feedhold');     // already paused
    assert.strictEqual(realtimeCommand('~', 'running'), 'cyclestart');  // a hold without a pause
    assert.strictEqual(realtimeCommand('\x18', 'running'), 'reset');
});

const sender = (o) => Object.assign({ holdReason: { data: 'M6' }, sent: 40, received: 40 }, o);

test('jobLock: idle is open; running, unknown and other states are locked', () => {
    assert.strictEqual(jobLock({ workflow: 'idle' }).open, true);
    assert.deepStrictEqual(jobLock({ workflow: 'running', activeState: 'Run' }), { open: false, toolChange: false, reason: 'a job is running' });
    assert.strictEqual(jobLock({ workflow: null }).reason, 'the job state is not known yet');
});

test('jobLock: a pause stays locked unless it is an M6 tool change at rest', () => {
    const base = { workflow: 'paused', activeState: 'Idle' };
    assert.deepStrictEqual(jobLock(Object.assign({ sender: sender() }, base)), { open: true, toolChange: true, reason: null });
    for (const s of [undefined, {}, sender({ holdReason: null }), sender({ holdReason: { data: 'M0' } }), sender({ holdReason: { data: 'M1' } }),
        sender({ holdReason: { err: true } })]) {
        const l = jobLock(Object.assign({ sender: s }, base));
        assert.strictEqual(l.open, false, JSON.stringify(s));
        assert.strictEqual(l.reason, 'a job is paused');
    }
});

test('jobLock: an M6 pause stays locked while the machine is busy or lines are unanswered', () => {
    for (const activeState of ['Hold', 'Run', 'Alarm', null]) {
        const l = jobLock({ workflow: 'paused', activeState, sender: sender() });
        assert.strictEqual(l.open, false, String(activeState));
        assert.strictEqual(l.jogging, undefined, String(activeState));
        assert.match(l.reason, /tool change/);
    }
    // a jog in progress is not at rest, but CNCjs takes further jogs then; with lines still unanswered it does not
    const jogging = jobLock({ workflow: 'paused', activeState: 'Jog', sender: sender() });
    assert.deepStrictEqual([jogging.open, jogging.busy, jogging.jogging, jogging.toolChange], [false, true, true, true]);
    assert.strictEqual(jobLock({ workflow: 'paused', activeState: 'Jog', sender: sender({ sent: 41 }) }).jogging, undefined);
    assert.strictEqual(jobLock({ workflow: 'paused', activeState: 'Idle', sender: sender({ sent: 41 }) }).open, false);
    assert.strictEqual(jobLock({ workflow: 'paused', activeState: 'Idle', sender: sender({ sent: undefined }) }).open, false);
});

test('at an M6 pause at rest gcode passes, including M3 and M5 as gcode; elsewhere in a pause it does not', () => {
    const tool = ctx({ activeState: 'Idle', sender: sender() });
    for (const line of ['$J=G21G91X+1F100', 'G38.2Z-30F80', 'G92 Z0', 'M5', 'M3 S6000', '$X']) {
        assert.deepStrictEqual(decide(line, tool), { action: 'pass' }, line);
    }
    // the same pause with the machine still moving: the old rules (nothing but the spindle toggle, and only in Hold)
    assert.strictEqual(decide('G0 X1', ctx({ activeState: 'Run', sender: sender() })).action, 'drop');
    assert.strictEqual(decide('M5', ctx({ activeState: 'Run', sender: sender() })).action, 'drop');
    // a jog in progress: further jogs go, nothing else
    const jogging = ctx({ activeState: 'Jog', sender: sender() });
    assert.deepStrictEqual(decide('$J=G21G91X+1F100', jogging), { action: 'pass' });
    assert.strictEqual(decide('G0 X1', jogging).action, 'drop');
    assert.strictEqual(decide('G38.2Z-30F80', jogging).action, 'drop');
    // an M0 pause at rest stays locked
    assert.strictEqual(decide('G0 X1', ctx({ activeState: 'Idle', sender: sender({ holdReason: { data: 'M0' } }) })).action, 'drop');
});

test('while the pendant is resuming the job the spindle toggle is held back', () => {
    const d = decide('M5', ctx({ resuming: true, spindleStopped: true }));
    assert.strictEqual(d.action, 'drop');
    assert.match(d.reason, /resumed/);
    assert.strictEqual(decide('M5', ctx({ resuming: false })).action, 'realtime');
});
