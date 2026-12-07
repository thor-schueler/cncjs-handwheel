'use strict';

// Configuration: the defaults, and how they are combined with ~/.cncrc, the config file and the command line.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_CONFIG_FILE = path.join(os.homedir(), '.cncjs-handwheel.config');

const DEFAULTS = {
    cncjs: {
        port: null,                // CNC controller port AS KNOWN TO CNCjs (e.g. /dev/ttyUSB0), NOT the pendant
        baudrate: 115200,
        controllerType: 'Grbl',    // Grbl | Smoothie (TinyG: state is not mapped yet)
        socketAddress: 'localhost',
        socketPort: 8000,
        accessTokenLifetime: '30d',
        retryInterval: 5000,       // ms before a failed or lost port open is retried (0 = never)
        openTimeout: 5000,         // ms to wait for CNCjs to answer an open request
        maxOpenTries: 3,           // unanswered open requests before the connection to CNCjs is rebuilt
        keepaliveMs: 30000,        // repeat the open request this often to verify the attachment (0 = off)
        reopenOnClose: true        // reopen the CNC port when it gets closed (e.g. from the CNCjs UI)
    },
    device: {
        // The pendant's serial port, e.g. /dev/ttyACM0 or /dev/rfcomm0. A list in order of preference works too, e.g.
        // ["/dev/pendant", "/dev/rfcomm0"]: USB when it is plugged in, Bluetooth otherwise. On the command line separate
        // them with commas.
        path: '/dev/pendant',
        baudRate: 115200,
        reconnectMs: 3000,
        fallbackRetryMs: 10000,    // retry delay after a failed open of a port that is not the first choice (a switched-off Bluetooth handwheel)
        confirmLink: true,         // a Bluetooth port counts as connected only after the handwheel has sent a line (false = as soon as it opens)
        preferMs: 5000,            // while on a lower choice, look this often for a better one (0 = never switch back)
        settleMs: 2000,            // ignore pendant input this long after opening the port
        // strictGcode: only forward a pendant line to the machine when it looks like gcode (words such as G21 X+1.5 F2000,
        //   Grbl "$" commands, "%" lines for CNCjs) and keep anything else out of it: it is shown in the widget's log
        //   as "[not gcode, not sent] ..." and counted as dropped. A log line that lost its leading ";" (or a
        //   fragment of one) would otherwise be sent to the controller and answered with error:..
        strictGcode: true,
        send: true,                // false: never write anything to the pendant (status, PONG, ERR)

        // Modem-control lines. The CH340 + auto-reset transistors wire DTR/RTS to EN/IO0, so on Linux
        // the DTR/RTS toggling around open/close can reset the ESP32 or drop it into download mode.
        hupcl: false,              // do NOT drop DTR/RTS when the port is closed
        dtr: null,                 // true/false = force DTR right after open, null = leave alone
        rts: null,                 // true/false = force RTS right after open, null = leave alone

        // "Is the handwheel switched on?" for a USB-powered adapter that stays alive when the handwheel is
        // switched off. The handwheel drives one modem INPUT of the USB serial chip (CTS#, DSR# or DCD#),
        // and the bridge reads it. Off by default (line: null). USB only; there is no such line over Bluetooth.
        //   line: 'cts' | 'dsr' | 'dcd'  which input is wired to the handwheel
        //   poweredWhen: 'clear' | 'set'  the line state that means "switched on". The inputs are active low:
        //     a pin driven HIGH reads as clear, a pin pulled LOW reads as set. 'clear' = high means on
        //   pollMs: how often the line is read
        //   debounceMs: a change must last this long before it counts (opening the port can reset the ESP32)
        power: { line: null, poweredWhen: 'clear', pollMs: 250, debounceMs: 1000 }
    },
    health: {
        windowMs: 900000           // the counters in the widget header (reconnects, errors, dropped) cover this long; /status also keeps lifetime totals
    },
    status: {
        format: 'grbl',            // 'grbl' -> <Idle|MPos:..|WPos:..|FS:..>   'json' -> {"t":"status",...}
        intervalMs: 400,           // unsolicited status line at least this often (also the pendant's "host alive" signal)
        minGapMs: 350,             // minimum gap between two status lines (about 3 per second at most)
        pollAfterCommand: true,    // ask CNCjs/Grbl for a fresh status report after every pendant command
        decimals: 3
    },
    http: { enabled: true, host: '127.0.0.1', port: 8001 },
    
    // translate (Grbl 1.1 only): rewrite "G21G91X+10F2000" into "$J=G21G91X+10F2000" so a pendant jog does not
    // leave CNCjs/Grbl stuck in relative mode (and so jogs go through Grbl's jog queue)
    // maxInFlight: at most this many gcode lines handed to CNCjs and not yet answered with ok/error. While the
    //   limit is reached, jogs on the same axis and feed are merged into one longer jog (0 = no limit, no merging)
    // stallMs: if nothing is acknowledged for this long, assume lines were lost and start counting afresh
    // echo: tag jog lines sent to CNCjs with {echo: false} in their context. CNCjs passes the context on in its
    //   'serialport:write' event, so a console widget can skip them (see README); it changes nothing else
    jog: { translate: true, maxInFlight: 4, stallMs: 2000, echo: false },
    
    // duringJob: while a job is running or paused (CNCjs workflow state not idle) no gcode line from the pendant is sent
    //   (jogs, button gcode, macros): CNCjs only holds the job, not its own queue, so a line sent during a pause would
    //   run in the middle of the program after the resume. Real-time commands (! ~ ^X ? jog cancel) still go through.
    //   M5 and M3 are turned into Grbl's real-time "toggle spindle stop" (0x9E), which works while the machine is in Hold
    //   Exception: a job paused for a tool change (M6) once Grbl is idle: gcode passes, as it does in the CNCjs server
    guard: { duringJob: true },

    // pendant console lines ("; ...") are kept here for the widget instead of being sent to Grbl
    log: { max: 500 },

    verbose: false,            // -v: log pendant events and commands
    trace: false               // --trace: also log all controller traffic (everything CNCjs reads/writes)
};

/**
 * Tells whether a value is a plain object (not null, not an array).
 *
 * @param {*} v - value to test
 * @returns {boolean}
 */
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
/**
 * Recursively merges `extra` into a copy of `base`. Plain objects are merged key by key,
 * everything else (including arrays) is replaced. Neither argument is modified.
 *
 * @param {object} base - lower precedence values
 * @param {object} [extra] - higher precedence values
 * @returns {object} the merged copy
 */
const deepMerge = (base, extra) => {
    const out = Object.assign({}, base);
    // nested objects are copied too, so changing the result later never changes `base` (the defaults)
    Object.keys(out).forEach((k) => { if (isObj(out[k])) out[k] = deepMerge(out[k], {}); });
    Object.keys(extra || {}).forEach((k) => {
        out[k] = isObj(extra[k]) && isObj(base[k]) ? deepMerge(base[k], extra[k]) : extra[k];
    });
    return out;
};

/**
 * Builds the configuration. Precedence (low -> high): defaults, the "pendant" section of ~/.cncrc, the config file,
 * the command line.
 *
 * @param {object} cli - parsed command line options (commander's opts())
 * @param {?object} cncrcPendant - the "pendant" section of ~/.cncrc, if any
 * @param {object} [opts]
 * @param {?string} [opts.defaultFile] - the config file used when --config is not given (default ~/.cncjs-handwheel.config)
 * @returns {{cfg: object, cfgFile: ?string}} the configuration and the config file that was read, if any
 * @throws {Error} with a message for the user when the file cannot be read or a required value is missing or wrong
 */
function loadConfig(cli, cncrcPendant, opts = {}) {
    let cfg = deepMerge(DEFAULTS, cncrcPendant);
    const defaultFile = opts.defaultFile === undefined ? DEFAULT_CONFIG_FILE : opts.defaultFile;
    const cfgFile = cli.config || (defaultFile && fs.existsSync(defaultFile) ? defaultFile : null);
    if (cfgFile) {
        try {
            cfg = deepMerge(cfg, JSON.parse(fs.readFileSync(cfgFile, 'utf8')));
        } catch (err) {
            throw new Error('Cannot read config file ' + cfgFile + ': ' + err.message);
        }
    }
    if (cli.port) cfg.cncjs.port = cli.port;
    if (cli.baudrate) cfg.cncjs.baudrate = cli.baudrate;
    if (cli.controllerType) cfg.cncjs.controllerType = cli.controllerType;
    if (cli.socketAddress) cfg.cncjs.socketAddress = cli.socketAddress;
    if (cli.socketPort) cfg.cncjs.socketPort = cli.socketPort;
    if (cli.pendantPort) cfg.device.path = cli.pendantPort;
    if (cli.pendantBaudrate) cfg.device.baudRate = cli.pendantBaudrate;
    if (cli.verbose) cfg.verbose = true;
    if (cli.trace) cfg.trace = true;
    if (cli.pendantSend === false) cfg.device.send = false;
    if (cli.jogTranslate === false) cfg.jog.translate = false;

    if (!cfg.cncjs.port) throw new Error('Missing CNC controller port (cncjs.port / --port)');
    const paths = (Array.isArray(cfg.device.path) ? cfg.device.path : String(cfg.device.path || '').split(','))
        .map((p) => String(p).trim()).filter(Boolean);
    if (!paths.length) throw new Error('Missing pendant port (device.path / --pendant-port). Try --list');
    cfg.device.paths = paths;      // in order of preference
    cfg.device.path = paths[0];    // the first choice
    if (cfg.device.power.line) {
        cfg.device.power.line = String(cfg.device.power.line).toLowerCase();
        if (!['cts', 'dsr', 'dcd'].includes(cfg.device.power.line)) {
            throw new Error('device.power.line must be "cts", "dsr", "dcd" or null, not "' + cfg.device.power.line + '"');
        }
        if (!['clear', 'set'].includes(cfg.device.power.poweredWhen)) {
            throw new Error('device.power.poweredWhen must be "clear" or "set", not "' + cfg.device.power.poweredWhen + '"');
        }
    }
    return { cfg, cfgFile };
}

module.exports = { DEFAULTS, DEFAULT_CONFIG_FILE, deepMerge, loadConfig };
