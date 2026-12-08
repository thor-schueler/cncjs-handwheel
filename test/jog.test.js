'use strict';
const test = require('node:test');
const assert = require('node:assert');
const createJog = require('../lib/jog');

// A jog governor with its neighbours replaced by stubs: `sent` collects what would go to CNCjs.
function setup(jogCfg, { guarded = false, busy = false, jogging = false, toolChange = false, decide, workflow = 'idle' } = {}) {
    const sent = [];
    const spindle = [];
    const refused = [];
    const ctx = {
        cfg: { cncjs: { controllerType: 'Grbl' }, jog: Object.assign({ translate: true, maxInFlight: 2, stallMs: 2000, echo: false, cancelSettleMs: 5 }, jogCfg) },
        health: { jog: { sent: 0, merged: 0, discarded: 0, stalls: 0, cancels: 0, inFlight: 0, held: false, lastAt: null } },
        log: () => {},
        cmd: { sendCommand: (...a) => { sent.push(a); return true; }, cncReady: () => true },
        status: { noteSpindle: (...a) => spindle.push(a) },
        jobGuard: { workflow: () => workflow, decide: decide || (() => ({ action: 'pass' })), apply: () => false, jobGuarded: () => guarded, jobBusy: () => busy, jobJogging: () => jogging, jobToolChange: () => toolChange, noteRetried: () => { ctx.retried = (ctx.retried || 0) + 1; }, onRefused: (...a) => refused.push(a) }
    };
    const jog = createJog(ctx);
    return { ctx, jog, sent, spindle, refused, h: ctx.health.jog, state: ctx.jobGuard };
}
const J = (axis, d, feed = 100) => '$J=G21G91' + axis + (d < 0 ? '' : '+') + d + 'F' + feed;
const gcodes = (sent) => sent.filter((a) => a[0] === 'gcode').map((a) => a[1]);

test('jogs go out until maxInFlight is reached, then they are held', () => {
    const { jog, sent, h } = setup();
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('Y', 1));
    jog.sendGcodeLine(J('Z', 1));
    assert.strictEqual(gcodes(sent).length, 2);
    assert.strictEqual(h.inFlight, 2);
    assert.strictEqual(h.held, true);
    jog.dispose();
});

test('held jogs on the same axis and feed are merged and sent when a reply frees a slot', () => {
    const { jog, sent, h } = setup({ maxInFlight: 1 });
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 2));
    jog.sendGcodeLine(J('X', 3));
    assert.strictEqual(h.merged, 1);
    jog.onControllerLine('ok');
    assert.deepStrictEqual(gcodes(sent), [J('X', 1), '$J=G21G91X+5F100']);
    jog.dispose();
});

test('opposite held jogs cancel each other out', () => {
    const { jog, sent, h } = setup({ maxInFlight: 1 });
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 2));
    jog.sendGcodeLine(J('X', -2));
    jog.onControllerLine('ok');
    assert.strictEqual(gcodes(sent).length, 1);
    assert.strictEqual(h.held, false);
    jog.dispose();
});

test('a jog on another axis replaces the held one, which counts as discarded', () => {
    const { jog, h } = setup({ maxInFlight: 1 });
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 2));
    jog.sendGcodeLine(J('Y', 2));
    assert.strictEqual(h.discarded, 1);
    jog.dispose();
});

test('other gcode sends the held jog first, to keep the order', () => {
    const { jog, sent } = setup({ maxInFlight: 1 });
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 2));
    jog.sendGcodeLine('M3 S1000');
    assert.deepStrictEqual(gcodes(sent), [J('X', 1), J('X', 2), 'M3 S1000']);
    jog.dispose();
});

test('jogs are sent with {echo: false} unless jog.echo is on, and $X goes as unlock', () => {
    const quiet = setup();
    quiet.jog.sendGcodeLine(J('X', 1));
    assert.deepStrictEqual(quiet.sent[0].slice(0, 3), ['gcode', J('X', 1), { echo: false }]);
    assert.strictEqual(typeof quiet.sent[0][3], 'function', 'the acknowledgement that reports a refusal by CNCjs');
    quiet.jog.sendGcodeLine('$X');
    assert.deepStrictEqual(quiet.sent[1], ['unlock']);
    quiet.jog.dispose();
    const loud = setup({ echo: true });
    loud.jog.sendGcodeLine(J('X', 1));
    assert.deepStrictEqual(loud.sent[0].slice(0, 3), ['gcode', J('X', 1), {}]);
    loud.jog.dispose();
});

test('with maxInFlight 0 nothing is merged or held', () => {
    const { jog, sent, h } = setup({ maxInFlight: 0 });
    for (let i = 0; i < 5; i++) jog.sendGcodeLine(J('X', 1));
    assert.strictEqual(gcodes(sent).length, 5);
    assert.strictEqual(h.held, false);
    jog.dispose();
});

test('while a job is guarded a held jog is discarded and not released', () => {
    const { jog, sent, h } = setup({ maxInFlight: 1 }, { guarded: true });
    jog.state.inFlight = 1;
    jog.sendGcodeLine(J('X', 1));
    assert.strictEqual(gcodes(sent).length, 0);
    assert.strictEqual(h.discarded, 1);
    assert.strictEqual(h.held, false);
    jog.dispose();
});

test('cancelJog discards the held jog, stops the feeder, then sends jogCancel after the settle time', async () => {
    const { jog, sent, h } = setup({ maxInFlight: 1 });
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 2));
    assert.strictEqual(jog.cancelJog(), true);
    assert.deepStrictEqual(sent.slice(-1)[0], ['feeder:stop']);
    assert.strictEqual(h.inFlight, 0);
    assert.strictEqual(h.held, false);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(sent.slice(-1)[0], ['jogCancel']);
    assert.strictEqual(h.cancels, 1);
    jog.dispose();
});

test('during a job (running, paused or not known yet) cancelJog sends jogCancel only: feeder:stop would drop the tool change sequence', async () => {
    for (const workflow of ['paused', 'running', null]) {
        const { jog, sent, h } = setup({ maxInFlight: 4 }, { workflow, toolChange: true });
        jog.sendGcodeLine(J('X', 1));
        jog.sendGcodeLine(J('X', 2)); // held: one jog in flight at a tool change pause
        assert.strictEqual(jog.cancelJog(), true, String(workflow));
        assert.strictEqual(h.held, false);
        assert.strictEqual(h.inFlight, 1, 'the jog in flight is still unanswered');
        await new Promise((r) => setTimeout(r, 30));
        assert.deepStrictEqual(sent.filter((a) => a[0] !== 'gcode').map((a) => a[0]), ['jogCancel'], String(workflow));
        jog.dispose();
    }
});

test('cancelJog is ignored for controllers other than Grbl', () => {
    const { ctx, jog, sent } = setup();
    ctx.cfg.cncjs.controllerType = 'Smoothie';
    assert.strictEqual(jog.cancelJog(), false);
    assert.strictEqual(sent.length, 0);
    jog.dispose();
});

test('resetJogs forgets in-flight lines and the held jog', () => {
    const { jog, h } = setup({ maxInFlight: 1 });
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 2));
    jog.resetJogs();
    assert.strictEqual(h.inFlight, 0);
    assert.strictEqual(h.held, false);
    jog.dispose();
});

test('an M3 or M5 that goes out is noted for the status, other gcode is not', () => {
    const { jog, spindle } = setup();
    jog.sendGcodeLine('M5; Stop the spindle');
    jog.sendGcodeLine('M3 S6000 ; Start the spindle');
    jog.sendGcodeLine('G0 X1');
    jog.sendGcodeLine('M4 S100');
    assert.deepStrictEqual(spindle, [[false, 8000], [true, 8000]]);
    jog.dispose();
});

test('a line that CNCjs refuses no longer counts as unanswered, and is reported', () => {
    const { jog, sent, refused, h } = setup();
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('Y', 1));
    assert.strictEqual(h.inFlight, 2);
    const ack = sent[0][3];
    ack(null); // an acknowledgement without an error changes nothing
    assert.strictEqual(h.inFlight, 2);
    assert.deepStrictEqual(refused, []);
    const err = new Error('Refused command "gcode": a program is running');
    ack(err);
    assert.strictEqual(h.inFlight, 1);
    assert.deepStrictEqual(refused, [[J('X', 1), err]]);
    jog.dispose();
});

test('at a tool change pause that is not at rest jogs are held and merged, and go out as one when the machine is at rest', () => {
    const { ctx, jog, sent, h } = setup({ maxInFlight: 2 }, { guarded: true, busy: true, decide: () => ({ action: 'hold', reason: 'busy' }) });
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 1));
    assert.deepStrictEqual(gcodes(sent), [], 'nothing goes out while the machine is busy');
    assert.strictEqual(h.held, true);
    assert.strictEqual(h.merged, 2);
    jog.release();
    assert.deepStrictEqual(gcodes(sent), [], 'release() does not send while busy');
    ctx.jobGuard.jobGuarded = () => false; // the machine is at rest
    ctx.jobGuard.jobBusy = () => false;
    jog.release();
    assert.deepStrictEqual(gcodes(sent), ['$J=G21G91X+3F100'], 'the turns of the wheel add up, none is lost');
    assert.strictEqual(h.held, false);
    jog.dispose();
});

test('a jog that CNCjs refuses at a tool change pause is not lost: it is held and sent again after a short wait', () => {
    const { ctx, jog, sent, refused, h } = setup({ maxInFlight: 2 }, { toolChange: true });
    jog.sendGcodeLine(J('X', 1));
    const ack = sent[0][3];
    ack({ message: 'Refused command "gcode": a jog is in progress' });
    assert.strictEqual(refused.length, 0, 'nobody is told: the jog is sent again');
    assert.strictEqual(ctx.retried, 1);
    assert.strictEqual(h.inFlight, 0);
    assert.strictEqual(h.held, true, 'the refused jog is waiting again');
    jog.release();
    assert.strictEqual(gcodes(sent).length, 1, 'not sent again at once: CNCjs would only refuse it again');
    jog.dispose();
});

test('a jog that CNCjs refuses outside a tool change pause is not held for another try', () => {
    const { jog, sent, h } = setup({ maxInFlight: 2 }, { toolChange: false });
    jog.sendGcodeLine(J('X', 1));
    sent[0][3](new Error('Refused'));
    assert.strictEqual(h.held, false);
    jog.dispose();
});

test('at a tool change pause one jog is in flight at a time, further turns of the wheel are merged', () => {
    const { jog, sent, h } = setup({ maxInFlight: 4 }, { toolChange: true });
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 1));
    jog.sendGcodeLine(J('X', 1));
    assert.deepStrictEqual(gcodes(sent), [J('X', 1)], 'CNCjs takes one unanswered jog; the others wait');
    assert.strictEqual(h.merged, 1);
    jog.onControllerLine('ok');
    assert.deepStrictEqual(gcodes(sent), [J('X', 1), '$J=G21G91X+2F100'], 'the reply frees the slot');
    jog.dispose();
});

test('while a jog is in progress at a tool change pause the next jog goes out, nothing else', () => {
    const { ctx, jog, sent, h } = setup({ maxInFlight: 4 }, { guarded: true, busy: true, jogging: true, toolChange: true });
    jog.sendGcodeLine(J('X', 1));
    assert.deepStrictEqual(gcodes(sent), [J('X', 1)], 'a jog in progress does not make the next one wait for Idle');
    ctx.jobGuard.jobJogging = () => false; // now the machine is busy with something else: jogs wait
    jog.onControllerLine('ok');
    jog.sendGcodeLine(J('X', 1));
    assert.strictEqual(gcodes(sent).length, 1);
    assert.strictEqual(h.held, true);
    jog.dispose();
});

test('a run of refusals longer than 3 s is a real refusal: it is reported and the jog is not held', () => {
    const { ctx, jog, sent, refused, h } = setup({ maxInFlight: 2 }, { toolChange: true });
    const realNow = Date.now;
    let t = realNow();
    Date.now = () => t;
    try {
        jog.sendGcodeLine(J('X', 1));
        for (let i = 0; i < 6 && refused.length === 0; i++) {
            sent[sent.length - 1][3]({});     // refused again, just under a second after the last time
            t += 900;
            jog.release();                    // the held jog goes out again
        }
        assert.ok(ctx.retried >= 3, 'retried silently at first');
        assert.strictEqual(refused.length, 1, 'then reported');
        assert.strictEqual(h.held, false, 'and not held any more');
    } finally { Date.now = realNow; jog.dispose(); }
});
