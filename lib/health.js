'use strict';

// The bridge's health data: counters for /status, the rolling counters (events inside a window), and the ring buffer of
// pendant console lines served at /log.

/**
 * Creates the health data of one bridge run.
 *
 * @param {object} cfg - the configuration
 * @param {function} log - verbose logger (prints only with -v)
 * @returns {{health: object, noteEvent: function, recentCount: function, clearRecent: function, windowMs: function,
 *   pendantLog: {add: function, entries: function, last: function}}}
 */
function createHealth(cfg, log) {
    const health = {
        startedAt: Date.now(),
        pendant: { path: cfg.device.path, fallback: false, connected: false, lastRx: null, lastTx: null, rxLines: 0, txLines: 0,
            reconnects: 0, errors: 0, lastError: null, logLines: 0, garbageLines: 0, strayLines: 0, link: null, info: null,
            powered: null, powerError: null }, // powered: null = unknown or not configured, true / false = switched on / off
        cncjs: { socketConnected: false, portOpen: false, port: cfg.cncjs.port, controllerType: cfg.cncjs.controllerType,
            lastError: null, droppedCommands: 0, workflow: null, jobLock: null, holdReason: null },
        guard: { dropped: 0, spindle: 0, refused: 0, retried: 0, lastAt: null },
        jog: { sent: 0, merged: 0, discarded: 0, stalls: 0, cancels: 0, inFlight: 0, held: false, lastAt: null },
        lastCommand: null
    };

    /** Timestamps of recent events per counter; the lifetime totals live in `health`, these feed the rolling window. */
    const recentEvents = { reconnects: [], errors: [], garbageLines: [], droppedCommands: [] };
    const MAX_RECENT_EVENTS = 1000;

    /**
     * @returns {number} the length of the rolling window in ms (health.windowMs, at least one minute)
     */
    function windowMs() {
        return Math.max(60000, Number(cfg.health && cfg.health.windowMs) || 900000);
    }

    /**
     * Remembers that an event happened now, for the rolling counters in the status report. Old entries are dropped,
     * and so are the oldest ones beyond MAX_RECENT_EVENTS (a flood cannot grow the list without bound).
     *
     * @param {string} kind - a key of recentEvents
     * @returns {void}
     */
    function noteEvent(kind) {
        const list = recentEvents[kind];
        const now = Date.now();
        list.push(now);
        const from = now - windowMs();
        while (list.length && (list[0] < from || list.length > MAX_RECENT_EVENTS)) list.shift();
    }

    /**
     * Counts the events of one kind inside the rolling window.
     *
     * @param {string} kind - a key of recentEvents
     * @returns {number}
     */
    function recentCount(kind) {
        const from = Date.now() - windowMs();
        return recentEvents[kind].filter((t) => t >= from).length;
    }

    /**
     * Forgets the recent events of the given kinds (the totals in `health` stay).
     *
     * @param {...string} kinds - keys of recentEvents
     * @returns {void}
     */
    function clearRecent(...kinds) {
        kinds.forEach((k) => { recentEvents[k].length = 0; });
    }

    const logBuf = [];
    let logSeq = 0;
    const pendantLog = {
        /**
         * Appends a pendant console line to the ring buffer served at GET /log (capped at log.max entries).
         *
         * @param {string} text - the log text, without the leading ';'
         * @returns {void}
         */
        add(text) {
            logBuf.push({ id: ++logSeq, t: Date.now(), text });
            if (logBuf.length > cfg.log.max) logBuf.splice(0, logBuf.length - cfg.log.max);
            health.pendant.logLines = logSeq;
            log('pendant -> log:', text);
        },
        /**
         * @param {number} since - id of the last entry the caller has seen
         * @returns {Array} the entries newer than that
         */
        entries(since) { return logBuf.filter((e) => e.id > since); },
        /** @returns {number} id of the newest entry */
        last() { return logSeq; }
    };

    return { health, noteEvent, recentCount, clearRecent, windowMs, maxRecentEvents: MAX_RECENT_EVENTS, pendantLog };
}

module.exports = createHealth;
