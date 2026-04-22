const http = require("http");
const path = require("path");
const fs = require("fs");

// IMPORTANT:
// El teu wrapped-tts.bundle.js ha d'exportar WrappedTTS per Node.
// Si encara no ho fa, això et fallarà en el require.
const { WrappedTTS } = require("./WrappedTTS/wrapped-tts.bundle.js");

const HOST = "127.0.0.1";
const PORT = 47831;

// Aquesta carpeta ha de ser TTSBridge si arrenques el procés amb WorkingDirectory = TTSBridge
const baseDir = process.cwd();

console.log("=================================");
console.log("TTS Bridge starting...");
console.log("BaseDir:", baseDir);
console.log("Host:", HOST);
console.log("Port:", PORT);
console.log("=================================");

const tts = new WrappedTTS({
    debug: true,
    baseDir: baseDir,
    onStatus: (msg) => {
        console.log("[TTS STATUS]", msg);
    }
});

let initialized = false;
let currentLang = "ca";
let currentJobId = 0;

function sendJson(res, statusCode, obj) {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = "";

        req.on("data", chunk => {
            body += chunk;
            if (body.length > 10 * 1024 * 1024) {
                reject(new Error("Request body too large"));
                try { req.destroy(); } catch (_) {}
            }
        });

        req.on("end", () => resolve(body));
        req.on("error", reject);
    });
}

function safeParseJson(text) {
    try {
        return JSON.parse(text || "{}");
    } catch (e) {
        throw new Error("Invalid JSON body");
    }
}

async function ensureInit(lang = "ca") {
    if (!initialized) {
        console.log("[INIT] Initializing TTS with lang:", lang);
        await tts.init(lang);
        initialized = true;
        currentLang = lang;
        console.log("[INIT] TTS ready");
        return;
    }

    if (lang && lang !== currentLang) {
        console.log("[LANG] Switching language from", currentLang, "to", lang);
        await tts.setLanguage(lang);
        currentLang = lang;
        console.log("[LANG] Language ready:", currentLang);
    }
}

function stopCurrentWork() {
    try {
        tts.stop();
    } catch (e) {
        console.warn("[STOP] stop() error:", e.message);
    }
}

async function handleHealth(req, res) {
    sendJson(res, 200, {
        ok: true,
        status: "running",
        initialized,
        currentLang,
        baseDir
    });
}

async function handleStop(req, res) {
    console.log("[STOP] Stop request received");
    currentJobId += 1;
    stopCurrentWork();

    sendJson(res, 200, {
        ok: true,
        stopped: true,
        currentJobId
    });
}

async function handleSetLanguage(req, res) {
    const body = await readBody(req);
    const data = safeParseJson(body);

    const lang = (data.lang || "").trim();
    if (!lang) {
        return sendJson(res, 400, {
            ok: false,
            error: "Missing lang"
        });
    }

    try {
        currentJobId += 1;
        stopCurrentWork();

        await ensureInit(lang);

        sendJson(res, 200, {
            ok: true,
            lang: currentLang
        });
    } catch (e) {
        console.error("[SET-LANGUAGE] Error:", e);
        sendJson(res, 500, {
            ok: false,
            error: e.message
        });
    }
}

async function handleSpeak(req, res) {
    const body = await readBody(req);
    const data = safeParseJson(body);

    const text = typeof data.text === "string" ? data.text.trim() : "";
    const lang = (typeof data.lang === "string" && data.lang.trim()) ? data.lang.trim() : "ca";
    const options = data.options && typeof data.options === "object" ? data.options : {};

    if (!text) {
        return sendJson(res, 400, {
            ok: false,
            error: "Missing text"
        });
    }

    const myJobId = ++currentJobId;

    try {
        console.log("=================================");
        console.log("[SPEAK] New request");
        console.log("[SPEAK] jobId:", myJobId);
        console.log("[SPEAK] lang:", lang);
        console.log("[SPEAK] text:", text);
        console.log("[SPEAK] options:", options);
        console.log("=================================");

        // Si hi havia alguna feina anterior, la parem
        stopCurrentWork();

        await ensureInit(lang);

        // Si mentre inicialitzàvem ha arribat una altra request, cancel·lem aquesta
        if (myJobId !== currentJobId) {
            console.log("[SPEAK] Cancelled before getAudio, jobId:", myJobId);
            return sendJson(res, 200, {
                ok: false,
                cancelled: true,
                error: "Cancelled by newer request"
            });
        }

        // IMPORTANT:
        // Aquí fem servir getAudio(), no speak()
        const result = await tts.getAudio(text, options);

        if (myJobId !== currentJobId) {
            console.log("[SPEAK] Cancelled after getAudio, jobId:", myJobId);
            return sendJson(res, 200, {
                ok: false,
                cancelled: true,
                error: "Cancelled by newer request"
            });
        }

        if (!result || !result.ok || !result.path) {
            return sendJson(res, 500, {
                ok: false,
                error: "TTS did not return a valid audio path",
                result: result || null
            });
        }

        const absolutePath = path.resolve(result.path);
        const exists = fs.existsSync(absolutePath);

        console.log("[SPEAK] Done");
        console.log("[SPEAK] path:", absolutePath);
        console.log("[SPEAK] exists:", exists);
        console.log("[SPEAK] cached:", !!result.cached);

        sendJson(res, 200, {
            ok: true,
            cancelled: false,
            path: absolutePath,
            exists,
            cached: !!result.cached,
            lang: result.lang || lang,
            key: result.key || null,
            temp: !!result.temp,
            wavInfo: result.wavInfo || null
        });
    } catch (e) {
        console.error("[SPEAK] Error:", e);
        sendJson(res, 500, {
            ok: false,
            cancelled: false,
            error: e.message
        });
    }
}

async function handleRepeat(req, res) {
    try {
        if (!tts.lastResult || !tts.lastResult.ok || !tts.lastResult.path) {
            return sendJson(res, 404, {
                ok: false,
                error: "No previous audio available"
            });
        }

        const absolutePath = path.resolve(tts.lastResult.path);
        const exists = fs.existsSync(absolutePath);

        sendJson(res, 200, {
            ok: true,
            path: absolutePath,
            exists,
            cached: true,
            lang: tts.lastResult.lang || currentLang,
            key: tts.lastResult.key || null,
            temp: !!tts.lastResult.temp,
            wavInfo: tts.lastResult.wavInfo || null
        });
    } catch (e) {
        console.error("[REPEAT] Error:", e);
        sendJson(res, 500, {
            ok: false,
            error: e.message
        });
    }
}

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, `http://${HOST}:${PORT}`);
        const pathname = url.pathname;

        // CORS per comoditat en proves locals
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");

        if (req.method === "OPTIONS") {
            res.writeHead(204);
            return res.end();
        }

        if (req.method === "GET" && pathname === "/health") {
            return await handleHealth(req, res);
        }

        if (req.method === "POST" && pathname === "/speak") {
            return await handleSpeak(req, res);
        }

        if (req.method === "POST" && pathname === "/stop") {
            return await handleStop(req, res);
        }

        if (req.method === "POST" && pathname === "/set-language") {
            return await handleSetLanguage(req, res);
        }

        if (req.method === "POST" && pathname === "/repeat") {
            return await handleRepeat(req, res);
        }

        sendJson(res, 404, {
            ok: false,
            error: "Not found",
            method: req.method,
            path: pathname
        });
    } catch (e) {
        console.error("[SERVER] Unhandled error:", e);
        sendJson(res, 500, {
            ok: false,
            error: e.message
        });
    }
});

server.listen(PORT, HOST, () => {
    console.log("=================================");
    console.log(`TTS Bridge running on http://${HOST}:${PORT}`);
    console.log("Endpoints:");
    console.log("GET  /health");
    console.log("POST /speak");
    console.log("POST /stop");
    console.log("POST /set-language");
    console.log("POST /repeat");
    console.log("=================================");
});

function shutdown(signal) {
    console.log(`[SHUTDOWN] ${signal}`);

    try {
        stopCurrentWork();
    } catch (_) {}

    try {
        if (tts && typeof tts.destroy === "function") {
            tts.destroy();
        }
    } catch (e) {
        console.warn("[SHUTDOWN] destroy() error:", e.message);
    }

    try {
        server.close(() => {
            console.log("[SHUTDOWN] HTTP server closed");
            process.exit(0);
        });

        setTimeout(() => process.exit(0), 1500);
    } catch (_) {
        process.exit(0);
    }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));