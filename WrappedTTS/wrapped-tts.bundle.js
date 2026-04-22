(function (global) {
    "use strict";

    function safeString(v) {
        try { return String(v); } catch (_) { return ""; }
    }

    function safeJson(v) {
        try { return JSON.stringify(v); } catch (_) { return safeString(v); }
    }

    function sanitizeKey(v) {
        return safeString(v)
            .trim()
            .toLowerCase()
            .replace(/\s+/g, "-")
            .replace(/[^a-z0-9._-]/g, "_");
    }

    function nowStamp() {
        return Date.now() + "_" + Math.floor(Math.random() * 100000);
    }

    function WrappedTTS(options) {
        options = options || {};

        this.debug = !!options.debug;
        this.baseDir = options.baseDir || "/storage/sd/TTSWrapp/app";
        this.wrappedDir = options.wrappedDir || (this.baseDir + "/WrappedTTS");
        this.piperDir = options.piperDir || (this.wrappedDir + "/piper");
        this.voicesDir = options.voicesDir || (this.wrappedDir + "/voices");
        this.outputsDir = options.outputsDir || (this.baseDir + "/TTSOutputs");
        this.tmpDir = options.tmpDir || (this.outputsDir + "/tmp");
        this.tmpWav = options.tmpWav || (this.tmpDir + "/tts_tmp.wav");
        this.piperBin = options.piperBin || null;
        this.espeakData = options.espeakData || (this.piperDir + "/espeak-ng-data");
        this.statusCallback = typeof options.onStatus === "function" ? options.onStatus : null;

        this.voiceModels = options.voiceModels || null;

        this.piperProc = null;
        this.piperLang = null;
        this.piperReady = false;
        this.piperStdoutBaseHook = null;

        this.currentAudio = null;
        this.currentAudioUrl = null;
        this.currentAudioToken = 0;

        this.wavReady = false;
        this.lastWavInfo = null;
        this.lastResult = null;

        this.activeRequestId = 0;
        this.stopRequested = false;
        this.currentLang = "ca";
    }

    WrappedTTS.prototype.getOs = function () {
        return this.requireOrThrow("os");
    };

    WrappedTTS.prototype.getPath = function () {
        return this.requireOrThrow("path");
    };

    WrappedTTS.prototype.isWindows = function () {
        return this.getOs().platform() === "win32";
    };

    WrappedTTS.prototype.getRuntimeTmpDir = function () {
        var os = this.getOs();
        var path = this.getPath();
        return path.join(os.tmpdir(), "wrapped-tts-runtime");
    };

    WrappedTTS.prototype.resolvePiperSourceBinary = function () {
        var fs = this.requireOrThrow("fs");
        var path = this.getPath();

        var candidates = this.isWindows()
            ? ["piper.exe"]
            : ["piper"];

        for (var i = 0; i < candidates.length; i++) {
            var candidate = path.join(this.piperDir, candidates[i]);
            if (fs.existsSync(candidate)) return candidate;
        }

        throw new Error("No s'ha trobat el binari correcte de Piper a " + this.piperDir);
    };

    WrappedTTS.prototype.resolveRuntimePiperBinary = function () {
        var path = this.getPath();
        var src = this.resolvePiperSourceBinary();

        if (this.isWindows()) {
            return src;
        }

        return path.join(this.getRuntimeTmpDir(), path.basename(src));
    };

    WrappedTTS.prototype.resolveRequire = function () {
        var req = null;

        try {
            if (typeof require === "function") req = require;
        } catch (_) {}

        if (!req) {
            try {
                if (typeof globalThis !== "undefined" && typeof globalThis.require === "function") req = globalThis.require;
            } catch (_) {}
        }

        if (!req) {
            try {
                if (global && typeof global.require === "function") req = global.require;
            } catch (_) {}
        }

        if (!req) {
            try {
                req = Function("try { return require; } catch (e) { return null; }")();
            } catch (_) {}
        }

        return (typeof req === "function") ? req : null;
    };

    WrappedTTS.prototype.hasNodeRequire = function () {
        return !!this.resolveRequire();
    };

    WrappedTTS.prototype.log = function () {
        if (!this.debug) return;
        var args = Array.prototype.slice.call(arguments);
        args.unshift("[WrappedTTS]");
        console.log.apply(console, args);
    };

    WrappedTTS.prototype.warn = function () {
        var args = Array.prototype.slice.call(arguments);
        args.unshift("[WrappedTTS]");
        console.warn.apply(console, args);
    };

    WrappedTTS.prototype.error = function () {
        var args = Array.prototype.slice.call(arguments);
        args.unshift("[WrappedTTS]");
        console.error.apply(console, args);
    };

    WrappedTTS.prototype.setStatus = function (msg) {
        if (this.statusCallback) {
            try { this.statusCallback(msg); } catch (_) {}
        }
        this.log(msg);
    };

    WrappedTTS.prototype.nextRequestId = function () {
        this.activeRequestId += 1;
        return this.activeRequestId;
    };

    WrappedTTS.prototype.isCurrentRequest = function (requestId) {
        return requestId === this.activeRequestId;
    };

    WrappedTTS.prototype.revokeUrl = function (url) {
        if (!url) return;
        try { URL.revokeObjectURL(url); } catch (_) {}
    };

    WrappedTTS.prototype.hardResetAudio = function (audio, url) {
        if (!audio) return;
        try { audio.pause(); } catch (_) {}
        try { audio.removeAttribute("src"); } catch (_) {}
        try { audio.load(); } catch (_) {}
        this.revokeUrl(url);
    };

    WrappedTTS.prototype.stopAudioInternal = function (reason) {
        var audio = this.currentAudio;
        var url   = this.currentAudioUrl;

        this.currentAudio = null;
        this.currentAudioUrl = null;
        this.currentAudioToken += 1;

        if (audio) {
            try {
                audio.onplay = null;
                audio.onended = null;
                audio.onerror = null;
                audio.onpause = null;
            } catch(_) {}
            this.hardResetAudio(audio, url);
        }

        if (reason) this.setStatus(reason);
    };

    WrappedTTS.prototype.stop = function () {
        this.stopRequested = true;
        this.nextRequestId();
        this.stopAudioInternal("aturat");
    };

    WrappedTTS.prototype.killPiper = function () {
        if (this.piperProc) {
            try { this.piperProc.stdin.end(); } catch (_) {}
            try { this.piperProc.kill(); } catch (_) {}
            this.piperProc = null;
        }
        this.piperReady = false;
        this.piperLang = null;
        this.piperStdoutBaseHook = null;
        this.log(">>> PIPER MATAT");
    };

    WrappedTTS.prototype.requireOrThrow = function (name) {
        var req = this.resolveRequire();

        if (!req) {
            throw new Error("require no està disponible en aquest context");
        }

        return req(name);
    };

    WrappedTTS.prototype.extractVoiceLangCode = function (filename) {
        filename = safeString(filename || "").trim();

        // Exemples:
        // ca_ES-upc_ona-medium.onnx -> ca
        // es_ES-davefx-medium.onnx  -> es
        // en_US-lessac-medium.onnx  -> en
        // ca-custom.onnx            -> ca
        // fr.onnx                   -> fr

        var m = filename.match(/^([a-z]{2,3})(?:[_-].+)?\.onnx$/i);
        if (!m) return null;

        return m[1].toLowerCase();
    };

    WrappedTTS.prototype.discoverVoiceModels = function () {
        var fs = this.requireOrThrow("fs");
        var path = this.getPath();

        if (!fs.existsSync(this.voicesDir)) {
            throw new Error("No existeix voicesDir: " + this.voicesDir);
        }

        var files = fs.readdirSync(this.voicesDir)
            .filter(function (name) {
                var full = path.join(this.voicesDir, name);
                return fs.statSync(full).isFile() && /\.onnx$/i.test(name);
            }, this)
            .sort();

        if (!files.length) {
            throw new Error("No s'han trobat models .onnx a " + this.voicesDir);
        }

        var grouped = {};
        var result = {};

        files.forEach(function (file) {
            var lang = this.extractVoiceLangCode(file);
            if (!lang) return;

            if (!grouped[lang]) grouped[lang] = [];
            grouped[lang].push(file);
        }, this);

        Object.keys(grouped).sort().forEach(function (lang) {
            var arr = grouped[lang];

            for (var i = 0; i < arr.length; i++) {
                var key = (i === 0) ? lang : (lang + String(i).padStart(2, "0"));
                result[key] = arr[i];
            }
        });

        return result;
    };

    WrappedTTS.prototype.ensureVoiceModelsLoaded = function () {
        if (this.voiceModels && Object.keys(this.voiceModels).length > 0) {
            return;
        }

        this.voiceModels = this.discoverVoiceModels();
        this.log(">>> VOICE MODELS AUTO:", this.voiceModels);
    };

    WrappedTTS.prototype.ensureDirs = function () {
        var fs = this.requireOrThrow("fs");
        var runtimeTmpDir = this.getRuntimeTmpDir();

        if (!fs.existsSync(this.outputsDir)) fs.mkdirSync(this.outputsDir, { recursive: true });
        if (!fs.existsSync(this.tmpDir)) fs.mkdirSync(this.tmpDir, { recursive: true });
        if (!fs.existsSync(runtimeTmpDir)) fs.mkdirSync(runtimeTmpDir, { recursive: true });

        if (!this.piperBin) {
            this.piperBin = this.resolveRuntimePiperBinary();
        }
    };

    WrappedTTS.prototype.initRuntime = function () {
        var fs = this.requireOrThrow("fs");
        var path = this.getPath();
        var runtimeTmpDir = this.getRuntimeTmpDir();

        this.ensureDirs();
        this.ensureVoiceModelsLoaded();

        var testPath = path.join(runtimeTmpDir, "test.txt");
        fs.writeFileSync(testPath, "ok");
        fs.unlinkSync(testPath);
        this.log("[TMP] escriptura OK");

        var sourcePiper = this.resolvePiperSourceBinary();

        if (!this.isWindows()) {
            if (sourcePiper !== this.piperBin) {
                fs.copyFileSync(sourcePiper, this.piperBin);
            }
            try { fs.chmodSync(this.piperBin, 0o755); } catch (_) {}
        }

        this.log("[TMP] piper OK");

        if (!this.isWindows()) {
            try {
                fs.copyFileSync(path.join(this.piperDir, "piper_phonemize"), path.join(runtimeTmpDir, "piper_phonemize"));
                fs.chmodSync(path.join(runtimeTmpDir, "piper_phonemize"), 0o755);
            } catch (_) {}

            var soMap = {
                "libespeak-ng.so":             "libespeak-ng.so.1.52.0.1",
                "libespeak-ng.so.1":           "libespeak-ng.so.1.52.0.1",
                "libespeak-ng.so.1.52.0.1":    "libespeak-ng.so.1.52.0.1",
                "libonnxruntime.so":           "libonnxruntime.so.1.14.1",
                "libonnxruntime.so.1":         "libonnxruntime.so.1.14.1",
                "libonnxruntime.so.1.14.1":    "libonnxruntime.so.1.14.1",
                "libpiper_phonemize.so":       "libpiper_phonemize.so.1.2.0",
                "libpiper_phonemize.so.1":     "libpiper_phonemize.so.1.2.0",
                "libpiper_phonemize.so.1.2.0": "libpiper_phonemize.so.1.2.0"
            };

            for (var dst in soMap) {
                try {
                    fs.copyFileSync(path.join(this.piperDir, soMap[dst]), path.join(runtimeTmpDir, dst));
                } catch (e) {
                    this.warn("[TMP] no copiat:", soMap[dst], e.message);
                }
            }
        }

        this.log("[TMP] llibreries OK");
    };

    WrappedTTS.prototype.startPiperForLang = function (lang) {
        var self = this;

        return new Promise(function (resolve, reject) {
            if (self.piperLang === lang && self.piperReady && self.piperProc) {
                self.log(">>> PIPER ja llest per lang:", lang);
                resolve();
                return;
            }

            self.killPiper();
            self.ensureDirs();
            self.ensureVoiceModelsLoaded();

            var cp = self.requireOrThrow("child_process");
            var path = self.getPath();
            var modelPath = path.join(self.voicesDir, (self.voiceModels[lang] || self.voiceModels["ca"]));

            var args = [
                "--model", modelPath,
                "--output_dir", self.tmpDir,
                "--json-input",
                "--espeak_data", self.espeakData
            ];

            self.log(">>> PIPER ARRANCANT lang:", lang);
            self.log(">>> BIN:", self.piperBin);
            self.log(">>> ARGS:", args.join(" "));

            var env = Object.assign({}, process.env);
            if (!self.isWindows()) {
                env.LD_LIBRARY_PATH = self.getRuntimeTmpDir();
            }

            var proc = cp.spawn(self.piperBin, args, {
                env: env,
                windowsHide: true,
                cwd: self.isWindows() ? self.piperDir : undefined
            });

            self.piperProc = proc;
            self.piperLang = lang;
            self.piperReady = false;

            var stderrBuf = "";
            var settled = false;

            function ok() {
                if (settled) return;
                settled = true;
                resolve();
            }

            function fail(err) {
                if (settled) return;
                settled = true;
                reject(err);
            }

            proc.stderr.on("data", function (data) {
                var txt = data.toString();
                stderrBuf += txt;
                self.log(">>> PIPER STDERR:", txt.trim());

                if (!self.piperReady && stderrBuf.indexOf("Loaded voice") !== -1) {
                    self.piperReady = true;
                    self.log(">>> PIPER LLEST - model carregat, esperant JSON per stdin");
                    ok();
                }
            });

            self.piperStdoutBaseHook = function (data) {
                self.log(">>> PIPER STDOUT:", data.toString().trim());
            };
            proc.stdout.on("data", self.piperStdoutBaseHook);

            proc.on("error", function (err) {
                self.error(">>> PIPER ERROR:", err.message);
                self.piperProc = null;
                self.piperReady = false;
                self.piperLang = null;
                self.piperStdoutBaseHook = null;
                fail(err);
            });

            proc.on("close", function (code) {
                self.log(">>> PIPER TANCAT code:", code);
                self.piperProc = null;
                self.piperReady = false;
                self.piperLang = null;
                self.piperStdoutBaseHook = null;
                if (!settled) fail(new Error("piper tancat abans d'estar llest, codi " + code));
            });

            setTimeout(function () {
                if (!self.piperReady) {
                    self.error(">>> PIPER TIMEOUT");
                    fail(new Error("timeout arrancant piper"));
                }
            }, 10000);
        });
    };

    WrappedTTS.prototype.waitForFileStable = function (path, timeoutMs) {
        var self = this;
        timeoutMs = timeoutMs || 5000;
        return new Promise(function (resolve, reject) {
            var fs = self.requireOrThrow("fs");
            var start = Date.now();
            var lastSize = -1;
            var stableHits = 0;

            function tick() {
                var st;
                try {
                    st = fs.statSync(path);
                } catch (_) {
                    if (Date.now() - start > timeoutMs) {
                        reject(new Error("WAV no apareix"));
                        return;
                    }
                    setTimeout(tick, 40);
                    return;
                }

                var size = st.size;
                if (size > 44 && size === lastSize) stableHits += 1;
                else stableHits = 0;
                lastSize = size;

                if (size > 44 && stableHits >= 3) {
                    resolve(st);
                    return;
                }

                if (Date.now() - start > timeoutMs) {
                    reject(new Error("WAV no estable"));
                    return;
                }

                setTimeout(tick, 40);
            }

            tick();
        });
    };

    WrappedTTS.prototype.readAscii = function (u8, start, len) {
        var s = "";
        for (var i = 0; i < len; i++) s += String.fromCharCode(u8[start + i]);
        return s;
    };

    WrappedTTS.prototype.parseWavInfo = function (bufferLike) {
        var u8 = bufferLike instanceof Uint8Array ? bufferLike : new Uint8Array(bufferLike);
        if (u8.length < 44) return null;

        var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        if (this.readAscii(u8, 0, 4) !== "RIFF" || this.readAscii(u8, 8, 4) !== "WAVE") return null;

        var offset = 12;
        var fmt = null;
        var dataSize = null;

        while (offset + 8 <= u8.length) {
            var chunkId = this.readAscii(u8, offset, 4);
            var chunkSize = dv.getUint32(offset + 4, true);
            var chunkDataStart = offset + 8;

            if (chunkId === "fmt " && chunkDataStart + 16 <= u8.length) {
                fmt = {
                    audioFormat: dv.getUint16(chunkDataStart + 0, true),
                    numChannels: dv.getUint16(chunkDataStart + 2, true),
                    sampleRate: dv.getUint32(chunkDataStart + 4, true),
                    byteRate: dv.getUint32(chunkDataStart + 8, true),
                    blockAlign: dv.getUint16(chunkDataStart + 12, true),
                    bitsPerSample: dv.getUint16(chunkDataStart + 14, true)
                };
            } else if (chunkId === "data") {
                dataSize = chunkSize;
                break;
            }

            offset = chunkDataStart + chunkSize + (chunkSize % 2);
        }

        if (!fmt || dataSize == null || !fmt.byteRate) return null;

        return {
            channels: fmt.numChannels,
            sampleRate: fmt.sampleRate,
            bitsPerSample: fmt.bitsPerSample,
            byteRate: fmt.byteRate,
            dataSize: dataSize,
            durationSec: dataSize / fmt.byteRate
        };
    };

    WrappedTTS.prototype.synthesizeToTmp = function (text) {
        var self = this;
        return new Promise(function (resolve, reject) {
            if (!self.piperProc || !self.piperReady) {
                reject(new Error("piper no disponible"));
                return;
            }

            var json = JSON.stringify({
                text: text,
                output_file: self.tmpWav
            });

            self.log(">>> SYNTH JSON:", json);

            var finished = false;
            var timeoutId = null;

            function cleanup() {
                if (timeoutId) {
                    clearTimeout(timeoutId);
                    timeoutId = null;
                }
                if (self.piperProc) {
                    self.piperProc.stdout.removeListener("data", onStdout);
                }
            }

            function doneErr(err) {
                if (finished) return;
                finished = true;
                cleanup();
                reject(err);
            }

            async function doneOk() {
                if (finished) return;
                finished = true;
                try {
                    await self.waitForFileStable(self.tmpWav, 5000);
                    self.wavReady = true;
                    cleanup();
                    self.log(">>> SYNTH ACABADA - WAV llest i estable:", self.tmpWav);
                    resolve({ path: self.tmpWav });
                } catch (e) {
                    cleanup();
                    reject(e);
                }
            }

            function onStdout(data) {
                var msg = data.toString().trim();
                self.log(">>> SYNTH STDOUT:", msg);
                if (!msg) return;
                doneOk();
            }

            self.piperProc.stdout.on("data", onStdout);

            try {
                self.piperProc.stdin.write(json + "\n");
                self.log(">>> STDIN JSON enviat");
            } catch (e) {
                doneErr(new Error("error escrivint a stdin: " + e.message));
                return;
            }

            timeoutId = setTimeout(function () {
                doneErr(new Error("timeout síntesi"));
            }, 15000);
        });
    };

    WrappedTTS.prototype.synthesizeToPath = function (text, outputPath) {
        var self = this;
        return new Promise(function (resolve, reject) {
            if (!self.piperProc || !self.piperReady) {
                reject(new Error("piper no disponible"));
                return;
            }

            var json = JSON.stringify({
                text: text,
                output_file: outputPath
            });

            self.log(">>> SYNTH JSON:", json);

            var finished = false;
            var timeoutId = null;

            function cleanup() {
                if (timeoutId) {
                    clearTimeout(timeoutId);
                    timeoutId = null;
                }
                if (self.piperProc) {
                    self.piperProc.stdout.removeListener("data", onStdout);
                }
            }

            function doneErr(err) {
                if (finished) return;
                finished = true;
                cleanup();
                reject(err);
            }

            async function doneOk() {
                if (finished) return;
                finished = true;
                try {
                    await self.waitForFileStable(outputPath, 5000);
                    self.wavReady = true;
                    cleanup();
                    self.log(">>> SYNTH ACABADA - WAV llest i estable:", outputPath);
                    resolve({ path: outputPath });
                } catch (e) {
                    cleanup();
                    reject(e);
                }
            }

            function onStdout(data) {
                var msg = data.toString().trim();
                self.log(">>> SYNTH STDOUT:", msg);
                if (!msg) return;
                doneOk();
            }

            self.piperProc.stdout.on("data", onStdout);

            try {
                self.piperProc.stdin.write(json + "\n");
                self.log(">>> STDIN JSON enviat");
            } catch (e) {
                doneErr(new Error("error escrivint a stdin: " + e.message));
                return;
            }

            timeoutId = setTimeout(function () {
                doneErr(new Error("timeout síntesi"));
            }, 15000);
        });
    };


    WrappedTTS.prototype.makePersistentPath = function (key, lang) {
        var fs = this.requireOrThrow("fs");
        var dir = this.outputsDir + "/" + sanitizeKey(lang || this.currentLang || "ca");
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        return dir + "/" + sanitizeKey(key) + ".wav";
    };

    WrappedTTS.prototype.getAudio = async function (text, options) {
        options = options || {};

        var key = options.key || null;
        var force = !!options.force;
        var lang = this.currentLang;

        text = safeString(text || "").trim();
        if (!text) {
            return {
                ok: false,
                error: "no hi ha text",
                path: null,
                lang: lang,
                cached: false,
                temp: !key
            };
        }

        this.stopRequested = false;

        var fs = this.requireOrThrow("fs");
        this.ensureDirs();

        if (!this.piperReady || this.piperLang !== lang) {
            this.setStatus("carregant veu " + lang + "...");
            await this.startPiperForLang(lang);
        }

        var finalPath = null;

        if (key) {
            finalPath = this.makePersistentPath(key, lang);

            if (!force && fs.existsSync(finalPath)) {
                var cachedData = fs.readFileSync(finalPath);
                var cachedCopy = new Uint8Array(cachedData.length);
                cachedCopy.set(new Uint8Array(cachedData.buffer, cachedData.byteOffset, cachedData.byteLength));
                this.lastWavInfo = this.parseWavInfo(cachedCopy);

                this.lastResult = {
                    ok: true,
                    path: finalPath,
                    lang: lang,
                    key: key,
                    cached: true,
                    temp: false,
                    wavInfo: this.lastWavInfo
                };

                this.log(">>> CACHE HIT:", finalPath);
                return this.lastResult;
            }

            this.setStatus("sintetitzant...");
            await this.synthesizeToPath(text, finalPath);
        } else {
            finalPath = this.tmpWav;
            this.setStatus("sintetitzant...");
            await this.synthesizeToTmp(text);
        }

        var data = fs.readFileSync(finalPath);
        var copy = new Uint8Array(data.length);
        copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        this.lastWavInfo = this.parseWavInfo(copy);

        this.lastResult = {
            ok: true,
            path: finalPath,
            lang: lang,
            key: key,
            cached: false,
            temp: !key,
            wavInfo: this.lastWavInfo
        };

        this.log(">>> AUDIO GENERAT:", finalPath);
        return this.lastResult;
    };

    WrappedTTS.prototype.playFile = function (path, requestId) {
        var self = this;
        return new Promise(function (resolve, reject) {
            var fs = self.requireOrThrow("fs");
            var wavData;

            try {
                wavData = fs.readFileSync(path);
            } catch (e) {
                reject(new Error("no s'ha pogut llegir el WAV: " + e.message));
                return;
            }

            if (!wavData || wavData.length === 0) {
                reject(new Error("WAV buit"));
                return;
            }

            if (!self.isCurrentRequest(requestId)) {
                resolve({ cancelled: true });
                return;
            }

            var prevAudio = self.currentAudio;
            var prevUrl = self.currentAudioUrl;
            self.currentAudio = null;
            self.currentAudioUrl = null;
            if (prevAudio) self.hardResetAudio(prevAudio, prevUrl);

            var copy = new Uint8Array(wavData.length);
            copy.set(new Uint8Array(wavData.buffer, wavData.byteOffset, wavData.byteLength));

            self.lastWavInfo = self.parseWavInfo(copy);
            self.log(">>> PLAY WAV path:", path);
            self.log(">>> PLAY WAV bytes:", copy.length);

            var blob = new Blob([copy.buffer], { type: "audio/wav" });
            var url = URL.createObjectURL(blob);
            var audio = new Audio();
            var audioToken = ++self.currentAudioToken;

            self.currentAudio = audio;
            self.currentAudioUrl = url;

            var settled = false;

            function cleanup(statusMsg, shouldRelease) {
                if (settled) return;
                settled = true;

                audio.removeEventListener("loadedmetadata", onMeta);
                audio.removeEventListener("play", onPlay);
                audio.removeEventListener("ended", onEnded);
                audio.removeEventListener("error", onError);

                if (self.currentAudio === audio) self.currentAudio = null;
                if (self.currentAudioUrl === url) self.currentAudioUrl = null;

                if (shouldRelease !== false) self.hardResetAudio(audio, url);

                if (statusMsg && self.isCurrentRequest(requestId)) {
                    self.setStatus(statusMsg);
                }
            }

            function isStillValidPlayback() {
                return self.isCurrentRequest(requestId) && self.currentAudioToken === audioToken && self.currentAudio === audio;
            }

            function onMeta() {
                self.log(">>> PLAY duration HTMLAudio:", audio.duration);
            }

            function onPlay() {
                if (!isStillValidPlayback()) {
                    cleanup(null, true);
                    resolve({ cancelled: true });
                    return;
                }
                self.setStatus("reproduint");
                self.log(">>> PLAY onplay");
            }

            function onEnded() {
                if (!isStillValidPlayback()) {
                    cleanup(null, true);
                    resolve({ cancelled: true });
                    return;
                }
                cleanup("llest", true);
                self.log(">>> PLAY acabat");
                resolve({ cancelled: false });
            }

            function onError(e) {
                if (!isStillValidPlayback()) {
                    cleanup(null, true);
                    resolve({ cancelled: true });
                    return;
                }
                cleanup("error audio", true);
                self.error(">>> PLAY ERROR:", safeJson(e));
                reject(new Error("error audio"));
            }

            audio.addEventListener("loadedmetadata", onMeta);
            audio.addEventListener("play", onPlay);
            audio.addEventListener("ended", onEnded);
            audio.addEventListener("error", onError);

            audio.preload = "auto";
            audio.src = url;
            try { audio.load(); } catch (_) {}

            var p = audio.play();
            if (p && typeof p.catch === "function") {
                p.catch(function (e) {
                    if (!isStillValidPlayback()) {
                        cleanup(null, true);
                        resolve({ cancelled: true });
                        return;
                    }
                    cleanup("error play: " + e.message, true);
                    self.error(">>> PLAY play() error:", e.message);
                    reject(e);
                });
            }
        });
    };

    WrappedTTS.prototype.playResult = async function (result) {
        if (!result || !result.ok || !result.path) {
            throw new Error("cap àudio disponible");
        }

        var requestId = this.nextRequestId();
        this.stopRequested = false;
        this.stopAudioInternal("reiniciant reproducció...");

        return await this.playFile(result.path, requestId);
    };

    WrappedTTS.prototype.speak = async function (text, options) {
        var requestId = this.nextRequestId();
        this.stopRequested = false;
        this.stopAudioInternal("aturant anterior...");

        var result = await this.getAudio(text, options || null);
        if (!this.isCurrentRequest(requestId)) return { cancelled: true, result: result };
        if (this.stopRequested) return { cancelled: true, result: result };

        await this.playFile(result.path, requestId);
        return { cancelled: false, result: result };
    };

    WrappedTTS.prototype.repeat = async function () {
        if (!this.lastResult || !this.lastResult.ok || !this.lastResult.path) {
            this.setStatus("cap locució disponible");
            this.warn(">>> REPEAT: cap WAV disponible");
            return { cancelled: true, result: null };
        }

        var requestId = this.nextRequestId();
        this.stopRequested = false;
        this.stopAudioInternal("reiniciant reproducció...");

        await this.playFile(this.lastResult.path, requestId);
        return { cancelled: false, result: this.lastResult };
    };

    WrappedTTS.prototype.setLanguage = async function (lang) {
        this.currentLang = lang || this.currentLang;
        this.stop();
        this.wavReady = false;
        this.lastWavInfo = null;
        this.killPiper();
        this.setStatus("carregant veu " + this.currentLang + "...");
        await this.startPiperForLang(this.currentLang);
        this.setStatus("llest");
        return { ok: true, lang: this.currentLang };
    };

    WrappedTTS.prototype.init = async function (initialLang) {
        this.currentLang = initialLang || this.currentLang;

        if (!this.hasNodeRequire()) {
            this.setStatus("error: require no està disponible en aquest context");
            throw new Error("require no està disponible en aquest context");
        }

        this.initRuntime();
        this.setStatus("carregant veu " + this.currentLang + "...");
        await this.startPiperForLang(this.currentLang);
        this.setStatus("llest");
        return { ok: true, lang: this.currentLang };
    };

    WrappedTTS.prototype.destroy = function () {
        this.stop();
        this.killPiper();
    };

    global.WrappedTTS = WrappedTTS;
    if (typeof module !== "undefined" && module.exports) {
        module.exports = { WrappedTTS };
    }
})(typeof window !== "undefined" ? window : globalThis);
