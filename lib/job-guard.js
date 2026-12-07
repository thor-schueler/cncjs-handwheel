'use strict';

// Keeps gcode from the pendant out of a running or paused job (see lib/guard.js for the decisions): the CNCjs workflow
// state, the sender state (why a job is paused), the Grbl state needed for the spindle stop and for the tool change
// pause, and what is done with a line that is not let through.

const guard = require('./guard');

// How long spindle toggles are held back after the pendant resumed a job (CNCjs waits for the spindle to spin up)
const RESUME_GUARD_MS = 30000;

/**
 * Creates the job guard.
 *
 * @param {object} ctx - the bridge context
 * @returns {{setWorkflow: function, workflow: function, activeState: function, jobGuarded: function, jobBusy: function, jobJogging: function, jobToolChange: function,
 *   onControllerState: function, decide: function, apply: function}}
 */
module.exports = function createJobGuard(ctx) {
    const { cfg, health, store, log } = ctx;
    // CNCjs workflow state ('idle', 'running', 'paused'); null until CNCjs has told us.
    let workflowState = null;
    let spindleStopped = false; // the spindle was stopped with 0x9E from here and not switched on again
    let lastGuardNote = 0;
    let lastRefusalNote = 0;
    let lockKind = 'open'; // the job lock as of the last refresh(): 'open', 'busy' (tool change, not at rest) or 'locked'
    let resumingUntil = 0; // the pendant resumed a job: until then CNCjs may be restoring the spindle (see noteResume)
    let resumingTimer = null;

    /**
     * @returns {?object} the last `sender:status` payload from CNCjs (`holdReason`, `sent`, `received`), if any
     */
    const senderStatus = () => (store.sender && store.sender.status) || null;

    /**
     * Records the CNCjs workflow state. When a job starts, a jog that is being held back is thrown away: it must
     * not be released into the job.
     *
     * @param {?string} state - 'idle', 'running', 'paused' or null (not known)
     * @returns {void}
     */
    function setWorkflow(state) {
        if (state === workflowState) return;
        log('workflow state:', workflowState, '->', state);
        workflowState = state;
        health.cncjs.workflow = state;
        // the reason of an earlier pause must not outlive it: the server sends the new one with the next sender status
        const sender = senderStatus();
        if (state === 'running' && sender) sender.holdReason = null;
        if (state !== 'paused') endResuming();
        if (state === 'idle') { if (spindleStopped) ctx.status.clearSpindle(); spindleStopped = false; }
        refresh();
    }

    /**
     * Works out whether gcode from the pendant may go to the machine right now (see guard.jobLock).
     *
     * @returns {{open: boolean, toolChange: boolean, reason: ?string}}
     */
    function lock() {
        return guard.jobLock({ workflow: workflowState, activeState: activeState(), sender: senderStatus() });
    }

    /**
     * To be called whenever something the lock depends on changes (workflow, controller or sender state). Records the
     * lock for `/status`, and when it closes a jog that is being held back is thrown away: it must not be released into
     * the job.
     *
     * @returns {void}
     */
    function refresh() {
        const l = lock();
        const sender = senderStatus();
        const hold = sender && sender.holdReason;
        health.cncjs.holdReason = (hold && hold.data) || null;
        health.cncjs.jobLock = l.open ? (l.toolChange ? 'open (tool change)' : 'open') : (l.jogging ? 'jogging (tool change)' : (l.busy ? 'busy (tool change)' : 'locked'));
        const kind = l.open ? 'open' : (l.busy ? 'busy' : 'locked');
        if (kind === lockKind) return;
        lockKind = kind;
        log('job lock:', l.open ? (l.toolChange ? 'open, paused for a tool change' : 'open') : 'closed (' + l.reason + ')');
        if (kind === 'locked') ctx.jog.discardHeldJog();
    }

    /**
     * To be called when a sender status arrives from CNCjs.
     *
     * @param {?object} data - the `sender:status` payload
     * @returns {void}
     */
    function onSenderStatus(data) {
        if (store.sender) store.sender.status = data || {};
        refresh();
    }

    /**
     * Notes that the pendant resumed a paused job (`~`). With the spindle stopped by the toggle CNCjs switches it on
     * again, waits for the spin-up and only then releases the job; a toggle sent from here in that time would stop the
     * spindle again. Spindle toggles are held back until the job runs again, the machine leaves Hold or 30 s have passed.
     *
     * @returns {void}
     */
    function noteResume() {
        resumingUntil = Date.now() + RESUME_GUARD_MS;
        clearTimeout(resumingTimer);
        resumingTimer = setTimeout(endResuming, RESUME_GUARD_MS);
        if (resumingTimer.unref) resumingTimer.unref();
    }

    /**
     * Ends the hold-back of spindle toggles after a resume.
     *
     * @returns {void}
     */
    function endResuming() {
        resumingUntil = 0;
        clearTimeout(resumingTimer);
        resumingTimer = null;
    }

    /**
     * @returns {?string} the Grbl state from the last status report, e.g. 'Hold', 'Run', 'Idle'
     */
    function activeState() {
        const st = store.controller.state && store.controller.state.status;
        return (st && st.activeState) || null;
    }

    /**
     * Tells whether the guard keeps gcode from the pendant out of the machine right now.
     *
     * @returns {boolean}
     */
    const jobGuarded = () => cfg.guard.duringJob !== false && !lock().open;

    /**
     * Tells whether a jog has to wait: the job is paused for a tool change and the machine is not at rest yet (CNCjs
     * refuses lines until Grbl is Idle again, and a jog in progress is not Idle).
     *
     * @returns {boolean}
     */
    const jobBusy = () => cfg.guard.duringJob !== false && !!lock().busy;

    /**
     * Tells whether a jog may go out although the job lock is not open: the job is paused for a tool change and a jog is in
     * progress, which CNCjs answers by taking further jogs (one unanswered at a time).
     *
     * @returns {boolean}
     */
    const jobJogging = () => cfg.guard.duringJob !== false && !!lock().jogging;

    /**
     * Tells whether the job is paused for a tool change (open, busy or jogging): CNCjs accepts only one unanswered jog
     * line there, so the jog governor may have one in flight.
     *
     * @returns {boolean}
     */
    const jobToolChange = () => cfg.guard.duringJob !== false && !!lock().toolChange;

    /**
     * To be called when a controller state report arrives: Grbl switches the spindle back on when the hold ends.
     *
     * @returns {void}
     */
    function onControllerState() {
        if (activeState() !== 'Hold') { if (spindleStopped) ctx.status.clearSpindle(); spindleStopped = false; endResuming(); }
        refresh();
        ctx.jog.release(); // a jog waiting for the machine to be at rest
    }

    /**
     * Decides what to do with a gcode line from the pendant.
     *
     * @param {string} line - the gcode line
     * @returns {object} the decision from guard.decide(); `pass` when the controller is not reachable (the normal
     *   path then answers with ERR:CNCJS_NOT_READY)
     */
    function decide(line) {
        return !ctx.cmd.cncReady() ? { action: 'pass' } : guard.decide(line, { enabled: cfg.guard.duringJob !== false,
            workflow: workflowState, activeState: activeState(), sender: senderStatus(), resuming: Date.now() < resumingUntil,
            controllerType: cfg.cncjs.controllerType, spindleStopped });
    }

    /**
     * Applies the decision of the job guard to a gcode line: drops it (told to the pendant and the widget log, at most
     * once a second) or sends the real-time byte in its place. The byte is sent with `echo: false`: the CNCjs
     * Console would show it as a stray character, and a real-time byte has no reply.
     *
     * @param {string} line - the gcode line from the pendant
     * @param {object} d - the decision from guard.decide()
     * @returns {boolean} true if something was sent to the machine
     */
    function apply(line, d) {
        if (d.action === 'realtime') {
            if (!ctx.cmd.cncReady() || !ctx.socket.emit('write', cfg.cncjs.port, d.byte, { echo: false })) {
                ctx.cmd.noteDropped('write', [d.what]);
                ctx.link.send('ERR:CNCJS_NOT_READY');
                ctx.status.queueStatus();
                return false;
            }
            spindleStopped = d.spindleStopped;
            // tell the pendant now: Grbl's own accessory report can be seconds behind (a stop stays in force until the hold ends)
            if (d.spindleStopped) ctx.status.noteSpindle(false); else ctx.status.noteSpindle(true, guard.SPINDLE_HINT_MS);
            health.guard.spindle++;
            health.lastCommand = { at: Date.now(), name: 'write', args: [d.what] };
            log('pendant ->', d.what, '(real-time 0x9E) instead of', JSON.stringify(line));
            ctx.cmd.answerCommand();
            return true;
        }
        if (!d.quiet) {
            health.guard.dropped++;
            health.guard.lastAt = Date.now();
        }
        const now = Date.now();
        if (!d.quiet && now - lastGuardNote >= 1000) {
            lastGuardNote = now;
            const text = line.replace(/[\x00-\x1f\x7f]/g, '');
            console.warn('Dropped pendant gcode (' + d.reason + '): ' + text + ' [' + health.guard.dropped + ' dropped so far]');
            ctx.pendantLog.add('[' + d.reason + ', not sent] ' + text);
            ctx.link.send('ERR:JOB_ACTIVE');
            ctx.status.queueStatus();
        } else {
            log('pendant -> dropped', JSON.stringify(line), '(' + d.reason + ')');
        }
        return false;
    }

    /**
     * Counts a jog that CNCjs refused and the bridge sends again (at a tool change pause that is normal when a jog is
     * answered a moment too late): neither the pendant nor the widget log hear of it.
     *
     * @returns {void}
     */
    function noteRetried() {
        health.guard.retried++;
    }

    /**
     * Reads the reason out of the error CNCjs answered with. CNCjs answers `new Error(message)`, which socket.io sends as
     * an empty object, so usually there is no text and the line says only that it was refused.
     *
     * @param {*} err - the error from the acknowledgement
     * @returns {string} the reason without CNCjs' "Refused command ...: " prefix, or '' if there is none
     */
    function refusalText(err) {
        const text = typeof err === 'string' ? err : (err && typeof err.message === 'string' ? err.message : '');
        return text.replace(/^Refused [^:]*: /, '');
    }

    /**
     * Handles the answer CNCjs gives when it refuses a gcode line from the pendant (its own job guard, which can see
     * a moment the bridge has not heard of yet): the pendant gets `ERR:JOB_ACTIVE`, the widget log the message.
     *
     * @param {string} line - the gcode line that was refused
     * @param {*} err - the error from the acknowledgement of the `command` request
     * @returns {void}
     */
    function onRefused(line, err) {
        const text = line.replace(/[\x00-\x1f\x7f]/g, '');
        health.guard.refused++;
        health.guard.lastAt = Date.now();
        const why = refusalText(err);
        const now = Date.now();
        if (now - lastRefusalNote < 1000) { log('pendant -> refused by CNCjs', JSON.stringify(text), why ? '(' + why + ')' : ''); return; }
        lastRefusalNote = now;
        console.warn('CNCjs refused the pendant gcode: ' + text + (why ? ' (' + why + ')' : '') + ' [' + health.guard.refused + ' refused so far]');
        ctx.pendantLog.add('[CNCjs refused it' + (why ? ': ' + why : '') + '] ' + text);
        ctx.link.send('ERR:JOB_ACTIVE');
        ctx.status.queueStatus();
    }

    return { setWorkflow, workflow: () => workflowState, activeState, jobGuarded, jobBusy, jobJogging, jobToolChange, lock, onControllerState, onSenderStatus,
        noteResume, onRefused, noteRetried, decide, apply };
};
