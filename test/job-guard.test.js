'use strict';
const test = require('node:test');
const assert = require('node:assert');
const createJobGuard = require('../lib/job-guard');

test('the real-time spindle byte is sent with echo: false so the CNCjs Console does not show it', () => {
    const emits = [];
    const noted = [];
    const ctx = {
        cfg: { guard: { duringJob: true }, cncjs: { port: '/dev/ttyUSB0', controllerType: 'Grbl' } },
        health: { cncjs: {}, guard: { spindle: 0, dropped: 0 } },
        store: { controller: { state: { status: { activeState: 'Hold' } } } },
        log: () => {},
        cmd: { cncReady: () => true, noteDropped() {}, answerCommand() {} },
        socket: { emit: (...a) => { emits.push(a); return true; } },
        link: { send() {} }, status: { queueStatus() {}, noteSpindle: (...a) => noted.push(a), clearSpindle: () => noted.push(['clear']) }, pendantLog: { add() {} }, jog: { discardHeldJog() {}, release() {} }
    };
    const g = createJobGuard(ctx);
    g.setWorkflow('paused');
    const line = 'M5; Stop the spindle';
    const d = g.decide(line);
    assert.strictEqual(d.action, 'realtime');
    assert.strictEqual(g.apply(line, d), true);
    assert.deepStrictEqual(emits, [['write', '/dev/ttyUSB0', '\x9e', { echo: false }]]);
    assert.deepStrictEqual(noted, [[false]], 'the status says "spindle off" at once, until the stop is over');
    // the spindle comes on again: a timed hint instead
    const start = g.decide('M3 S6000');
    assert.strictEqual(start.action, 'realtime');
    g.apply('M3 S6000', start);
    assert.deepStrictEqual(noted[1], [true, 8000]);
    // the hold ends: nothing to clear (the stop was undone), and a new stop is cleared when the hold ends
    const stop = g.decide('M5');
    g.apply('M5', stop);
    ctx.store.controller.state.status.activeState = 'Run';
    g.onControllerState();
    assert.deepStrictEqual(noted[noted.length - 1], ['clear']);
});

// A job guard with stubs around it; `discarded` counts thrown away jogs.
function setup(over = {}) {
    const emits = [];
    const discarded = [];
    const warned = [];
    const sent = [];
    const ctx = {
        cfg: { guard: { duringJob: true }, cncjs: { port: '/dev/ttyUSB0', controllerType: 'Grbl' } },
        health: { cncjs: {}, guard: { spindle: 0, dropped: 0, refused: 0 } },
        store: { controller: { state: { status: { activeState: 'Idle' } } }, sender: { status: {} } },
        log: () => {},
        cmd: { cncReady: () => true, noteDropped() {}, answerCommand() {} },
        socket: { emit: (...a) => { emits.push(a); return true; } },
        link: { send: (l) => sent.push(l) }, status: { queueStatus() {}, noteSpindle() {}, clearSpindle() {} },
        pendantLog: { add: (l) => warned.push(l) }, jog: { discardHeldJog: () => discarded.push(1), release() {} }
    };
    Object.assign(ctx, over);
    return { g: createJobGuard(ctx), ctx, emits, discarded, warned, sent };
}

test('a job paused for a tool change opens the lock once the machine is idle, and closes it again on resume', () => {
    const { g, ctx, discarded } = setup();
    g.setWorkflow('running');
    g.onSenderStatus({ sent: 40, received: 40 });
    assert.strictEqual(g.jobGuarded(), true);
    g.setWorkflow('paused');
    g.onSenderStatus({ holdReason: { data: 'M6' }, sent: 40, received: 40 });
    assert.strictEqual(g.jobGuarded(), false, 'M6 pause, Grbl idle');
    assert.strictEqual(ctx.health.cncjs.jobLock, 'open (tool change)');
    assert.strictEqual(ctx.health.cncjs.holdReason, 'M6');
    assert.strictEqual(g.decide('$J=G21G91X+1F100').action, 'pass');
    const before = discarded.length;
    g.setWorkflow('running'); // resumed
    assert.strictEqual(g.jobGuarded(), true);
    assert.strictEqual(discarded.length, before + 1, 'a held jog is thrown away when the lock closes');
    assert.strictEqual(ctx.health.cncjs.holdReason, null, 'the reason of the pause does not outlive it');
    assert.strictEqual(ctx.health.cncjs.jobLock, 'locked');
});

test('the lock follows the machine: Grbl busy at the M6 pause keeps it closed', () => {
    const { g, ctx } = setup();
    g.setWorkflow('paused');
    g.onSenderStatus({ holdReason: { data: 'M6' }, sent: 40, received: 40 });
    assert.strictEqual(g.jobGuarded(), false);
    ctx.store.controller.state.status.activeState = 'Run';
    g.onControllerState();
    assert.strictEqual(g.jobGuarded(), true);
    assert.strictEqual(g.decide('G0 X1').action, 'drop');
    ctx.store.controller.state.status.activeState = 'Idle';
    g.onControllerState();
    assert.strictEqual(g.jobGuarded(), false);
});

test('an operator pause and an M0 pause stay locked', () => {
    const { g } = setup();
    g.setWorkflow('paused');
    for (const s of [{}, { holdReason: null }, { holdReason: { data: 'M0' }, sent: 5, received: 5 }]) {
        g.onSenderStatus(s);
        assert.strictEqual(g.jobGuarded(), true, JSON.stringify(s));
    }
});

test('the guard off: nothing is guarded', () => {
    const { g, ctx } = setup();
    ctx.cfg.guard.duringJob = false;
    g.setWorkflow('running');
    assert.strictEqual(g.jobGuarded(), false);
    assert.strictEqual(g.decide('G0 X1').action, 'pass');
});

test('a spindle toggle is held back while the pendant resumes the job, until Hold ends', () => {
    const { g, ctx } = setup();
    ctx.store.controller.state.status.activeState = 'Hold';
    g.setWorkflow('paused');
    assert.strictEqual(g.decide('M5').action, 'realtime');
    g.noteResume();
    const d = g.decide('M5');
    assert.strictEqual(d.action, 'drop');
    assert.match(d.reason, /resumed/);
    ctx.store.controller.state.status.activeState = 'Run';
    g.onControllerState();
    g.setWorkflow('running');
    ctx.store.controller.state.status.activeState = 'Hold';
    g.setWorkflow('paused');
    assert.strictEqual(g.decide('M5').action, 'realtime', 'a later pause is not held back');
    g.setWorkflow(null); // stops the timer
});

test('a line CNCjs refuses is reported to the pendant and the widget log', () => {
    const { g, ctx, warned, sent } = setup();
    const w = console.warn; console.warn = () => {};
    try { g.onRefused('G0 X1', new Error('Refused command "gcode": a program is running and the command would be inserted')); } finally { console.warn = w; }
    assert.deepStrictEqual(sent, ['ERR:JOB_ACTIVE']);
    assert.strictEqual(ctx.health.guard.refused, 1);
    assert.match(warned[0], /^\[CNCjs refused it: a program is running/);
    assert.match(warned[0], /G0 X1$/);
});

test('a refusal without text (CNCjs\' Error arrives as {}) is reported without "[object Object]"', () => {
    const { g, warned } = setup();
    const w = console.warn; console.warn = () => {};
    try { g.onRefused('$J=G21G91X+1F100', {}); } finally { console.warn = w; }
    assert.strictEqual(warned[0], '[CNCjs refused it] $J=G21G91X+1F100');
});

test('refusals are reported to the widget log at most once a second', () => {
    const { g, warned, sent, ctx } = setup();
    const w = console.warn; console.warn = () => {};
    try { for (let i = 0; i < 5; i++) g.onRefused('$J=G21G91X+1F100', {}); } finally { console.warn = w; }
    assert.strictEqual(warned.length, 1);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(ctx.health.guard.refused, 5, 'all are counted');
});

test('at a tool change pause that is not at rest a jog is held back, other gcode is dropped, and the held jog survives', () => {
    const { g, ctx, discarded } = setup();
    g.setWorkflow('paused');
    g.onSenderStatus({ holdReason: { data: 'M6' }, sent: 40, received: 40 });
    const before = discarded.length;
    ctx.store.controller.state.status.activeState = 'Run';
    g.onControllerState();
    assert.strictEqual(ctx.health.cncjs.jobLock, 'busy (tool change)');
    assert.strictEqual(g.jobGuarded(), true);
    assert.strictEqual(g.jobBusy(), true);
    assert.strictEqual(g.jobJogging(), false);
    assert.strictEqual(g.jobToolChange(), true);
    assert.strictEqual(g.decide('$J=G21G91X+0.1F2000').action, 'hold');
    // a jog in progress: further jogs go out, other gcode is dropped
    ctx.store.controller.state.status.activeState = 'Jog';
    g.onControllerState();
    assert.strictEqual(ctx.health.cncjs.jobLock, 'jogging (tool change)');
    assert.strictEqual(g.jobJogging(), true);
    assert.strictEqual(g.decide('$J=G21G91X+0.1F2000').action, 'pass');
    assert.strictEqual(g.decide('G0 X1').action, 'drop');
    assert.strictEqual(discarded.length, before, 'busy is not locked: the held jog stays');
    ctx.store.controller.state.status.activeState = 'Idle';
    g.onControllerState();
    assert.strictEqual(g.jobBusy(), false);
    assert.strictEqual(g.decide('$J=G21G91X+0.1F2000').action, 'pass');
    // an operator pause is locked, not busy: a jog is dropped and a held one is thrown away
    g.setWorkflow('running');
    g.setWorkflow('paused');
    g.onSenderStatus({ holdReason: { data: 'pause' }, sent: 40, received: 40 });
    assert.strictEqual(g.decide('$J=G21G91X+0.1F2000').action, 'drop');
    assert.ok(discarded.length > 0);
});
