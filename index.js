/**
 *  BROKEN MODERN WhatsApp API Server - MAX DURABILITY EDITION (FULL, FIXED, PREMIUM UI)
 *
 * FULL WORKING SCRIPT — keeps all routes & behavior intact.
 * Changes (non-breaking, only to improve send reliability & UI polish + UI layout changes requested):
 *  - Root dashboard: three main buttons stacked vertically. Each button opens its own "cart" (panel) containing the original forms:
 *      - Device Pairing Cart
 *      - Bulk Messaging Cart
 *      - Task Management Cart
 *  - Added stylish 4-side "shine" border effect for all cart boxes and buttons (chamak charo bagal).
 *  - Kept all server routes and logic unchanged (send loop remains continuous until user stops the task).
 *
 * Replace your existing file with this entire script (index.js). Do not remove routes.
 *
 * NOTE: Test on a dev account. Keep @whiskeysockets/baileys and dependencies updated.
 */

const express = require("express");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const multer = require("multer");
const {
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    Browsers,
    fetchLatestBaileysVersion,
    makeWASocket,
    isJidBroadcast,
    DisconnectReason,
    isJidGroup
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = 20379;

// --- Resilience / Global Safety Handlers ---
process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT EXCEPTION:', err?.stack || err);
    // keep process alive
});
process.on('unhandledRejection', (reason) => {
    console.error('UNHANDLED REJECTION:', reason);
});

// graceful shutdown handler (tries to end sockets)
let shuttingDown = false;
async function gracefulShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('Graceful shutdown initiated. Attempting to stop sockets...');
    for (const [sessionId, clientInfo] of activeClients.entries()) {
        try {
            if (clientInfo.client && typeof clientInfo.client.end === 'function') {
                await clientInfo.client.end();
            }
        } catch (e) {
            console.warn(`Error ending client ${sessionId}:`, e?.message || e);
        }
    }
    process.exit(0);
}
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

// --- Configuration and Initialization ---
if (!fs.existsSync("sessions")) fs.mkdirSync("sessions");
if (!fs.existsSync("uploads")) fs.mkdirSync("uploads");

const upload = multer({ dest: "uploads/" });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const activeClients = new Map(); // sessionId => { client, number, authPath, connected, lastConnected, retryCount, reconnectTimer }
const activeTasks = new Map();   // taskId => taskInfo

const MAX_RETRIES = 1000;
const RECONNECT_INTERVAL = 10000; // 10s
const TASK_DELAY_ON_ERROR = 15000; // 15s

const logger = pino({ level: "fatal" }).child({ level: "fatal" });

// schedule reconnect helper (avoid duplicate timers)
function scheduleReconnect(sessionId, phoneNumber, delayMs = RECONNECT_INTERVAL) {
    const clientEntry = activeClients.get(sessionId) || {};
    if (clientEntry.reconnectTimer) return;

    const retryCount = clientEntry.retryCount || 0;
    if (retryCount >= MAX_RETRIES) {
        console.log(` MAX RETRIES REACHED FOR ${sessionId}. NOT SCHEDULING.`);
        return;
    }

    console.log(` Scheduling reconnect for ${sessionId} in ${Math.round(delayMs / 1000)}s (Attempt ${retryCount + 1})`);
    const timerId = setTimeout(async () => {
        try {
            const currentEntry = activeClients.get(sessionId) || {};
            currentEntry.reconnectTimer = null;
            activeClients.set(sessionId, currentEntry);

            await initializeClient(sessionId, phoneNumber, true);
        } catch (err) {
            console.error(`[${sessionId}] Scheduled re-init failed:`, err?.message || err);
            const cur = activeClients.get(sessionId) || {};
            cur.retryCount = (cur.retryCount || 0) + 1;
            cur.reconnectTimer = null;
            activeClients.set(sessionId, cur);

            const backoff = Math.min(RECONNECT_INTERVAL * Math.pow(1.5, cur.retryCount || 1), 60000);
            scheduleReconnect(sessionId, phoneNumber, backoff);
        }
    }, delayMs);

    clientEntry.reconnectTimer = timerId;
    activeClients.set(sessionId, clientEntry);
}

/**
 * Fetch group profile picture URL or fallback
 */
async function getGroupPfpUrl(waClient, jid) {
    try {
        const url = await waClient.profilePictureUrl(jid, 'image');
        return url;
    } catch (e) {
        return 'https://via.placeholder.com/50/6366f1/ffffff?text=G';
    }
}

/**
 * Best-effort check if the underlying socket is open.
 */
function isSocketOpen(sock) {
    try {
        if (!sock) return false;
        const possible = [sock.conn, sock.ws, sock.socket, sock.conn?.socket, sock.ws?.socket];
        for (const p of possible) {
            if (!p) continue;
            if (typeof p.readyState !== 'undefined') {
                return p.readyState === 1;
            }
            if (typeof p.isConnected === 'boolean') {
                return p.isConnected;
            }
        }
        // If unknown, assume true — higher-level connected flag will be used as authority.
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Initialize Baileys client
 */
async function initializeClient(sessionId, phoneNumber, isReconnect = false) {
    try {
        const sessionPath = path.join("sessions", sessionId);
        if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
        const { version } = await fetchLatestBaileysVersion();

        const waClient = makeWASocket({
            version,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger)
            },
            printQRInTerminal: false,
            logger,
            browser: Browsers.ubuntu('Chrome'),
            syncFullHistory: true,
            generateHighQualityLinkPreview: true,
            shouldIgnoreJid: jid => isJidBroadcast(jid),
            getMessage: async () => ({}),
            markOnlineOnConnect: true,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
            retryRequestDelayMs: 1000,
            maxRetries: 10,
            emitOwnEvents: true,
            defaultQueryTimeoutMs: 60000,
            transactionOpts: {
                maxCommitRetries: 10,
                delayBetweenTriesMs: 3000
            }
        });

        waClient.authState = { creds: state.creds };

        waClient._registeredHandlers = false;

        waClient.ev.on("creds.update", saveCreds);

        waClient.ev.on("connection.update", async (update) => {
            const { connection, lastDisconnect } = update;

            console.log(`[${sessionId}] Connection update:`, connection);

            if (connection === "open") {
                console.log(` WHATSAPP CONNECTED FOR ${phoneNumber} | SESSION: ${sessionId}`);

                const prev = activeClients.get(sessionId) || {};
                if (prev.reconnectTimer) {
                    try { clearTimeout(prev.reconnectTimer); } catch {}
                    prev.reconnectTimer = null;
                }

                activeClients.set(sessionId, {
                    ...prev,
                    client: waClient,
                    number: phoneNumber,
                    authPath: sessionPath,
                    connected: true,
                    lastConnected: new Date(),
                    retryCount: 0
                });

                activeTasks.forEach(taskInfo => {
                    if (taskInfo.sessionId === sessionId && taskInfo.isSending && taskInfo.isPaused) {
                        taskInfo.isPaused = false;
                        console.log(`[${taskInfo.id}]  Connection Restored. Resuming task.`);
                    }
                });

            } else if (connection === "close") {
                const disconnectErr = lastDisconnect?.error || lastDisconnect;

                activeTasks.forEach(taskInfo => {
                    if (taskInfo.sessionId === sessionId && taskInfo.isSending && !taskInfo.isPaused) {
                        taskInfo.isPaused = true;
                        console.log(`[${taskInfo.id}]  Connection Dropped. Pausing task until reconnect.`);
                    }
                });

                const shouldReconnect =
                    (disconnectErr?.output?.statusCode !== DisconnectReason.loggedOut) &&
                    (disconnectErr !== 401);

                if (shouldReconnect) {
                    const clientInfo = activeClients.get(sessionId) || {};
                    clientInfo.retryCount = (clientInfo.retryCount || 0) + 1;
                    clientInfo.connected = false;
                    clientInfo.client = waClient;
                    activeClients.set(sessionId, clientInfo);

                    if ((clientInfo.retryCount || 0) < MAX_RETRIES) {
                        scheduleReconnect(sessionId, phoneNumber, RECONNECT_INTERVAL);
                    } else {
                        console.log(` MAX RETRIES REACHED FOR ${sessionId}. LOGGING OUT.`);
                        activeClients.delete(sessionId);
                        try { waClient.ev.removeAllListeners(); } catch {}
                        try { waClient.end(); } catch {}
                    }
                } else {
                    console.log(` SESSION LOGGED OUT: ${sessionId}`);
                    activeTasks.forEach((task, id) => {
                        if (task.sessionId === sessionId) {
                            task.isSending = false;
                            task.error = "SESSION LOGGED OUT";
                            console.log(`[${id}] Task halted due to permanent session logout.`);
                        }
                    });

                    activeClients.delete(sessionId);

                    if (fs.existsSync(sessionPath)) {
                        try {
                            fs.rmSync(sessionPath, { recursive: true, force: true });
                            console.log(` CLEANED UP SESSION FILES FOR ${sessionId}`);
                        } catch (e) {
                            console.warn(`Failed to clean session files for ${sessionId}:`, e?.message || e);
                        }
                    }

                    try { waClient.ev.removeAllListeners(); } catch {}
                    try { waClient.end(); } catch {}
                }
            }
        });

        waClient.ev.on("messages.upsert", () => {});

        if (!isReconnect) {
            activeClients.set(sessionId, {
                client: waClient,
                number: phoneNumber,
                authPath: sessionPath,
                connected: false,
                lastConnected: null,
                retryCount: 0,
                reconnectTimer: null
            });
        } else {
            const cur = activeClients.get(sessionId) || {};
            cur.client = waClient;
            cur.connected = false;
            cur.authPath = sessionPath;
            activeClients.set(sessionId, cur);
        }

        return waClient;

    } catch (error) {
        console.error(` ERROR INITIALIZING CLIENT ${sessionId}:`, error);
        const clientInfo = activeClients.get(sessionId) || {};
        const retryCount = clientInfo.retryCount || 0;
        if (retryCount < MAX_RETRIES) {
            console.log(` RETRYING INITIALIZATION FOR ${sessionId}...`);
            clientInfo.retryCount = retryCount + 1;
            activeClients.set(sessionId, clientInfo);
            const backoff = Math.min(RECONNECT_INTERVAL * Math.pow(1.5, clientInfo.retryCount || 1), 60000);
            scheduleReconnect(sessionId, phoneNumber, backoff);
        }
        throw error;
    }
}

// Keep-alive pings every 5 minutes
setInterval(() => {
    activeClients.forEach((clientInfo, sessionId) => {
        if (clientInfo.connected && clientInfo.client) {
            try {
                clientInfo.client.sendPresenceUpdate('available').catch(e => {
                    console.warn(`Keep-alive send error for ${sessionId}:`, e?.message || e);
                });
                console.log(`  KEEP-ALIVE PING FOR ${sessionId}`);
            } catch (error) {
                console.log(` KEEP-ALIVE FAILED FOR ${sessionId}. REMOVING CLIENT.`);
                try { clientInfo.client.end(new Error("Keep-Alive Failed")); } catch {}
                activeClients.delete(sessionId);
            }
        }
    });
}, 300000); // 5 minutes

// --- API Endpoints ---

/**
 * GET /groups
 */
app.get("/groups", async (req, res) => {
    let clientInfo;
    for (const [key, value] of activeClients.entries()) {
        if (value.connected) {
            clientInfo = value;
            break;
        }
    }

    if (!clientInfo) {
        return res.status(404).json({ success: false, error: "NO ACTIVE AND CONNECTED WHATSAPP SESSION FOUND. SCAN THE QR/CODE FIRST." });
    }

    const waClient = clientInfo.client;

    try {
        const chats = await waClient.groupFetchAllParticipating();

        const groupsPromises = Object.values(chats)
            .filter(chat => chat.id && isJidGroup(chat.id))
            .map(async (chat) => {
                const pfpUrl = await getGroupPfpUrl(waClient, chat.id);
                const groupNumberId = chat.id.split('@')[0];

                return {
                    id: groupNumberId,
                    name: chat.subject,
                    imgUrl: pfpUrl,
                    rawJid: chat.id
                };
            });

        const groups = await Promise.all(groupsPromises);

        res.json({ success: true, groups });
    } catch (error) {
        console.error(" ERROR FETCHING GROUPS:", error);
        res.status(500).json({ success: false, error: `FAILED TO FETCH GROUPS. ERROR: ${error.message}` });
    }
});


/**
 * GET /code
 */
app.get("/code", async (req, res) => {
    try {
        const raw = req.query.number || "";
        const num = String(raw).replace(/[^0-9]/g, "");

        if (!num) {
            return res.status(400).send(`<div class="result-container"><h2> ERROR: INVALID WHATSAPP NUMBER</h2><br><a href="/" class="btn btn-primary">BACK TO DASHBOARD</a></div>`);
        }

        const sessionId = `perm_${num}`;

        const waClient = await initializeClient(sessionId, num);

        await delay(2000);

        const isRegistered = !!(waClient.authState && waClient.authState.creds && waClient.authState.creds.registered);

        if (!isRegistered) {
            const formattedNum = num;
            const code = await waClient.requestPairingCode(formattedNum);

            res.send(`  
                <div class="result-container" style="padding: 2rem; border-radius: 20px;">
                    <div style="text-align: center; margin-bottom: 1.5rem;">
                        <div style="width: 70px; height: 70px; background: linear-gradient(135deg, var(--secondary), #0ca678); border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 1.8rem; margin: 0 auto 0.8rem; box-shadow: 0 4px 10px rgba(16, 185, 129, 0.4);">
                            <i class="fas fa-check"></i>
                        </div>
                        <h3 style="color: var(--secondary); margin-bottom: 0.5rem; text-shadow: 0 0 8px rgba(16, 185, 129, 0.2); font-size: 1.4rem; text-transform: uppercase;">PAIRING CODE GENERATED</h3>
                        <div style="background: rgba(16, 185, 129, 0.1); padding: 1.2rem; border-radius: 15px; border: 1px solid var(--secondary); box-shadow: inset 0 0 8px rgba(16, 185, 129, 0.3);">
                            <div style="font-size: 2.5rem; font-weight: 700; letter-spacing: 0.3rem; color: var(--secondary); text-shadow: 0 0 10px rgba(16, 185, 129, 0.5); text-transform: uppercase;">
                                ${code}
                            </div>
                        </div>
                    </div>
                    
                    <div style="background: rgba(99, 102, 241, 0.1); padding: 1.2rem; border-radius: 15px; margin-bottom: 1.5rem; border: 1px solid var(--primary);">
                        <h4 style="color: var(--primary); margin-bottom: 0.8rem; font-size: 1.1rem; text-transform: uppercase;">
                            <i class="fas fa-bolt"></i> PERMANENT CONNECTION FEATURES
                        </h4>
                        <div style="display: grid; gap: 0.5rem; text-align: left; font-size: 0.9rem; text-transform: uppercase;">
                            <div style="display: flex; align-items: center; gap: 0.5rem;">
                                <i class="fas fa-robot" style="color: var(--primary);"></i>
                                <span>AUTO-RECONNECT ENABLED</span>
                            </div>
                            <div style="display: flex; align-items: center; gap: 0.5rem;">
                                <i class="fas fa-clock" style="color: var(--primary);"></i>
                                <span>24/7 ONLINE GUARANTEE</span>
                            </div>
                            <div style="display: flex; align-items: center; gap: 0.5rem;">
                                <i class="fas fa-sync" style="color: var(--primary);"></i>
                                <span>1000+ RECONNECTION RETRIES</span>
                            </div>
                            <div style="display: flex; align-items: center; gap: 0.5rem;">
                                <i class="fas fa-heart" style="color: var(--primary);"></i>
                                <span>KEEP-ALIVE MONITORING</span>
                            </div>
                        </div>
                    </div>
                    
                    <div style="text-align: center;">
                        <a href="/" class="btn btn-primary">
                            <i class="fas fa-arrow-left"></i>
                            BACK TO DASHBOARD
                        </a>
                    </div>
                </div>
            `);
        } else {
            res.send(`
                <div class="result-container" style="padding: 2rem; border-radius: 20px;">
                    <div style="text-align: center;">
                        <div style="width: 70px; height: 70px; background: linear-gradient(135deg, var(--secondary), #0ca678); border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 1.8rem; margin: 0 auto 0.8rem; box-shadow: 0 4px 10px rgba(16, 185, 129, 0.4);">
                            <i class="fas fa-check"></i>
                        </div>
                        <h3 style="color: var(--secondary); margin-bottom: 0.8rem; text-shadow: 0 0 8px rgba(16, 185, 129, 0.2); font-size: 1.4rem; text-transform: uppercase;">ALREADY CONNECTED!</h3>
                        <p style="color: var(--gray-light); margin-bottom: 1.5rem; text-transform: uppercase;">YOUR WHATSAPP SESSION IS ACTIVE AND WILL STAY CONNECTED 24/7</p>
                        <a href="/" class="btn btn-primary">
                            <i class="fas fa-arrow-left"></i>
                            BACK TO DASHBOARD
                        </a>
                    </div>
                </div>
            `);
        }
    } catch (err) {
        console.error("Error in pairing:", err);
        res.send(`
            <div class="result-container" style="padding: 2rem; border-radius: 20px;">
                <div style="text-align: center;">
                    <div style="width: 70px; height: 70px; background: linear-gradient(135deg, var(--danger), #dc2626); border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 1.8rem; margin: 0 auto 0.8rem; box-shadow: 0 4px 10px rgba(239, 68, 68, 0.4);">
                        <i class="fas fa-exclamation"></i>
                    </div>
                    <h3 style="color: var(--danger); margin-bottom: 0.8rem; text-shadow: 0 0 8px rgba(239, 68, 68, 0.2); font-size: 1.4rem; text-transform: uppercase;">CONNECTION ERROR</h3>
                    <p style="color: var(--gray-light); margin-bottom: 1.5rem; text-transform: uppercase;">${err?.message || 'UNKNOWN ERROR'}. PLEASE ENSURE THE NUMBER IS CORRECT AND TRY AGAIN.</p>
                    <a href="/" class="btn btn-primary">
                        <i class="fas fa-arrow-left"></i>
                        BACK TO DASHBOARD
                    </a>
                </div>
            </div>
        `);
    }
});

/**
 * POST /send-message
 * Starts the bulk messaging task (INFINITE & RESILIENT loop).
 */
app.post("/send-message", upload.single("messageFile"), async (req, res) => {
    const { target, targetType, delaySec, prefix } = req.body;
    const taskId = `task_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;

    // find first connected client
    let clientInfo;
    let clientSessionId = null;
    for (const [key, value] of activeClients.entries()) {
        if (value.connected) {
            clientInfo = value;
            clientSessionId = key;
            break;
        }
    }

    if (!clientInfo) {
        return res.send(`<div class="result-container"><h2> ERROR: NO ACTIVE WHATSAPP SESSION FOUND</h2><br><a href="/" class="btn btn-primary">BACK TO DASHBOARD</a></div>`);
    }

    const { client: waClient } = clientInfo;
    const filePath = req.file?.path;

    if (!target || !filePath || !targetType || !delaySec) {
        if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
        return res.send(`<div class="result-container"><h2> ERROR: MISSING REQUIRED FIELDS</h2><br><a href="/" class="btn btn-primary">BACK TO DASHBOARD</a></div>`);
    }

    try {
        const rawContent = fs.readFileSync(filePath, "utf-8");
        const messages = rawContent.split(/\r?\n/).map(m => m.trim()).filter(m => m !== "");
        if (messages.length === 0) {
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            return res.send(`<div class="result-container"><h2> ERROR: MESSAGE FILE IS EMPTY</h2><br><a href="/" class="btn btn-primary">BACK TO DASHBOARD</a></div>`);
        }

        let index = 0;
        const taskDelayMs = parseInt(delaySec, 10) * 1000;

        let recipientJid;
        if (targetType === "group") {
            recipientJid = target.includes('@') ? target : target + "@g.us";
            if (!isJidGroup(recipientJid)) {
                throw new Error("INVALID GROUP ID FORMAT.");
            }
        } else {
            const sanitizedTarget = String(target).replace(/[^0-9]/g, "");
            if (sanitizedTarget.length < 10) throw new Error("INVALID PHONE NUMBER LENGTH.");
            recipientJid = sanitizedTarget + "@s.whatsapp.net";
        }

        const taskInfo = {
            id: taskId,
            sessionId: clientSessionId,
            isSending: true,
            stopRequested: false,
            isPaused: false,
            totalMessages: messages.length,
            sentMessages: 0,
            target: recipientJid,
            startTime: new Date(),
            client: waClient,
            isInfiniteLoop: true,
            error: null
        };

        activeTasks.set(taskId, taskInfo);

        res.send(`<script>localStorage.setItem('wa_task_id', '${taskId}'); window.location.href = '/task-status?taskId=${taskId}';</script>`);

        (async () => {
            if (fs.existsSync(filePath)) {
                try { fs.unlinkSync(filePath); } catch (e) {}
            }

            const MAX_MESSAGE_RETRIES = 5;
            let messageRetryCount = 0;

            // Loop runs continuously until explicit stopRequested or session logged out.
            while (taskInfo.isSending && !taskInfo.stopRequested) {

                const activeClientState = activeClients.get(taskInfo.sessionId);
                if (!activeClientState || !activeClientState.connected) {
                    taskInfo.isPaused = true;
                } else {
                    taskInfo.isPaused = false;
                }

                while (taskInfo.isPaused) {
                    if (taskInfo.stopRequested) break;
                    await delay(RECONNECT_INTERVAL);
                }
                if (taskInfo.stopRequested) break;

                try {
                    let msg = messages[index];
                    if (prefix && String(prefix).trim() !== "") {
                        msg = `${String(prefix).trim()} ${msg}`;
                    }

                    const currentClientObj = activeClients.get(taskInfo.sessionId);
                    const currentSocket = currentClientObj?.client || waClient;

                    if (!currentSocket || !isSocketOpen(currentSocket)) {
                        console.log(`[${taskId}]  No active/open socket for session ${taskInfo.sessionId}. Pausing.`);
                        taskInfo.isPaused = true;
                        await delay(TASK_DELAY_ON_ERROR);
                        continue;
                    }

                    try {
                        if (typeof currentSocket.sendPresenceUpdate === 'function') {
                            await currentSocket.sendPresenceUpdate('available').catch(() => {});
                        }
                    } catch (e) {}

                    const sendResult = await currentSocket.sendMessage(taskInfo.target, { text: msg });

                    const messageId = sendResult?.key?.id || (sendResult?.messages && sendResult.messages[0]?.key?.id) || null;

                    if (messageId) {
                        taskInfo.sentMessages++;
                        index = (index + 1) % messages.length;
                        messageRetryCount = 0;
                        console.log(`[${taskId}]  SENT MESSAGE ${taskInfo.sentMessages} TO ${taskInfo.target} (id=${messageId})`);
                    } else {
                        messageRetryCount++;
                        console.warn(`[${taskId}]  sendMessage returned no message id. Attempt ${messageRetryCount}.`);
                        if (messageRetryCount <= MAX_MESSAGE_RETRIES) {
                            await delay(TASK_DELAY_ON_ERROR);
                            continue;
                        } else {
                            console.log(`[${taskId}]  Max retries reached for this message (no message id). Skipping it.`);
                            messageRetryCount = 0;
                            index = (index + 1) % messages.length;
                        }
                    }

                    await delay(taskDelayMs);

                } catch (error) {
                    const errMsg = (error && (error.message || JSON.stringify(error))) || 'UNKNOWN';
                    console.error(`[${taskId}]  ERROR SENDING MESSAGE (Attempt ${messageRetryCount + 1}):`, errMsg);

                    const isLoggedOut = /logged out|SESSION LOGGED OUT/i.test(errMsg) || error?.output?.statusCode === DisconnectReason.loggedOut;
                    if (isLoggedOut) {
                        taskInfo.error = 'SESSION LOGGED OUT';
                        taskInfo.isSending = false;
                        taskInfo.isPaused = true;
                        console.log(`[${taskId}]  SESSION LOGGED OUT. HALTING TASK.`);
                        try {
                            const clientObj = activeClients.get(taskInfo.sessionId);
                            if (clientObj && clientObj.client) {
                                await clientObj.client.end();
                            }
                        } catch (e) {}
                        activeClients.delete(taskInfo.sessionId);
                        break;
                    }

                    const clientState = activeClients.get(taskInfo.sessionId);
                    if (!clientState || !clientState.connected || !isSocketOpen(clientState.client)) {
                        console.log(`[${taskId}]  Client state is down or socket closed. Pausing loop and waiting for reconnect...`);
                        taskInfo.isPaused = true;
                        await delay(TASK_DELAY_ON_ERROR);
                        continue;
                    }

                    if (messageRetryCount < MAX_MESSAGE_RETRIES) {
                        messageRetryCount++;
                        console.log(`[${taskId}]  Retrying message after ${TASK_DELAY_ON_ERROR / 1000}s... (Attempt ${messageRetryCount})`);
                        await delay(TASK_DELAY_ON_ERROR);
                    } else {
                        console.log(`[${taskId}]  Max retries reached for message. Skipping and moving to next index.`);
                        messageRetryCount = 0;
                        index = (index + 1) % messages.length;
                        await delay(taskDelayMs);
                    }
                }
            }

            taskInfo.endTime = new Date();
            taskInfo.isSending = false;
            console.log(`[${taskId}]  TASK COMPLETED/STOPPED`);
        })();

    } catch (error) {
        console.error(`[${taskId}]  SETUP ERROR:`, error);

        if (filePath && fs.existsSync(filePath)) {
            try { fs.unlinkSync(filePath); } catch (e) {}
        }

        const taskInfo = activeTasks.get(taskId) || {};
        taskInfo.error = error?.message || String(error);
        taskInfo.isSending = false;
        activeTasks.delete(taskId);

        res.send(`<div class="result-container"><h2> SETUP ERROR: ${taskInfo.error}</h2><br><a href="/" class="btn btn-primary">BACK TO DASHBOARD</a></div>`);
    }
});

/**
 * GET /task-status
 */
app.get("/task-status", (req, res) => {
    const taskId = req.query.taskId;
    if (!taskId || !activeTasks.has(taskId)) {
        return res.send(`<div class="result-container"><h2> ERROR: INVALID TASK ID</h2><br><a href="/" class="btn btn-primary">BACK TO DASHBOARD</a></div>`);
    }

    const taskInfo = activeTasks.get(taskId);

    const currentMessageIndex = (taskInfo.sentMessages % (taskInfo.totalMessages || 1)) || (taskInfo.totalMessages || 0);
    const progressPercent = Math.min(100, Math.floor(((currentMessageIndex) / (taskInfo.totalMessages || 1)) * 100));

    let statusText = 'RUNNING';
    let statusColor = '#10b981';
    if (taskInfo.isPaused) {
        statusText = 'PAUSED (WAITING FOR RECONNECT)';
        statusColor = '#f59e0b';
    } else if (!taskInfo.isSending && taskInfo.stopRequested) {
        statusText = 'STOPPED BY USER';
        statusColor = '#ef4444';
    } else if (!taskInfo.isSending && taskInfo.error) {
        statusText = 'ERROR HALTED';
        statusColor = '#ef4444';
    } else if (!taskInfo.isSending) {
        statusText = 'COMPLETED/STOPPED';
        statusColor = '#6366f1';
    }

    res.send(`
        <html>
        <head>
            <title>TASK STATUS</title>
            <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap" rel="stylesheet">
            <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
            <style>
                body { 
                    font-family: 'Inter', sans-serif;
                    background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
                    color: #f8fafc;
                    text-align: center;
                    padding: 1.5rem; 
                    margin: 0;
                    text-transform: uppercase; 
                    perspective: 1200px;
                }
                .container { max-width: 700px; margin: 0 auto; }
                .status-box {
                    background: linear-gradient(180deg, rgba(255,255,255,0.03), rgba(255,255,255,0.02));
                    border-radius: 20px; padding: 2rem; margin: 1.5rem auto;
                    text-align: center; box-shadow: 0 20px 60px rgba(0,0,0,0.6), inset 0 -6px 20px rgba(99,102,241,0.05);
                    transform: translateZ(40px) rotateX(6deg); border: 1px solid rgba(99,102,241,0.18);
                    position: relative;
                }
                .status-box::after {
                    content: '';
                    position: absolute;
                    left: -60%;
                    top: -50%;
                    width: 220%;
                    height: 220%;
                    background: linear-gradient(90deg, rgba(255,255,255,0.02) 0%, rgba(255,255,255,0.06) 50%, rgba(255,255,255,0.02) 100%);
                    transform: rotate(25deg);
                    pointer-events: none;
                    mix-blend-mode: overlay;
                    animation: shine 5s linear infinite;
                }
                @keyframes shine { 0% { transform: translateX(-100%) rotate(25deg);} 100% { transform: translateX(100%) rotate(25deg);} }

                .task-id { font-size: 1.2rem; background: linear-gradient(120deg, rgba(99,102,241,0.12), rgba(16,185,129,0.06)); padding: 0.8rem; border-radius: 15px; display: inline-block; margin: 0.8rem 0; border: 1px solid rgba(99,102,241,0.25); font-weight: 700; box-shadow: 0 8px 30px rgba(99,102,241,0.08); position: relative; overflow: hidden; }
                .task-id::before { content:''; position:absolute; left:-60%; top:0; width:40%; height:100%; background: linear-gradient(90deg, rgba(255,255,255,0.18), rgba(255,255,255,0.02)); transform: skewX(-20deg); animation: shine 3s linear infinite; opacity:0.6; }

                .progress-container { width: 90%; height: 20px; background: rgba(255,255,255,0.06); border-radius: 15px; margin: 1.5rem auto; overflow: hidden; box-shadow: inset 0 1px 6px rgba(0,0,0,0.6); border: 1px solid rgba(255,255,255,0.03); }
                .progress-fill { height: 100%; background: linear-gradient(90deg, #6366f1, #10b981); border-radius: 15px 0 0 15px; width: ${progressPercent}%; transition: width 0.5s ease; box-shadow: 0 0 24px rgba(16, 185, 129, 0.35); }

                .btn {
                    display: inline-flex; align-items: center; gap: 0.5rem; padding: 1rem 2rem; background: linear-gradient(135deg, #ef4444, #dc2626);
                    color: white; border: none; border-radius: 20px; text-decoration: none; font-weight: 700; margin-top: 1rem; cursor: pointer; transition: all 0.3s ease;
                    box-shadow: 0 12px 30px rgba(220,36,36,0.18); transform: translateZ(30px); position: relative; overflow: hidden;
                }
                .btn::after { content: ''; position: absolute; left: -40%; top: -40%; width: 60%; height: 180%; background: linear-gradient(90deg, rgba(255,255,255,0.26), rgba(255,255,255,0.02)); transform: rotate(25deg); transition: all 0.6s ease; opacity: 0.9; }
                .btn:hover::after { left: 120%; }

                a { color: #6366f1; text-decoration: none; font-weight: 600; }
                
                h1,h2,h3,h4 { text-transform: uppercase; }
            </style>
            <script>
                ${taskInfo.isSending || taskInfo.isPaused ? `setTimeout(() => { location.reload(); }, 5000);` : ''}
            </script>
        </head>
        <body>
            <div class="container">
                <h1 style="color: #6366f1; text-shadow: 0 0 16px #6366f1;">TASK STATUS</h1>
                <div class="status-box">
                    <div class="task-id"><i class="fas fa-tasks"></i> ${taskId}</div>
                    <div style="font-size: 1.1rem; margin-top: 0.8rem;">STATUS: <strong style="color: ${statusColor};">${statusText} ${taskInfo.isPaused ? `<i class="fas fa-redo fa-spin"></i>` : ''}</strong></div>
                    <div style="margin-top: 0.4rem; font-size: 0.95rem;">TOTAL MESSAGES SENT: <strong style="color: #cbd5e1;">${taskInfo.sentMessages}</strong></div>
                    <div style="margin-top: 0.4rem; font-size: 0.95rem;">CURRENT CYCLE PROGRESS: <strong style="color: #cbd5e1;">${currentMessageIndex}</strong> OF ${taskInfo.totalMessages} MESSAGES</div>
                    <div class="progress-container">
                        <div class="progress-fill"></div>
                    </div>
                    ${taskInfo.error ? `<div style="color: #ef4444; margin-top: 0.8rem; font-size: 0.95rem;">ERROR: ${taskInfo.error}</div>` : ''}
                    ${taskInfo.isSending ? `
                    <form action="/stop-task" method="POST">
                        <input type="hidden" name="taskId" value="${taskId}">
                        <button type="submit" class="btn">
                            <i class="fas fa-stop"></i> STOP TASK
                        </button>
                    </form>
                    ` : ''}
                    <br>
                    <a href="/" style="margin-top: 1.5rem; display: inline-block;"> BACK TO DASHBOARD</a>
                </div>
            </div>
        </body>
        </html>
    `);
});

/**
 * POST /stop-task
 */
app.post("/stop-task", async (req, res) => {
    const { taskId } = req.body;

    if (!activeTasks.has(taskId)) {
        return res.send(`<div class="result-container"><h2> ERROR: INVALID TASK ID</h2><br><a href="/" class="btn btn-primary">BACK TO DASHBOARD</a></div>`);
    }

    try {
        const taskInfo = activeTasks.get(taskId);

        if (taskInfo.isSending) {
            taskInfo.stopRequested = true;
            taskInfo.isSending = false;
            taskInfo.isPaused = false;
            taskInfo.endTime = new Date();
            console.log(`[${taskId}] STOP REQUESTED BY USER.`);

            if (activeClients.has(taskInfo.sessionId)) {
                const clientObj = activeClients.get(taskInfo.sessionId);
                if (clientObj && clientObj.client) {
                    try {
                        await clientObj.client.end();
                        activeClients.delete(taskInfo.sessionId);
                        console.log(`[${taskId}] WhatsApp SESSION STOPPED by STOP key.`);
                    } catch (e) {
                        console.log(`[${taskId}] Session stop error:`, e?.message || e);
                    }
                }
            }
        }

        await delay(200);

        res.send(`
            <div class="result-container" style="padding: 2rem; border-radius: 20px;">
                <h2 style="color: #ef4444; text-shadow: 0 0 8px #ef4444; font-size: 1.5rem; text-transform: uppercase;"> TASK ${taskId} STOPPED SUCCESSFULLY</h2>
                <p style="color: #cbd5e1; font-size: 1rem; text-transform: uppercase;">TOTAL MESSAGES SENT: <strong style="color: white;">${taskInfo.sentMessages}</strong></p>
                <a href="/" class="btn btn-primary" style="background: linear-gradient(135deg, #6366f1, #4f46e5); margin-top: 1.5rem;">
                    <i class="fas fa-arrow-left"></i>
                    BACK TO DASHBOARD
                </a>
            </div>
        `);

    } catch (error) {
        console.error(` ERROR STOPPING TASK ${taskId}:`, error);
        res.send(`<div class="result-container"><h2> ERROR STOPPING TASK</h2><p>${error?.message || error}</p><br><a href="/" class="btn btn-primary">BACK TO DASHBOARD</a></div>`);
    }
});

// --- Root Route (Full Dashboard UI with Premium 3D Look + Shine) ---
app.get("/", (req, res) => {
    // Updated dashboard per user request:
    // - Three main buttons stacked one below another
    // - Each button opens its own "cart" (panel) with the corresponding form
    // - Added 4-side shine effect around carts and buttons
    res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title> BROKEN NADEEM </title>
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap" rel="stylesheet">
        <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
        <style>
            * { margin:0; padding:0; box-sizing:border-box; }
            :root{
                --primary:#6366f1; --primary-dark:#4f46e5; --secondary:#10b981; --accent:#f59e0b; --danger:#ef4444;
                --dark:#1e293b; --darker:#0f172a; --light:#f8fafc; --gray:#64748b; --gray-light:#cbd5e1;
                --glass:rgba(255,255,255,0.03); --glass-border:rgba(255,255,255,0.08);
            }
            body{ font-family:'Inter',sans-serif; background:linear-gradient(135deg,var(--darker) 0%,var(--dark) 100%); color:var(--light); min-height:100vh; overflow-x:hidden; text-transform:uppercase;}
            .background-animation{position:fixed; top:0; left:0; width:100%; height:100%; z-index:-1; overflow:hidden; transform-style:preserve-3d;}
            .floating-shape{position:absolute; border-radius:50%; opacity:0.12; filter:blur(36px); animation:float 22s infinite linear; transform: translateZ(0);}
            .shape-1{width:340px;height:340px;top:6%;left:8%; background:linear-gradient(45deg,var(--primary),var(--secondary)); box-shadow: 0 40px 120px rgba(99,102,241,0.14);}
            .shape-2{width:420px;height:420px;top:58%;right:8%; background:linear-gradient(45deg,var(--accent),var(--danger)); animation-delay:-5s; box-shadow: 0 40px 120px rgba(220,36,36,0.09);}
            .shape-3{width:280px;height:280px;bottom:8%;left:22%; background:linear-gradient(45deg,var(--secondary),var(--primary)); animation-delay:-10s; box-shadow: 0 40px 120px rgba(16,185,129,0.12);}
            @keyframes float{0%,100%{transform:translate3d(0,0,0) rotate(0deg);}25%{transform:translate3d(50px,40px,-18px) rotate(90deg);}50%{transform:translate3d(0,80px,8px) rotate(180deg);}75%{transform:translate3d(-60px,40px,-8px) rotate(270deg);}}
            .container{max-width:900px;margin:0 auto;padding:1.5rem; perspective:1200px;}
            .header{text-align:center;margin-bottom:1.5rem; transform: translateZ(40px);}
            .logo{display:flex;align-items:center;justify-content:center;gap:0.8rem;margin-bottom:0.8rem;}
            .logo-icon{width:65px;height:65px;background:linear-gradient(135deg,var(--primary),var(--secondary));border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:1.6rem;animation:pulse 2s infinite;box-shadow:0 18px 60px rgba(99,102,241,0.16); transform: translateZ(30px);}
            @keyframes pulse{0%,100%{transform:scale(1) translateZ(30px);}50%{transform:scale(1.05) translateZ(40px);}}
            .logo-text{font-size:2rem;font-weight:800;background:linear-gradient(135deg,var(--primary),var(--secondary),var(--accent));-webkit-background-clip:text;-webkit-text-fill-color:transparent; transform: translateZ(30px);}
            .tagline{font-size:0.95rem;color:var(--gray-light);margin-bottom:1rem; transform: translateZ(20px);}
            .controls { display:flex; flex-direction:column; gap:1rem; max-width:520px; margin: 0 auto 1.5rem; }
            .main-btn {
                display:flex; align-items:center; gap:0.8rem; padding:1rem 1.2rem; border-radius:14px; font-weight:800; cursor:pointer;
                border: 1px solid rgba(255,255,255,0.04); position:relative; overflow:hidden; text-transform:uppercase; letter-spacing:0.06rem;
                transition: transform 0.18s ease, box-shadow 0.18s ease;
                box-shadow: 0 18px 60px rgba(2,6,23,0.6);
                background: linear-gradient(135deg, rgba(255,255,255,0.02), rgba(255,255,255,0.01));
            }
            .main-btn:hover { transform: translateY(-4px); }
            .main-btn .icon { width:48px; height:48px; border-radius:10px; display:flex; align-items:center; justify-content:center; font-size:1.2rem; color:white; }
            .main-btn.pairing { border-left: 6px solid var(--primary); }
            .main-btn.bulk { border-left: 6px solid var(--secondary); }
            .main-btn.task { border-left: 6px solid var(--accent); }
            .main-btn .label { font-size:0.95rem; color:var(--light); }

            /* 4-side shine border (chamak charo bagal) */
            .shine-box { position:relative; border-radius:14px; overflow:visible; }
            .shine-box::before,
            .shine-box::after,
            .shine-box .side-top,
            .shine-box .side-bottom {
                content:''; position:absolute; pointer-events:none; opacity:0.9; mix-blend-mode:overlay;
            }
            .shine-box::before { left:-6px; top:-6px; right:-6px; bottom:-6px; border-radius:18px; box-shadow: 0 0 40px rgba(99,102,241,0.06) inset; z-index:0; }
            /* animated thin lines on each side */
            .shine-line {
                position:absolute; background:linear-gradient(90deg, rgba(255,255,255,0.2), rgba(255,255,255,0.02)); opacity:0.9;
                transition: all 0.6s ease;
            }
            .shine-line.top { top:-2px; left:0; right:0; height:4px; transform: translateY(-50%); animation: slideLR 4s linear infinite; border-radius:6px; }
            .shine-line.bottom { bottom:-2px; left:0; right:0; height:4px; transform: translateY(50%); animation: slideRL 4s linear infinite; border-radius:6px; }
            .shine-line.left { left:-2px; top:0; bottom:0; width:4px; transform: translateX(-50%); animation: slideTB 4s linear infinite; border-radius:6px; }
            .shine-line.right { right:-2px; top:0; bottom:0; width:4px; transform: translateX(50%); animation: slideBT 4s linear infinite; border-radius:6px; }
            @keyframes slideLR { 0% { transform: translateX(-100%); } 100% { transform: translateX(100%); } }
            @keyframes slideRL { 0% { transform: translateX(100%); } 100% { transform: translateX(-100%); } }
            @keyframes slideTB { 0% { transform: translateY(-100%); } 100% { transform: translateY(100%); } }
            @keyframes slideBT { 0% { transform: translateY(100%); } 100% { transform: translateY(-100%); } }

            .cart {
                display:none; margin: 1rem auto 0; max-width:720px; background:linear-gradient(180deg, rgba(255,255,255,0.02), rgba(255,255,255,0.01));
                border-radius:14px; padding:1.25rem; border:1px solid var(--glass-border); box-shadow: 0 40px 100px rgba(0,0,0,0.6);
                position:relative; z-index:20;
            }
            .cart.open { display:block; }

            .form-group{margin-bottom:1rem;}
            .form-label{display:block;margin-bottom:0.3rem;color:var(--gray-light);font-weight:500;font-size:0.9rem;}
            .form-input,.form-select,.form-file{width:100%;padding:0.8rem 1rem;background:rgba(255,255,255,0.04);border:1px solid var(--glass-border);border-radius:12px;color:var(--light);font-size:0.95rem;}
            .form-input:focus,.form-select:focus,.form-file:focus{outline:none;border-color:var(--primary);box-shadow:0 12px 40px rgba(99,102,241,0.12), inset 0 1px 3px rgba(0,0,0,0.4);}
            .form-input::placeholder{color:var(--gray);text-transform:none;}

            .btn { display:inline-flex;align-items:center;justify-content:center;gap:0.5rem;padding:0.9rem 1.1rem;border-radius:12px;border:none;font-weight:800;cursor:pointer;position:relative;overflow:hidden; }
            .btn-primary{background:linear-gradient(135deg,var(--primary),var(--primary-dark));color:white;}
            .btn-secondary{background:linear-gradient(135deg,var(--secondary),#0ca678);color:white;}
            .btn-accent{background:linear-gradient(135deg,var(--accent),#eab308);color:white;}
            .btn-danger{background:linear-gradient(135deg,var(--danger),#dc2626);color:white;}

            .feature-note{color:var(--gray-light);font-size:0.9rem;margin-top:0.6rem;text-transform:none;}

            .footer{text-align:center;margin-top:2.5rem;padding:1.5rem;color:var(--gray);border-top:1px solid var(--glass-border);font-size:0.8rem; transform: translateZ(10px); position:relative; overflow:hidden;}
            .footer::after { content: ''; position: absolute; left: -50%; top: -10%; width: 200%; height: 120%; background: linear-gradient(90deg, rgba(255,255,255,0.02) 0%, rgba(255,255,255,0.06) 50%, rgba(255,255,255,0.02) 100%); mix-blend-mode: overlay; animation: shine 8s linear infinite; opacity:0.7; pointer-events:none; }

            @media (max-width:768px){ .container{padding:1rem;} .logo-text{font-size:1.6rem;} .controls{max-width:92%;} .cart{padding:1rem;margin:0.75rem auto;} }
        </style>
    </head>
    <body>
        <div class="background-animation">
            <div class="floating-shape shape-1"></div>
            <div class="floating-shape shape-2"></div>
            <div class="floating-shape shape-3"></div>
        </div>

        <div class="container">
            <header class="header">
                <div class="logo">
                    <div class="logo-icon">
                        <i class="fab fa-whatsapp"></i>
                    </div>
                    <h1 class="logo-text"> BROKEN </h1>
                </div>
                <p class="tagline">
                    ADVANCED MESSAGING PLATFORM <span style="font-weight:700;">WITH 24/7 CONNECTIVITY</span>
                </p>
            </header>

            <!-- Stacked Buttons -->
            <div class="controls">
                <div class="shine-box">
                    <button class="main-btn pairing" onclick="openCart('pairing')" id="btn-pairing" aria-expanded="false">
                        <div class="icon" style="background:linear-gradient(135deg,var(--primary),var(--primary-dark));"><i class="fas fa-key"></i></div>
                        <div class="label">Device Pairing Code</div>
                        <div class="shine-line top"></div>
                        <div class="shine-line bottom"></div>
                        <div class="shine-line left"></div>
                        <div class="shine-line right"></div>
                    </button>
                </div>

                <div class="shine-box">
                    <button class="main-btn bulk" onclick="openCart('bulk')" id="btn-bulk" aria-expanded="false">
                        <div class="icon" style="background:linear-gradient(135deg,var(--secondary),#0ca678);"><i class="fas fa-paper-plane"></i></div>
                        <div class="label">Bulk Messaging</div>
                        <div class="shine-line top"></div>
                        <div class="shine-line bottom"></div>
                        <div class="shine-line left"></div>
                        <div class="shine-line right"></div>
                    </button>
                </div>

                <div class="shine-box">
                    <button class="main-btn task" onclick="openCart('tasks')" id="btn-tasks" aria-expanded="false">
                        <div class="icon" style="background:linear-gradient(135deg,var(--accent),#eab308);"><i class="fas fa-cogs"></i></div>
                        <div class="label">Task Management</div>
                        <div class="shine-line top"></div>
                        <div class="shine-line bottom"></div>
                        <div class="shine-line left"></div>
                        <div class="shine-line right"></div>
                    </button>
                </div>
            </div>

            <!-- Pairing Cart -->
            <div id="cart-pairing" class="cart shine-box" role="region" aria-hidden="true">
                <div class="shine-line top"></div>
                <div class="shine-line bottom"></div>
                <div class="shine-line left"></div>
                <div class="shine-line right"></div>

                <h3 style="color:var(--primary); margin-bottom:0.6rem;">DEVICE PAIRING</h3>
                <p class="feature-note">CONNECT YOUR WHATSAPP ACCOUNT USING A PAIRING CODE. THE SESSION WILL AUTO-RECONNECT AND STAY ONLINE UNTIL YOU STOP IT.</p>

                <div class="form-group">
                    <label class="form-label">WHATSAPP NUMBER</label>
                    <input type="text" id="numberInput" class="form-input" placeholder="+1234567890" required>
                </div>

                <div style="display:flex; gap:0.8rem;">
                    <button class="btn btn-primary" onclick="generatePairingCode(event)" id="pairing-generate">
                        <i class="fas fa-key"></i> GENERATE PAIRING CODE
                    </button>
                    <a href="/" class="btn" style="background:transparent; color:var(--gray-light); border:1px solid rgba(255,255,255,0.03);">REFRESH PAGE</a>
                </div>

                <div id="pairingResult" style="margin-top:1rem;"></div>
            </div>

            <!-- Bulk Messaging Cart -->
            <div id="cart-bulk" class="cart shine-box" role="region" aria-hidden="true">
                <div class="shine-line top"></div>
                <div class="shine-line bottom"></div>
                <div class="shine-line left"></div>
                <div class="shine-line right"></div>

                <h3 style="color:var(--secondary); margin-bottom:0.6rem;">BULK MESSAGING</h3>
                <p class="feature-note">SEND MESSAGES TO A PHONE NUMBER OR GROUP. THE SENDER KEEPS SENDING IN A LOOP UNTIL YOU STOP THE TASK.</p>

                <form action="/send-message" method="POST" enctype="multipart/form-data">
                    <div class="form-group">
                        <label class="form-label">TARGET TYPE</label>
                        <select name="targetType" id="targetType" class="form-select" onchange="toggleGroupPicker()" required>
                            <option value="">SELECT TARGET TYPE</option>
                            <option value="number">PHONE NUMBER</option>
                            <option value="group">GROUP ID</option>
                        </select>
                    </div>
                    
                    <div class="form-group">
                        <label class="form-label">TARGET</label>
                        <input type="text" name="target" id="targetInput" class="form-input" placeholder="PHONE NUMBER OR GROUP ID" required>
                    </div>

                    <div class="form-group" id="groupPickerContainer" style="display: none;">
                        <button type="button" class="btn btn-accent" onclick="openGroupModal()">
                            <i class="fas fa-users"></i> SELECT GROUP
                        </button>
                    </div>

                    <div class="form-group">
                        <label class="form-label">MESSAGE FILE (.TXT)</label>
                        <input type="file" name="messageFile" class="form-file" accept=".txt" required>
                    </div>
                    
                    <div class="form-group">
                        <label class="form-label">MESSAGE PREFIX (OPTIONAL)</label>
                        <input type="text" name="prefix" class="form-input" placeholder="ADD PREFIX TO MESSAGES">
                    </div>
                    
                    <div class="form-group">
                        <label class="form-label">DELAY (SECONDS)</label>
                        <input type="number" name="delaySec" class="form-input" placeholder="5" min="1" required>
                    </div>

                    <div style="display:flex; gap:0.6rem;">
                        <button type="submit" class="btn btn-secondary" style="flex:1;">
                            <i class="fas fa-play"></i> START SENDING MESSAGES
                        </button>
                        <button type="button" class="btn btn-danger" onclick="showMyTaskId()" style="flex:0 0 160px;">
                            <i class="fas fa-eye"></i> SHOW LAST TASK ID
                        </button>
                    </div>
                </form>
            </div>

            <!-- Task Management Cart -->
            <div id="cart-tasks" class="cart shine-box" role="region" aria-hidden="true">
                <div class="shine-line top"></div>
                <div class="shine-line bottom"></div>
                <div class="shine-line left"></div>
                <div class="shine-line right"></div>

                <h3 style="color:var(--accent); margin-bottom:0.6rem;">TASK MANAGEMENT</h3>
                <p class="feature-note">MONITOR AND CONTROL ACTIVE TASKS. MESSAGING CONTINUES NON-STOP UNTIL YOU STOP IT.</p>

                <div class="form-group">
                    <button class="btn btn-accent" onclick="showMyTaskId()" style="width:100%; margin-bottom:0.8rem;">
                        <i class="fas fa-tasks"></i> SHOW LAST TASK ID
                    </button>

                    <div id="taskIdDisplay" class="task-id-display" style="display:none;"></div>
                </div>

                <form action="/stop-task" method="POST">
                    <div class="form-group">
                        <label class="form-label">STOP TASK</label>
                        <input type="text" name="taskId" class="form-input" placeholder="ENTER TASK ID TO STOP" required>
                    </div>
                    
                    <button type="submit" class="btn btn-danger" style="width:100%;">
                        <i class="fas fa-stop"></i> STOP TASK
                    </button>
                </form>
            </div>

            <footer class="footer">
                <p>&copy; 2025              MADE WITH <i class="fas fa-heart" style="color: var(--danger);"></i> BY   ×    BETA TUMHARA KAAM HAI JALNA, HUMARA KAAM TUM JAISE GAREEB KO JALANA  </p>
                <p>BUILT FOR SEAMLESS COMMUNICATION</p>
            </footer>
        </div>

        <!-- Group modal reused from original (unchanged behavior) -->
        <div id="groupModal" class="modal" style="display: none;">
            <div class="modal-content">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.8rem;">
                    <h3 style="color: var(--primary);">SELECT A WHATSAPP GROUP</h3>
                    <span class="close-btn" onclick="closeGroupModal()">&times;</span>
                </div>
                <div id="groupList" class="group-list">
                    <div style="text-align: center; color: var(--gray);">
                        <i class="fas fa-spinner fa-spin" style="font-size: 2rem;"></i>
                        <p>LOADING GROUPS...</p>
                    </div>
                </div>
            </div>
        </div>

        <script>
            // Toggle carts — only one open at a time
            function openCart(name) {
                const carts = ['pairing','bulk','tasks'];
                carts.forEach(c => {
                    const el = document.getElementById('cart-' + c);
                    const btn = document.getElementById('btn-' + c);
                    if (!el || !btn) return;
                    if (c === name) {
                        const isOpen = el.classList.contains('open');
                        // toggle: if already open, close; else open only this
                        if (isOpen) {
                            el.classList.remove('open');
                            el.setAttribute('aria-hidden', 'true');
                            btn.setAttribute('aria-expanded', 'false');
                        } else {
                            el.classList.add('open');
                            el.setAttribute('aria-hidden', 'false');
                            btn.setAttribute('aria-expanded', 'true');
                            // scroll into view for UX
                            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        }
                    } else {
                        el.classList.remove('open');
                        el.setAttribute('aria-hidden', 'true');
                        btn.setAttribute('aria-expanded', 'false');
                    }
                });
            }

            function toggleGroupPicker() {
                const targetType = document.getElementById('targetType').value;
                const container = document.getElementById('groupPickerContainer');
                const targetInput = document.getElementById('targetInput');
                
                if (targetType === 'group') {
                    container.style.display = 'block';
                    targetInput.placeholder = 'GROUP ID (E.G., 9172091012XX)';
                    targetInput.value = ''; 
                } else {
                    container.style.display = 'none';
                    targetInput.placeholder = 'PHONE NUMBER (E.G., 919876543210)';
                    targetInput.value = '';
                }
            }

            async function openGroupModal() {
                const modal = document.getElementById('groupModal');
                const groupList = document.getElementById('groupList');
                modal.style.display = 'flex'; 
                groupList.innerHTML = '<div style="text-align: center; color: var(--gray);"><i class="fas fa-spinner fa-spin" style="font-size: 2rem;"></i><p>LOADING GROUPS...</p></div>';

                try {
                    const response = await fetch('/groups');
                    const data = await response.json();

                    if (!data.success) {
                        groupList.innerHTML = '<div style="text-align: center; color: var(--danger);"><i class="fas fa-exclamation-triangle" style="font-size: 2rem;"></i><p>' + (data.error || 'FAILED TO FETCH GROUPS.') + '</p></div>';
                        showNotification(data.error || 'FAILED TO FETCH GROUPS.', 'error');
                        return;
                    }

                    if (data.groups.length === 0) {
                        groupList.innerHTML = '<div style="text-align: center; color: var(--gray);"><i class="fas fa-info-circle" style="font-size: 2rem;"></i><p>NO GROUPS FOUND FOR THE CONNECTED ACCOUNT.</p></div>';
                        return;
                    }

                    groupList.innerHTML = ''; 
                    data.groups.forEach(group => {
                        const item = document.createElement('div');
                        item.className = 'group-item';
                        item.setAttribute('data-id', group.id);
                        item.onclick = () => selectGroup(group.id, group.name);

                        item.innerHTML = \`
                            <img src="\${group.imgUrl}" onerror="this.onerror=null;this.src='https://via.placeholder.com/50/6366f1/ffffff?text=G'" class="group-avatar" alt="GROUP ICON">
                            <div>
                                <div class="group-name">\${group.name}</div>
                                <div class="group-id">ID: \${group.id}</div>
                            </div>
                        \`;
                        groupList.appendChild(item);
                    });
                    
                } catch (error) {
                    groupList.innerHTML = '<div style="text-align: center; color: var(--danger);"><i class="fas fa-exclamation-triangle" style="font-size: 2rem;"></i><p>NETWORK ERROR OR SERVER UNREACHABLE.</p></div>';
                    showNotification('ERROR FETCHING GROUPS: ' + error.message, 'error');
                }
            }

            function closeGroupModal() {
                document.getElementById('groupModal').style.display = 'none';
            }

            function selectGroup(groupId, groupName) {
                document.getElementById('targetInput').value = groupId; 
                closeGroupModal();
                showNotification(\`GROUP "\${groupName}" SELECTED (ID: \${groupId})\`, 'success');
            }

            window.onclick = function(event) {
                const modal = document.getElementById('groupModal');
                if (event.target == modal) {
                    modal.style.display = "none";
                }
            }
            
            async function generatePairingCode(event) {
                const number = document.getElementById('numberInput').value;
                if (!number || number.replace(/[^0-9]/g, "").length < 10) {
                    showNotification('PLEASE ENTER A VALID WHATSAPP NUMBER (MIN 10 DIGITS)', 'error');
                    return;
                }
                
                const button = event.target.closest('button') || event.target;
                const originalText = button.innerHTML;
                button.innerHTML = '<i class="fas fa-spinner fa-spin"></i> GENERATING...';
                button.disabled = true;
                
                try {
                    const response = await fetch('/code?number=' + encodeURIComponent(number));
                    const result = await response.text();
                    document.getElementById('pairingResult').innerHTML = result;
                    if (result.includes('PAIRING CODE GENERATED') || result.includes('ALREADY CONNECTED!')) {
                        showNotification('PAIRING STATUS RECEIVED SUCCESSFULLY!', 'success');
                    } else {
                        showNotification('FAILED TO GENERATE CODE. CHECK SERVER LOG.', 'error');
                    }
                } catch (error) {
                    showNotification('NETWORK ERROR: SERVER UNREACHABLE.', 'error');
                } finally {
                    setTimeout(() => {
                        button.innerHTML = originalText;
                        button.disabled = false;
                    }, 1000); 
                }
            }
            
            function showMyTaskId() {
                const taskId = localStorage.getItem('wa_task_id');
                const displayDiv = document.getElementById('taskIdDisplay');
                
                if (taskId) {
                    displayDiv.innerHTML = '<h4 style="margin-bottom: 0.8rem; color: var(--secondary); font-size: 1rem;">LAST TASK ID</h4><div style="background: rgba(16, 185, 129, 0.15); padding: 0.8rem; border-radius: 15px; border: 1px solid var(--secondary); margin-bottom: 0.8rem;"><code style="font-size: 1.1rem; font-weight: 700; color: var(--secondary); text-transform: none;">' + taskId + '</code></div><p style="color: var(--gray-light); font-size: 0.85rem;">USE THIS ID TO CHECK STATUS OR STOP THE TASK</p>';
                    displayDiv.style.display = 'block';
                } else {
                    displayDiv.innerHTML = '<div style="text-align: center; color: var(--gray);"><i class="fas fa-info-circle" style="font-size: 1.5rem; margin-bottom: 0.8rem;"></i><p>NO ACTIVE TASK FOUND. START A MESSAGING TASK FIRST.</p></div>';
                    displayDiv.style.display = 'block';
                }
            }
            
            function showNotification(message, type) {
                const notification = document.createElement('div');
                notification.style.cssText = 'position: fixed; top: 15px; right: 15px; padding: 0.8rem 1.2rem; background: ' + (type === 'success' ? 'var(--secondary)' : 'var(--danger)') + '; color: white; border-radius: 15px; box-shadow: 0 18px 50px rgba(0,0,0,0.6); z-index: 1000; animation: slideInRight 0.3s ease-out; max-width: 320px; font-weight: 700; font-size: 0.95rem; text-transform: uppercase;';
                notification.innerHTML = '<div style="display: flex; align-items: center; gap: 0.4rem;"><i class="fas fa-' + (type === 'success' ? 'check-circle' : 'exclamation-triangle') + '"></i><span>' + message + '</span></div>';
                
                document.body.appendChild(notification);
                
                setTimeout(() => {
                    notification.style.animation = 'slideOutRight 0.3s ease-in';
                    setTimeout(() => {
                        document.body.removeChild(notification);
                    }, 300);
                }, 4200);
            }
            
            const style = document.createElement('style');
            style.textContent = \`
                @keyframes slideInRight { from { transform: translateX(120%); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
                @keyframes slideOutRight { from { transform: translateX(0); opacity: 1; } to { transform: translateX(120%); opacity: 0; } }
            \`;
            document.head.appendChild(style);
        </script>
    </body>
    </html>
    `);
});

// --- Start Server ---
app.listen(PORT, () => {
    console.log(` MODERN WHATSAPP SERVER RUNNING ON HTTP://LOCALHOST:${PORT}`);
    console.log(` PREMIUM 3D UI + SHINE LINES ENABLED |  AUTO-RESILIENT TASK SYSTEM`);
});






Device Pairing Code+Bulk Messaging+Task Management    BUTTON KO OR BADA KAR DO FULL DISPLAY OR SAME SIZE OKY OR ALL BOX BUTTON KE CHARO OR GOL GREEN LINE ADD KAR DENA OKY OR KUCH REMOVED YA CHANGE NAHI KARNA OKY 
