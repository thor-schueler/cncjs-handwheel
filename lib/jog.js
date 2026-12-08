'use strict';

// The jog governor.
// CNCjs hands every gcode line it is given to Grbl without waiting for the previous one to be
// answered. Grbl only has a 128 byte serial buffer (about 6 jog lines), and stops reading it while its
// planner is full, so a fast wheel makes it lose characters: jogs vanish or turn into garbage.
// The bridge therefore counts the lines it has handed to CNCjs minus the ok / error replies it sees,
// and while jog.maxInFlight is reached it merges further jogs (same axis, feed and relative mode;
// opposite directions cancel out) into one pending jog that is sent as soon as a reply frees a slot.

const { parseJog, fmtDist } = require('./protocol');
const guard = require('./guard');

const CANCEL_SETTLE_DEFAULT_MS = 40;

/**
 * Creates the jog governor. Its timer starts at once; call dispose() to stop it.
 *
 * @param {object} ctx - the bridge context
 * @returns {{state: object, sendGcodeLine: function, cancelJog: function, discardHeldJog: function,
 *   resetJogs: function, onControllerLine: function, release: function, dispose: function}}
 */
module.exports = function createJog(ctx) {
    const { cfg, health, log } = ctx;
    const jog = { inFlight: 0, lastAck: 0, pending: null };
    let cancelTimer = null;
    let retryAt = 0;              // after a refusal by CNCjs: no jog goes out before this time
    let refusals = { since: 0, last: 0 }; // the current run of refused jogs (see onRefused)

    /**
     * CNCjs refused a gcode line (its own job guard): it will never be answered with ok, so it no longer counts as
     * unanswered. A jog at a tool change pause is held and sent again; any other refusal is told to the pendant.
     *
     * @param {string} line - the gcode line
     * @param {*} err - the error from the acknowledgement
     * @returns {void}
     */
    function onRefused(line, err) {
        if (jog.inFlight > 0) jog.inFlight--;
        health.jog.inFlight = jog.inFlight;
        // At a tool change pause CNCjs takes one unanswered jog at a time; a jog that arrives a moment before the answer to
        // the last one is refused. It is not lost: it joins the pending jog and goes out a little later, and nobody is told.
        // A run of refusals longer than 3 s is a real refusal.
        const now = Date.now();
        if (now - refusals.last > 1000) refusals.since = now;
        refusals.last = now;
        const j = parseJog(line);
        if (j && now - refusals.since <= 3000 && ctx.jobGuard.jobToolChange()) {
            retryAt = now + 100;
            mergeJog(j);
            health.jog.held = !!jog.pending;
            ctx.jobGuard.noteRetried();
            return;
        }
        ctx.jobGuard.onRefused(line, err);
    }

    /**
     * Sends a gcode line to CNCjs and counts it as unanswered (when the jog governor is on). Jogs ($J=)
     * carry `{echo: false}` as context when jog.echo is off.
     *
     * @param {string} line - the gcode line
     * @returns {boolean} true if the line was sent
     */
    function writeGcode(line) {
        const sendCommand = ctx.cmd.sendCommand;
        const quiet = !cfg.jog.echo && /^\$J=/.test(line);
        // "$X" as a gcode line would be dropped by CNCjs while the machine is in Alarm (its feeder refuses to send in Alarm
        // mode); the "unlock" command writes it straight to the port, which is what the Unlock button does.
        // CNCjs answers a refusal (its own job guard) through the acknowledgement; the context object before it keeps the
        // callback from being taken for one
        const refused = (err) => { if (err) onRefused(line, err); };
        const sent = /^\$X$/i.test(line) ? sendCommand('unlock')
            : sendCommand('gcode', line, quiet ? { echo: false } : {}, refused);
        if (!sent) return false;
        // an M3 or M5 that goes through: the status says so at once, Grbl's accessory report comes seconds later
        const spindle = guard.spindleCommand(line);
        if (spindle) ctx.status.noteSpindle(spindle === 'start', guard.SPINDLE_HINT_MS);
        if (cfg.jog.maxInFlight > 0) {
            if (jog.inFlight === 0) jog.lastAck = Date.now();
            jog.inFlight++;
            health.jog.inFlight = jog.inFlight;
        }
        health.jog.sent++;
        return true;
    }

    /**
     * Sends a gcode line from the pendant: jogs go through the governor, everything else goes straight
     * out (after any held back jog, to keep the order).
     *
     * @param {string} line - the gcode line
     * @returns {boolean} true if the line was sent or held back
     */
    function sendGcodeLine(line) {
        const d = ctx.jobGuard.decide(line);
        if (d.action === 'hold') {
            // a tool change pause that is not at rest yet: the jog waits (turns of the wheel add up) and goes out when it is
            const j = cfg.jog.maxInFlight > 0 ? parseJog(line) : null;
            if (j) return queueJog(j);
            return ctx.jobGuard.apply(line, { action: 'drop', reason: d.reason });
        }
        if (d.action !== 'pass') return ctx.jobGuard.apply(line, d);
        const j = cfg.jog.maxInFlight > 0 ? parseJog(line) : null;
        if (j) return queueJog(j);
        flushJog(true);
        return writeGcode(line);
    }

    /**
     * Adds a jog to the pending one (see mergeJog) and sends it if there is room.
     *
     * @param {object} j - jog from parseJog()
     * @returns {boolean} true
     */
    function queueJog(j) {
        health.jog.lastAt = Date.now(); // the wheel is being turned (the widget shows "Jog" for a moment)
        mergeJog(j);
        flushJog(false);
        health.jog.held = !!jog.pending;
        return true;
    }

    /**
     * Adds a jog to the pending one (same axis, feed and mode: distances add up, opposite jogs cancel; anything else
     * replaces it).
     *
     * @param {object} j - jog from parseJog()
     * @returns {void}
     */
    function mergeJog(j) {
        const p = jog.pending;
        if (p && p.prefix === j.prefix && p.axis === j.axis && p.feed === j.feed) {
            p.dist += j.dist;
            p.raw = null;
            health.jog.merged++;
            if (Math.abs(p.dist) < 1e-9) jog.pending = null;
        } else {
            if (p) health.jog.discarded++;
            jog.pending = j;
        }
    }

    /**
     * Sends the pending jog if the limit allows (or when forced).
     *
     * @param {boolean} force - send even if jog.maxInFlight is reached
     * @returns {void}
     */
    function flushJog(force) {
        const p = jog.pending;
        if (!p) return;
        if (ctx.jobGuard.jobGuarded() && !ctx.jobGuard.jobJogging()) {
            if (!ctx.jobGuard.jobBusy()) discardHeldJog();
            return; // busy: wait for the machine to be at rest (or for a jog in progress, which takes further jogs)
        }
        // CNCjs takes one unanswered line at a time at a tool change pause
        const limit = ctx.jobGuard.jobToolChange() ? Math.min(1, cfg.jog.maxInFlight) : cfg.jog.maxInFlight;
        if (!force && (cancelTimer || Date.now() < retryAt || jog.inFlight >= limit)) return;
        jog.pending = null;
        health.jog.held = false;
        writeGcode(p.raw || '$J=' + p.prefix + p.axis + fmtDist(p.dist) + 'F' + p.feed);
    }

    /**
     * Sends the jog that is waiting, if it may go now (called when the machine's state changes).
     *
     * @returns {void}
     */
    function release() {
        flushJog(false);
        health.jog.held = !!jog.pending;
    }

    /**
     * Cancels the jog in progress (pendant line 0x85 or JOGCANCEL). Three steps, in this order:
     * 1. the jog held back by the governor is discarded;
     * 2. `feeder:stop` empties the CNCjs feeder queue right away, so no further jog line leaves for Grbl
     *    (a Grbl jog cancel only flushes Grbl's planner, jogs still queued in CNCjs would continue). Not while a job is
     *    running or paused (or its state is not known): the CNCjs feeder then carries the tool change sequence of an M6
     *    pause (spindle stop, the move, the wait at its M0, the move back, the spindle restart), and `feeder:stop` would
     *    throw the rest of it away. The bridge's own jogs are never queued in the feeder there (one is in flight at most),
     *    so `jogCancel` alone is enough;
     * 3. after jog.cancelSettleMs the `jogCancel` command (0x85) is sent. Grbl handles 0x85 the moment it
     *    arrives, ahead of lines still unparsed in its serial buffer, so the short wait lets those lines
     *    be parsed first; otherwise a long jog sent just before the cancel could start after it.
     * Jogs from the pendant that arrive during the wait are held and released after the cancel.
     * Lines CNCjs had already written to Grbl may still run (at most jog.maxInFlight short jogs).
     *
     * @returns {boolean} true if the cancel was started
     */
    function cancelJog() {
        health.jog.cancels++;
        if (cfg.cncjs.controllerType !== 'Grbl') {
            log('pendant -> jog cancel ignored: only supported for Grbl');
            return false;
        }
        discardHeldJog();
        if (ctx.jobGuard.workflow() === 'idle') {
            if (!ctx.cmd.sendCommand('feeder:stop')) return false;
            jog.inFlight = 0; // lines removed from the feeder will never be answered
            health.jog.inFlight = 0;
        } else if (!ctx.cmd.cncReady()) {
            return false;
        }
        clearTimeout(cancelTimer);
        cancelTimer = setTimeout(() => {
            cancelTimer = null;
            ctx.cmd.sendCommand('jogCancel');
            flushJog(false);
        }, Number(cfg.jog.cancelSettleMs !== undefined ? cfg.jog.cancelSettleMs : CANCEL_SETTLE_DEFAULT_MS));
        return true;
    }

    /**
     * Throws away a jog that is being held back (after a feed hold or reset).
     *
     * @returns {void}
     */
    function discardHeldJog() {
        if (jog.pending) health.jog.discarded++;
        jog.pending = null;
        health.jog.held = false;
    }

    /**
     * Forgets all jog accounting (CNCjs connection or CNC port changed): nothing stale is replayed.
     *
     * @returns {void}
     */
    function resetJogs() {
        jog.inFlight = 0;
        jog.pending = null;
        health.jog.inFlight = 0;
        health.jog.held = false;
    }

    /**
     * Handles a line CNCjs read from the controller: every ok / error reply frees a slot and may release
     * the held jog.
     *
     * @param {*} data - the line (string) as emitted by CNCjs
     * @returns {void}
     */
    function onControllerLine(data) {
        const line = String(data === null || data === undefined ? '' : data).trim();
        if (line !== 'ok' && line.slice(0, 6).toLowerCase() !== 'error:') return;
        if (jog.inFlight > 0) jog.inFlight--;
        health.jog.inFlight = jog.inFlight;
        jog.lastAck = Date.now();
        flushJog(false);
        health.jog.held = !!jog.pending;
    }

    // Lines the controller never answers (lost in transit) would keep the counter up for good.
    const jogTimer = setInterval(() => {
        if (jog.inFlight > 0 && Date.now() - jog.lastAck > cfg.jog.stallMs) {
            health.jog.stalls++;
            console.warn('Controller did not acknowledge ' + jog.inFlight + ' gcode line(s) for ' + cfg.jog.stallMs +
                ' ms: they may have been lost. [' + health.jog.stalls + ' stall(s) so far]');
            jog.inFlight = 0;
            health.jog.inFlight = 0;
        }
        flushJog(false);
    }, 250);

    /**
     * Stops the timers.
     *
     * @returns {void}
     */
    function dispose() {
        clearInterval(jogTimer);
        clearTimeout(cancelTimer);
    }

    return { state: jog, sendGcodeLine, cancelJog, discardHeldJog, resetJogs, onControllerLine, release, dispose };
};
