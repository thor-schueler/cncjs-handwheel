'use strict';

// Commands from the pendant to the CNC controller through CNCjs.

/**
 * Creates the command sender.
 *
 * @param {object} ctx - the bridge context (config, health, socket and the other modules, which are looked up when used)
 * @returns {{cncReady: function, noteDropped: function, sendCommand: function, answerCommand: function}}
 */
module.exports = function createCommands(ctx) {
    const { cfg, health, log } = ctx;
    const fmtArgs = (args) => args.filter((a) => typeof a !== 'function').map((a) => (a !== null && typeof a === 'object' ? JSON.stringify(a) : a));
    let lastDropWarn = 0;
    let lastPoll = 0;

    /**
     * Tells whether commands can currently reach the CNC controller
     * (CNCjs socket connected and the CNC port open).
     *
     * @returns {boolean}
     */
    const cncReady = () => ctx.socket.connected && health.cncjs.portOpen;

    /**
     * Records and reports a command that could not be sent (at most one console line per second).
     *
     * @param {string} name - the CNCjs command that was dropped
     * @param {Array} args - its arguments
     * @returns {void}
     */
    function noteDropped(name, args) {
        health.cncjs.droppedCommands++;
        ctx.noteEvent('droppedCommands');
        const now = Date.now();
        if (now - lastDropWarn < 1000) return;
        lastDropWarn = now;
        console.warn('Dropped pendant command (' + [name].concat(fmtArgs(args)).join(' ') + '): ' +
            (ctx.socket.connected ? 'the CNC port is not open' : 'not connected to CNCjs') +
            ' [' + health.cncjs.droppedCommands + ' dropped so far]');
    }

    /**
     * Sends a command to the CNC controller through CNCjs and answers the pendant with a status line.
     * If CNCjs or the CNC port is not ready the command is dropped and the pendant gets
     * `ERR:CNCJS_NOT_READY` plus a status line.
     *
     * @param {string} name - CNCjs command, e.g. 'gcode', 'feedhold', 'cyclestart', 'reset'
     * @param {...*} args - command arguments, e.g. the gcode line
     * @returns {boolean} true if the command was sent
     */
    function sendCommand(name, ...args) {
        if (!cncReady()) {
            noteDropped(name, args);
            ctx.link.send('ERR:CNCJS_NOT_READY');
            ctx.status.queueStatus();
            return false;
        }
        health.lastCommand = { at: Date.now(), name, args };
        log('pendant ->', name, ...fmtArgs(args));
        if (!ctx.socket.emit('command', cfg.cncjs.port, name, ...args)) {
            noteDropped(name, args);
            return false;
        }
        answerCommand();
        return true;
    }

    // Every command from the pendant is answered with a status line right away. The position in it is
    // what CNCjs knew at that moment; a fresh report is requested so the real position follows within
    // a few tens of ms (forwarded by the :state handler).
    /**
     * Answers a command from the pendant with a status line (within status.minGapMs, so a burst of
     * commands does not flood the pendant), and asks the controller for a fresh status report (at most
     * once per status.minGapMs) so the new position follows shortly after.
     *
     * @returns {void}
     */
    function answerCommand() {
        ctx.status.queueStatus();
        const now = Date.now();
        if (cfg.status.pollAfterCommand && now - lastPoll >= Math.max(50, cfg.status.minGapMs)) {
            lastPoll = now;
            ctx.socket.emit('command', cfg.cncjs.port, 'statusreport');
        }
    }

    return { cncReady, noteDropped, sendCommand, answerCommand };
};
