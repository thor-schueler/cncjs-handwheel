'use strict';

// Guard against sending gcode lines from the pendant while a job is on (running or paused).
//
// Why: in CNCjs only the job (the sender) is held when a job is paused; a line sent in the meantime (a jog, a
// button's gcode, a macro) goes to Grbl at once and ends up between two program lines, where it runs after the
// resume. See "Jobs and the pendant" in the README.
//
// Rule: while the CNCjs workflow is not idle (or not known yet) every gcode line from the pendant is dropped, with
// one exception: a job paused for a tool change (M6) once the machine has come to rest (see jobLock()), where
// jogging, probing and re-zeroing are what the pause is for. This mirrors the client command policy of the CNCjs server.
// Exception: M3 and M5 are not sent as gcode but turned into Grbl's real-time "toggle spindle stop" (0x9E),
// which Grbl only accepts in the Hold state and which it undoes by itself when the job is resumed:
//   M5            -> 0x9E, the spindle stops (the line is ignored if this guard stopped it already)
//   M3 (or M3 S..)-> 0x9E, the spindle that this guard stopped is switched on again, with the speed it had
// (the S word of M3 cannot be applied: the spindle comes back with the speed of the program)

/** Grbl 1.1 real-time command "toggle spindle stop". */
const SPINDLE_STOP = '\x9e';

const SPINDLE_ON = /^M0?3(?:S(?:\d+\.?\d*|\.\d+))?$/;
const SPINDLE_OFF = /^M0?5$/;

/**
 * Reduces a gcode line to its words: comments and blanks removed, upper case.
 *
 * @param {string} line - a gcode line
 * @returns {string} e.g. 'M3S6000' for 'M3 S6000 ; Start the spindle'
 */
function compact(line) {
    return String(line).replace(/;.*$/, '').replace(/\([^)]*\)/g, '').replace(/\s+/g, '').toUpperCase();
}

/**
 * Tells whether a line is a plain spindle command.
 *
 * @param {string} line - a gcode line
 * @returns {?string} 'start' for M3 (optionally with a speed), 'stop' for M5, null for anything else
 */
function spindleCommand(line) {
    const c = compact(line);
    if (SPINDLE_OFF.test(c)) return 'stop';
    if (SPINDLE_ON.test(c)) return 'start';
    return null;
}

/**
 * Tells whether the job state lets gcode lines from the pendant through. Mirrors the client command policy of the
 * CNCjs server (src/server/controllers/utils/client-command-policy.js): idle is open, running is locked, and a paused
 * job is locked except at an M6 tool change once the machine is idle at the pause point (Grbl `Idle`, and every line
 * sent has been acknowledged). A pause for any other reason (operator pause, M0, M1, an error) stays locked.
 *
 * @param {object} s
 * @param {?string} s.workflow - CNCjs workflow state: 'idle', 'running', 'paused'; null = not known yet
 * @param {?string} s.activeState - Grbl state from the status report, e.g. 'Idle', 'Hold'
 * @param {?object} s.sender - the last `sender:status` payload (`holdReason`, `sent`, `received`)
 * @returns {{open: boolean, toolChange: boolean, busy?: boolean, jogging?: boolean, reason: ?string}} open: lines may
 *   go through; toolChange: the job is paused for an M6 tool change; busy: that pause is not at rest yet, so a jog is
 *   held back until it is; jogging: busy because of a jog in progress (Grbl `Jog`), which CNCjs answers by accepting
 *   further jogs, one at a time, and nothing else; reason: why not, as shown to the pendant and in the widget log
 */
function jobLock({ workflow, activeState, sender }) {
    if (workflow === 'idle') return { open: true, toolChange: false, reason: null };
    if (!workflow) return { open: false, toolChange: false, reason: 'the job state is not known yet' };
    if (workflow !== 'paused') return { open: false, toolChange: false, reason: 'a job is ' + workflow };
    const hold = sender && sender.holdReason && sender.holdReason.data;
    if (hold === 'M6') {
        const drained = Number.isFinite(sender.sent) && Number.isFinite(sender.received) && sender.received >= sender.sent;
        if (activeState === 'Idle' && drained) return { open: true, toolChange: true, reason: null };
        // a jog in progress (Grbl `Jog`): CNCjs takes further jogs once the last one is answered, nothing else
        if (activeState === 'Jog' && drained) return { open: false, toolChange: true, busy: true, jogging: true, reason: 'a jog is in progress (only further jogs are sent)' };
        // busy is a passing state: a jog waits until the machine is at rest
        return { open: false, toolChange: true, busy: true, reason: 'a job is paused for a tool change (the machine is still busy)' };
    }
    return { open: false, toolChange: false, reason: 'a job is paused' };
}

/**
 * Says what to do with a gcode line from the pendant.
 *
 * @param {string} line - the gcode line
 * @param {object} ctx
 * @param {boolean} ctx.enabled - the guard is on (config guard.duringJob)
 * @param {?string} ctx.workflow - CNCjs workflow state: 'idle', 'running', 'paused'; null = not known yet
 * @param {?string} ctx.activeState - Grbl state from the status report, e.g. 'Hold'
 * @param {?object} ctx.sender - the last `sender:status` payload (see jobLock)
 * @param {boolean} [ctx.resuming] - the pendant has just resumed the job and CNCjs is still restoring the spindle
 * @param {string} ctx.controllerType - 'Grbl', 'Smoothie' or 'TinyG'
 * @param {boolean} ctx.spindleStopped - the spindle was stopped by this guard and not switched on again
 * @returns {{action: 'pass'}
 *   | {action: 'drop', reason: string, quiet?: boolean}
 *   | {action: 'hold', reason: string}
 *   | {action: 'realtime', byte: string, spindleStopped: boolean, what: string}} what to do: send the line as
 *   it is, drop it (quiet: no complaint to the pendant), or send the real-time byte instead
 */
function decide(line, ctx) {
    if (!ctx.enabled) return { action: 'pass' };
    const lock = jobLock(ctx);
    if (lock.open) return { action: 'pass' };
    const why = lock.reason;
    if (lock.busy && /^\$J=/i.test(line)) return lock.jogging ? { action: 'pass' } : { action: 'hold', reason: why };
    const word = spindleCommand(line);
    if (!word) return { action: 'drop', reason: why };
    if (ctx.controllerType !== 'Grbl') return { action: 'drop', reason: why + ' (spindle control during a job needs Grbl)' };
    if (ctx.activeState !== 'Hold') return { action: 'drop', reason: why + ' (the spindle can only be switched while the machine is in Hold)' };
    if (ctx.resuming) return { action: 'drop', reason: 'the job is being resumed (CNCjs is restoring the spindle)' };
    if (word === 'stop' && ctx.spindleStopped) return { action: 'drop', reason: 'the spindle is stopped already', quiet: true };
    if (word === 'start' && !ctx.spindleStopped) return { action: 'drop', reason: 'the spindle was not stopped from the pendant', quiet: true };
    return { action: 'realtime', byte: SPINDLE_STOP, spindleStopped: word === 'stop', what: word === 'stop' ? 'spindle stop' : 'spindle on' };
}

/**
 * Chooses the CNCjs command for a real-time byte from the pendant, so that the CNCjs workflow follows what the
 * machine does. With a job on, `!` pauses the job (`gcode:pause`: workflow paused, then `!` to Grbl) and `~` resumes
 * it (`gcode:resume`: `~` to Grbl, then workflow resumed); with the plain `feedhold` / `cyclestart` the machine
 * stops and restarts while CNCjs still thinks the job is running, or stays paused after the machine moves again.
 * Without a job (idle or not known) they are the plain commands.
 *
 * @param {string} raw - '!', '~' or '\x18'
 * @param {?string} workflow - CNCjs workflow state: 'idle', 'running', 'paused'; null = not known yet
 * @returns {string} the CNCjs command name
 */
function realtimeCommand(raw, workflow) {
    if (raw === '!') return workflow === 'running' ? 'gcode:pause' : 'feedhold';
    if (raw === '~') return workflow === 'paused' ? 'gcode:resume' : 'cyclestart';
    return 'reset';
}

// How long a spindle switched from here overrides Grbl's accessory report in the status (Grbl reports it every few seconds)
const SPINDLE_HINT_MS = 8000;

module.exports = { SPINDLE_HINT_MS, jobLock, decide, spindleCommand, compact, realtimeCommand, SPINDLE_STOP };
