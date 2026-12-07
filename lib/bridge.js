'use strict';

// CNCjs <-> ESP32 pendant bridge: creates the parts and connects them.
//   pendant -> CNCjs : gcode lines (and a few realtime chars) read from the pendant's serial port
//   CNCjs -> pendant : status lines (state, MPos, WPos, feed/spindle) written to the pendant
//   Health/status of both links is exposed as JSON on http://127.0.0.1:8001/status (configurable).
//   Pendant logs can be accessed on http://127.0.0.1:8001/log (configurable)
//
// The parts (commands, job guard, jog governor, status sender, pendant input, pendant link) share one context object,
// `ctx`, and call each other through it when they run, so none of them needs another one at load time.

const createHealth = require('./health');
const createCommands = require('./commands');
const createJobGuard = require('./job-guard');
const createJog = require('./jog');
const createStatusSender = require('./status-sender');
const createPendantInput = require('./pendant-input');
const createPendantLink = require('./pendant-link');
const { startHttp } = require('./http');

/**
 * Starts the bridge: connects to CNCjs, opens the pendant's port and starts the health endpoint.
 * Stops again on SIGINT / SIGTERM.
 *
 * @param {object} opts
 * @param {object} opts.cfg - the configuration (see lib/config.js)
 * @param {object} opts.cli - parsed command line options (the secret comes from here)
 * @param {function} opts.connectToCncjs - connects to the CNCjs socket (index.js)
 * @param {object} opts.pkg - package.json (the version)
 * @returns {object} the context (for tests and tools)
 */
function start({ cfg, cli, connectToCncjs, pkg }) {
    const ctx = { cfg, cli, pkg, shuttingDown: false, store: { controller: { state: {}, settings: {} }, sender: { status: {} },
        lastWco: null } }; // Grbl 1.1 only reports MPos *or* WPos, plus WCO now and then: WPos = MPos - WCO

    /**
     * Logs to the console, but only when -v / verbose is on.
     *
     * @param {...*} args - what to print
     * @returns {void}
     */
    ctx.log = (...args) => cfg.verbose && console.log(...args);

    const h = createHealth(cfg, ctx.log);
    Object.assign(ctx, { health: h.health, noteEvent: h.noteEvent, recentCount: h.recentCount, clearRecent: h.clearRecent,
        windowMs: h.windowMs, maxRecentEvents: h.maxRecentEvents, pendantLog: h.pendantLog });
    const { health, store } = ctx;

    ctx.cmd = createCommands(ctx);
    ctx.jobGuard = createJobGuard(ctx);
    ctx.jog = createJog(ctx);
    ctx.status = createStatusSender(ctx);
    ctx.input = createPendantInput(ctx);
    ctx.link = createPendantLink(ctx);

    // ------------------------------------------------------------ CNCjs side
    const cncOpts = Object.assign({}, cfg.cncjs, { secret: cli.secret, verbose: cfg.trace });
    const socket = connectToCncjs(cncOpts, (err) => {
        if (err) {
            health.cncjs.lastError = err.message;
            console.error(err.message);
        }
    });
    ctx.socket = socket;

    socket.on('connect', () => { health.cncjs.socketConnected = true; });
    socket.on('disconnect', () => {
        health.cncjs.socketConnected = false;
        health.cncjs.portOpen = false;
        ctx.jog.resetJogs();
        ctx.jobGuard.setWorkflow(null);
    });
    socket.on('serialport:read', ctx.jog.onControllerLine);
    socket.on('serialport:open', () => {
        if (!health.cncjs.portOpen) { store.lastWco = null; ctx.jog.resetJogs(); } // a keepalive confirmation must not discard the work offset
        health.cncjs.portOpen = true;
        health.cncjs.lastError = null;
    });
    socket.on('serialport:close', () => { health.cncjs.portOpen = false; ctx.jog.resetJogs(); ctx.jobGuard.setWorkflow(null); });
    socket.on('workflow:state', (state) => ctx.jobGuard.setWorkflow(typeof state === 'string' ? state : null));

    ['Grbl', 'Smoothie', 'TinyG'].forEach((type) => {
        let dumped = false;
        socket.on(type + ':state', (state) => {
            store.controller.state = state || {};
            ctx.jobGuard.onControllerState();
            const wco = state && state.status && state.status.wco;
            if (wco) store.lastWco = wco;
            ctx.status.sendStatus(false); // forward changes right away (rate limited by status.minGapMs)
            if (cfg.verbose && !dumped) { dumped = true; console.log(type + ':state sample', JSON.stringify(state)); }
        });
        socket.on(type + ':settings', (settings) => { store.controller.settings = settings || {}; });
    });

    socket.on('sender:status', (data) => ctx.jobGuard.onSenderStatus(data));

    // ------------------------------------------------------------ health endpoint
    const httpServer = startHttp(ctx);

    // ------------------------------------------------------------ lifecycle
    /**
     * Stops timers and closes the CNCjs socket, the pendant port and the HTTP server, then exits.
     * Called on SIGINT / SIGTERM.
     *
     * @returns {void}
     */
    function shutdown() {
        if (ctx.shuttingDown) return;
        ctx.shuttingDown = true;
        ctx.status.dispose();
        ctx.jog.dispose();
        ctx.link.dispose();
        socket.close();
        if (httpServer) httpServer.close();
        ctx.link.close();
        setTimeout(() => process.exit(0), 300);
    }
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    ctx.link.open();
    return ctx;
}

module.exports = { start };
