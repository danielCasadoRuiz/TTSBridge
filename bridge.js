const http = require("http");
const path = require("path");

const HOST = "127.0.0.1";
const PORT = 47831;

const baseDir = __dirname;

const statusEl = document.getElementById("status");

function setStatus(msg) {
    if (statusEl) statusEl.textContent = msg;
    console.log("[Bridge]", msg);
}

const tts = new WrappedTTS({
    debug: true,
    baseDir: baseDir,
    onStatus: (msg) => setStatus(msg)
});

let initialized = false;
let currentLang = "ca";

async function ensureInit(lang = "ca") {
    if (!initialized) {
        setStatus("init " + lang);
        await tts.init(lang);
        initialized = true;
        currentLang = lang;
        return;
    }

    if (lang !== currentLang) {
        setStatus("setLanguage " + lang);
        await tts.setLanguage(lang);
        currentLang = lang;
    }
}

function sendJson(res, code, obj) {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = "";
        req.on("data", chunk => body += chunk);
        req.on("end", () => resolve(body));
        req.on("error", reject);
    });
}

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, `http://${HOST}:${PORT}`);
        const pathname = url.pathname;

        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");

        if (req.method === "OPTIONS") {
            res.writeHead(204);
            return res.end();
        }

        if (req.method === "GET" && pathname === "/health") {
            return sendJson(res, 200, {
                ok: true,
                initialized,
                lang: currentLang
            });
        }

        if (req.method === "POST" && pathname === "/stop") {
            tts.stop();
            return sendJson(res, 200, { ok: true });
        }

        if (req.method === "POST" && pathname === "/set-language") {
            const body = JSON.parse(await readBody(req) || "{}");
            if (!body.lang) {
                return sendJson(res, 400, { ok: false, error: "Missing lang" });
            }

            await ensureInit(body.lang);
            return sendJson(res, 200, { ok: true, lang: currentLang });
        }

        if (req.method === "POST" && pathname === "/repeat") {
            if (!tts.lastResult || !tts.lastResult.path) {
                return sendJson(res, 404, { ok: false, error: "No last result" });
            }

            return sendJson(res, 200, {
                ok: true,
                path: tts.lastResult.path,
                lang: tts.lastResult.lang || currentLang,
                cached: true
            });
        }

        if (req.method === "POST" && pathname === "/speak") {
            const body = JSON.parse(await readBody(req) || "{}");

            if (!body.text || !String(body.text).trim()) {
                return sendJson(res, 400, { ok: false, error: "Missing text" });
            }

            const lang = body.lang || "ca";
            const options = body.options || {};

            await ensureInit(lang);

            // Aturem qualsevol reproducció/síntesi anterior
            tts.stop();

            // Important: per Unity volem només el WAV, no reproduir-lo aquí
            const result = await tts.getAudio(body.text, options);

            if (!result || !result.ok || !result.path) {
                return sendJson(res, 500, {
                    ok: false,
                    error: "No valid audio result",
                    result: result || null
                });
            }

            return sendJson(res, 200, {
                ok: true,
                path: result.path,
                lang: result.lang || lang,
                cached: !!result.cached,
                temp: !!result.temp,
                key: result.key || null,
                wavInfo: result.wavInfo || null
            });
        }

        return sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (e) {
        console.error("[Bridge ERROR]", e);
        return sendJson(res, 500, { ok: false, error: e.message });
    }
});

server.listen(PORT, HOST, () => {
    setStatus(`HTTP bridge on http://${HOST}:${PORT}`);
});