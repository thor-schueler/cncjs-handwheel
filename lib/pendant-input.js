'use strict';

// pendant -> CNCjs
// Everything from the pendant is LINE based (newline terminated) and must be printable ASCII.
// Lines that contain anything else are dropped (an ESP32 that is booting or running at the wrong
// baud rate spews binary garbage, which must never reach the CNC).
//   "!"  feed hold    "~"  cycle start    "^X" (0x18)  soft reset    "?"  status request
//   each as a line of its own, e.g. "!\n". Reset is rate limited.
//   ";..."  pendant console log entry (any text, ANSI colours stripped): kept in a ring buffer for the
//           widget (GET /log), never sent to CNCjs; with -v it is printed as "pendant log: ..."
//   lines dropped as non-text are reported with -v (escaped, at most one per second)
//   everything after a ";" that is not at the start of the line is a comment and is not sent ("\x18; Reset")
//   "$X" is sent as CNCjs's unlock command (a gcode line would be dropped in Alarm)
//   PING -> PONG,  STATUS? -> immediate status line
//   anything that looks like gcode (or a Grbl $ command) -> gcode; any other text is kept out of the machine
//   (device.strictGcode, on by default) and shown in the widget log as "[not gcode, not sent] ..."
// After the pendant port opens, input is ignored for device.settleMs so the boot output of an
// ESP32 that was reset by the open is discarded.

const guard = require('./guard');
const { PRINTABLE, REALTIME, ANSI, looksLikeGcode, toJog, parsePendantReport } = require('./protocol');

/**
 * Creates the pendant input handler.
 *
 * @param {object} ctx - the bridge context
 * @returns {{onPendantData: function, onPendantLine: function, clearBuffer: function, ignoreFor: function}}
 */
module.exports = function createPendantInput(ctx) {
    const { cfg, health, log } = ctx;
    let rxBuf = '';
    let skipLine = false;
    let ignoreUntil = 0;
    let lastReset = 0;
    let lastDropLog = 0;

    /**
     * Handler for raw bytes from the pendant's serial port. Splits the stream into lines, drops overlong
     * lines, and ignores everything during the settle time after the port was opened.
     *
     * @param {Buffer} buf - chunk read from the serial port
     * @returns {void}
     */
    function onPendantData(buf) {
        const now = Date.now();
        if (health.pendant.powered === false) { // switched off: whatever the adapter's RX line picks up is noise
            rxBuf = '';
            skipLine = false;
            return;
        }
        health.pendant.lastRx = now;
        if (now < ignoreUntil) {
            rxBuf = '';
            skipLine = false;
            return;
        }
        const text = buf.toString('binary');
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === '\n' || ch === '\r') {
                const line = rxBuf.trim();
                const drop = skipLine;
                rxBuf = '';
                skipLine = false;
                if (drop) { health.pendant.garbageLines++; ctx.noteEvent('garbageLines'); }
                else if (line) onPendantLine(line);
            } else if (rxBuf.length < 256) {
                rxBuf += ch;
            } else {
                skipLine = true; // overlong line: drop it up to the next newline
            }
        }
    }

    /**
     * Forgets a partly received line.
     *
     * @returns {void}
     */
    function clearBuffer() {
        rxBuf = '';
        skipLine = false;
    }

    /**
     * Ignores the pendant's input for the given time (its boot output after the port was opened or it was switched on).
     *
     * @param {number} ms - how long
     * @returns {void}
     */
    function ignoreFor(ms) {
        ignoreUntil = Date.now() + ms;
    }

    /**
     * Counts a rejected (non-text) pendant line and, with -v, reports it escaped (at most once a second).
     *
     * @param {string} raw - the rejected line as received (binary string)
     * @returns {void}
     */
    function dropLine(raw) {
        health.pendant.garbageLines++;
        ctx.noteEvent('garbageLines');
        const now = Date.now();
        if (cfg.verbose && now - lastDropLog > 1000) {
            lastDropLog = now;
            console.log('pendant: dropped non-text line', JSON.stringify(raw.slice(0, 60)));
        }
    }

    /**
     * Handles one complete line from the pendant: realtime commands (! ~ ^X ?), console log entries
     * (; ...), PING / STATUS?, and otherwise gcode (jogs are translated to $J= for Grbl).
     *
     * @param {string} raw - the line without the line terminator (binary string)
     * @returns {void}
     */
    function onPendantLine(raw) {
        health.pendant.rxLines++;
        // As in gcode, everything after a ";" is a comment: the firmware writes e.g. "\x18; Reset the machine". Only the
        // part before it is the command. (A line that starts with ";" is a log entry, handled below.)
        const semi = raw.indexOf(';');
        if (semi > 0) {
            const head = raw.slice(0, semi).trim();
            if (head) {
                log('pendant -> comment ignored:', raw.slice(semi + 1).trim());
                raw = head;
            }
        }
        if (raw === '?') return ctx.status.sendStatus(true);
        // Grbl jog cancel: the raw byte 0x85 (also accepted as UTF-8, C2 85), or the text alias JOGCANCEL
        if (raw === '\x85' || raw === '\xc2\x85' || raw.toUpperCase() === 'JOGCANCEL') return ctx.jog.cancelJog();
        if (REALTIME[raw]) {
            if (raw === '\x18') {
                const now = Date.now();
                if (now - lastReset < 2000) return;
                lastReset = now;
            }
            // stop means stop: jogs still held back must not fire after a feed hold or a reset
            if (raw === '!' || raw === '\x18') ctx.jog.discardHeldJog();
            if (raw === '\x18') ctx.jog.state.inFlight = 0; // a soft reset flushes everything Grbl had not answered yet
            // with a job on, ! and ~ pause and resume the job, so that the CNCjs workflow follows the machine
            const name = guard.realtimeCommand(raw, ctx.jobGuard.workflow());
            const sent = ctx.cmd.sendCommand(name);
            // CNCjs restores a spindle stopped during the pause before it lets the job go on; no spindle toggle meanwhile
            if (sent && name === 'gcode:resume') ctx.jobGuard.noteResume();
            return sent;
        }
        // decode as UTF-8, drop ANSI colour codes, tabs -> spaces
        let line = Buffer.from(raw, 'binary').toString('utf8').replace(ANSI, '').replace(/\t/g, ' ').trim();
        if (!line) return;
        if (line[0] === ';') {
            // console log entry from the pendant: any text is fine, it is never sent to the controller
            ctx.pendantLog.add(line.replace(/^;\s?/, '').replace(/[\x00-\x1f\x7f]/g, ''));
            return;
        }
        if (!PRINTABLE.test(line)) {
            dropLine(raw);
            return;
        }
        const report = parsePendantReport(line, Date.now());
        if (report) { health.pendant.info = report; return; }
        const upper = line.toUpperCase();
        if (upper === 'PING') return ctx.link.send('PONG');
        if (upper === 'STATUS?') return ctx.status.sendStatus(true);
        if (cfg.device.strictGcode !== false && !looksLikeGcode(line)) {
            // Not gcode: most likely a log line that lost its ";" or a piece of one. Never hand it to the controller.
            health.pendant.garbageLines++;
            ctx.noteEvent('garbageLines');
            health.pendant.strayLines = (health.pendant.strayLines || 0) + 1;
            ctx.pendantLog.add('[not gcode, not sent] ' + line.replace(/[\x00-\x1f\x7f]/g, ''));
            return;
        }
        if (cfg.jog.translate && cfg.cncjs.controllerType === 'Grbl') {
            line = toJog(line);
        }
        ctx.jog.sendGcodeLine(line);
    }

    return { onPendantData, onPendantLine, clearBuffer, ignoreFor };
};
