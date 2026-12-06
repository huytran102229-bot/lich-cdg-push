"use strict";

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, "data");
const SUBS_FILE = path.join(DATA_DIR, "subscriptions.json");
const VAPID_FILE = path.join(DATA_DIR, "vapid.json");

app.use(cors());
app.use(express.json({ limit: "1mb" }));

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

function normalizeVapidKey(key) {
    return String(key || "").replace(/[^A-Za-z0-9\-_]/g, "").trim();
}

function base64UrlToBuffer(str) {
    const clean = normalizeVapidKey(str);
    const pad = "=".repeat((4 - (clean.length % 4)) % 4);
    const b64 = (clean + pad).replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(b64, "base64");
}

function bufferToBase64Url(buf) {
    return Buffer.from(buf)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

function normalizeSubject(rawSubject) {
    const fallback = "mailto:support@lichcdg.com";
    const s = String(rawSubject || "").trim();
    if (!s || s.endsWith(".local")) {
        return fallback;
    }
    if (s.startsWith("mailto:") || s.startsWith("https://")) {
        return s;
    }
    return "mailto:" + s;
}

function generateStrictVapidKeys() {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    const pubRaw = ecdh.getPublicKey(null, "uncompressed");
    const privRaw = ecdh.getPrivateKey(null);
    return {
        publicKey: bufferToBase64Url(pubRaw),
        privateKey: bufferToBase64Url(privRaw)
    };
}

function isValidVapidPair(publicKey, privateKey, subject) {
    const pub = normalizeVapidKey(publicKey);
    const priv = normalizeVapidKey(privateKey);
    if (!pub || !priv) return false;

    try {
        const pubBuf = base64UrlToBuffer(pub);
        const privBuf = base64UrlToBuffer(priv);
        if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) return false;
        if (privBuf.length !== 32) return false;

        const headers = webpush.getVapidHeaders(
            "https://web.push.apple.com",
            normalizeSubject(subject),
            pub,
            priv,
            "aes128gcm"
        );
        return Boolean(
            headers &&
            typeof headers.Authorization === "string" &&
            headers.Authorization.startsWith("vapid t=")
        );
    } catch (err) {
        return false;
    }
}

function loadOrCreateVapidKeys(forceRegenerate = false) {
    const subject = normalizeSubject(process.env.VAPID_SUBJECT);

    if (!forceRegenerate) {
        const envPub = normalizeVapidKey(process.env.VAPID_PUBLIC_KEY);
        const envPriv = normalizeVapidKey(process.env.VAPID_PRIVATE_KEY);
        if (envPub && envPriv && isValidVapidPair(envPub, envPriv, subject)) {
            return { publicKey: envPub, privateKey: envPriv, subject };
        }

        if (fs.existsSync(VAPID_FILE)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, "utf8"));
                const filePub = normalizeVapidKey(parsed && parsed.publicKey);
                const filePriv = normalizeVapidKey(parsed && parsed.privateKey);
                const fileSub = normalizeSubject(parsed && parsed.subject ? parsed.subject : subject);

                if (isValidVapidPair(filePub, filePriv, fileSub)) {
                    return { publicKey: filePub, privateKey: filePriv, subject: fileSub };
                }
            } catch (err) {
                console.error("Lỗi đọc vapid.json, sẽ tạo mới:", err.message);
            }
        }
    }

    const generated = generateStrictVapidKeys();
    const record = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject
    };

    try {
        fs.writeFileSync(VAPID_FILE, JSON.stringify(record, null, 2), "utf8");
    } catch (err) {
        console.error("Không ghi được vapid.json ra đĩa:", err.message);
    }

    return record;
}

let vapidConfig = loadOrCreateVapidKeys(false);

function applyVapidDetails(cfg) {
    webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
}

function rotateVapidConfig() {
    vapidConfig = loadOrCreateVapidKeys(true);
    applyVapidDetails(vapidConfig);
    return vapidConfig;
}

applyVapidDetails(vapidConfig);

function readSubscriptions() {
    if (!fs.existsSync(SUBS_FILE)) return [];
    try {
        const raw = fs.readFileSync(SUBS_FILE, "utf8");
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
        console.error("Lỗi đọc subscriptions.json:", err.message);
        return [];
    }
}

function writeSubscriptions(list) {
    try {
        fs.writeFileSync(SUBS_FILE, JSON.stringify(list, null, 2), "utf8");
    } catch (err) {
        console.error("Lỗi ghi subscriptions.json:", err.message);
    }
}

function getEndpointOrigin(endpoint) {
    try {
        return new URL(String(endpoint || "")).origin;
    } catch (err) {
        return "https://web.push.apple.com";
    }
}

async function sendToSubscriptions(items, buildPayloadForItem, cfg) {
    let sentCount = 0;
    const errors = [];
    const expiredEndpoints = new Set();

    await Promise.all(
        items.map(async (item) => {
            if (!item || !item.subscription || !item.subscription.endpoint) return;

            const audience = getEndpointOrigin(item.subscription.endpoint);
            const vapidHeaders = webpush.getVapidHeaders(
                audience,
                cfg.subject,
                cfg.publicKey,
                cfg.privateKey,
                "aes128gcm"
            );

            const payloadStr = typeof buildPayloadForItem === "function"
                ? buildPayloadForItem(item)
                : String(buildPayloadForItem || "");

            try {
                await webpush.sendNotification(item.subscription, payloadStr, {
                    TTL: 3600,
                    urgency: "high",
                    headers: vapidHeaders,
                    vapidDetails: {
                        subject: cfg.subject,
                        publicKey: cfg.publicKey,
                        privateKey: cfg.privateKey
                    }
                });
                sentCount++;
            } catch (err) {
                const statusCode = err && err.statusCode ? err.statusCode : 0;
                const detail = (err && err.body) || (err && err.message) || "Unknown error";
                errors.push({
                    userName: item.userName || "Thành viên",
                    platform: audience.includes("apple.com") ? "Apple/iOS" : "FCM/Android",
                    statusCode,
                    detail: String(detail)
                });

                if (statusCode === 404 || statusCode === 410) {
                    expiredEndpoints.add(item.subscription.endpoint);
                }
            }
        })
    );

    return { sentCount, errors, expiredEndpoints };
}

app.get("/", (req, res) => {
    const subs = readSubscriptions();
    res.json({
        service: "P. Chiết – Đóng Gói Web Push Server",
        status: "running",
        subscribedDevices: subs.length,
        vapidSubject: vapidConfig.subject,
        timestamp: new Date().toISOString()
    });
});

app.get("/api/vapid-public-key", (req, res) => {
    applyVapidDetails(vapidConfig);
    res.json({ publicKey: vapidConfig.publicKey });
});

app.get("/api/reset-vapid", (req, res) => {
    try {
        const fresh = rotateVapidConfig();
        return res.json({
            ok: true,
            message: "Đã tạo mới cặp khóa VAPID chuẩn P-256. Vui lòng bấm '🔔 Bật thông báo' lại trên điện thoại.",
            publicKey: fresh.publicKey
        });
    } catch (err) {
        return res.status(500).json({ ok: false, message: err.message });
    }
});

app.post("/api/subscribe", (req, res) => {
    try {
        const { subscription, roomId, userName, deviceLabel } = req.body || {};
        if (!subscription || !subscription.endpoint || !subscription.keys) {
            return res.status(400).json({ ok: false, message: "Subscription không hợp lệ." });
        }

        const subs = readSubscriptions();
        const entry = {
            subscription,
            roomId: String(roomId || "p-chiet-dong-goi-main").trim(),
            userName: String(userName || "Thành viên").trim(),
            deviceLabel: String(deviceLabel || "Thiết bị").trim(),
            unreadPushCount: 0,
            updatedAt: new Date().toISOString()
        };

        const idx = subs.findIndex(
            (item) => item && item.subscription && item.subscription.endpoint === subscription.endpoint
        );
        if (idx !== -1) {
            entry.unreadPushCount = Number(subs[idx].unreadPushCount) || 0;
            subs[idx] = entry;
        } else {
            subs.push(entry);
        }

        writeSubscriptions(subs);
        return res.json({
            ok: true,
            message: "Đã đăng ký nhận thông báo đẩy thành công.",
            totalDevices: subs.length
        });
    } catch (err) {
        console.error("Lỗi /api/subscribe:", err);
        return res.status(500).json({ ok: false, message: "Lỗi máy chủ khi lưu thiết bị." });
    }
});

// Đặt lại số thông báo chưa đọc trên icon app về 0 khi người dùng mở app
app.post("/api/clear-badge", (req, res) => {
    try {
        const { endpoint, roomId } = req.body || {};
        const subs = readSubscriptions();
        let changed = false;

        subs.forEach((item) => {
            if (!item) return;
            const matchEndpoint = endpoint && item.subscription && item.subscription.endpoint === endpoint;
            const matchRoom = !endpoint && roomId && item.roomId === String(roomId).trim();
            if (matchEndpoint || matchRoom) {
                item.unreadPushCount = 0;
                changed = true;
            }
        });

        if (changed) writeSubscriptions(subs);
        return res.json({ ok: true, unreadPushCount: 0 });
    } catch (err) {
        return res.status(500).json({ ok: false });
    }
});

app.post("/api/unsubscribe", (req, res) => {
    try {
        const { endpoint } = req.body || {};
        if (!endpoint) {
            return res.status(400).json({ ok: false, message: "Thiếu endpoint." });
        }
        const subs = readSubscriptions().filter(
            (item) => !(item && item.subscription && item.subscription.endpoint === endpoint)
        );
        writeSubscriptions(subs);
        return res.json({ ok: true, totalDevices: subs.length });
    } catch (err) {
        return res.status(500).json({ ok: false, message: "Lỗi hủy đăng ký." });
    }
});

app.post("/api/notify", async (req, res) => {
    try {
        const { title, body, roomId, url, tag } = req.body || {};
        if (!title && !body) {
            return res.status(400).json({ ok: false, message: "Thiếu nội dung thông báo." });
        }

        applyVapidDetails(vapidConfig);
        const allSubs = readSubscriptions();
        const targetRoom = String(roomId || "").trim();
        const targetSet = new Set(
            targetRoom
                ? allSubs.filter((item) => !item.roomId || item.roomId === targetRoom)
                : allSubs
        );

        const targets = allSubs.filter((item) => targetSet.has(item));
        targets.forEach((item) => {
            item.unreadPushCount = (Number(item.unreadPushCount) || 0) + 1;
        });

        const batch = await sendToSubscriptions(
            targets,
            (item) => JSON.stringify({
                title: title || "Cập nhật Lịch Làm Việc P. Chiết – Đóng Gói",
                body: body || "Có thay đổi mới trên lịch làm việc.",
                url: url || "./",
                tag: tag || "pcdg_schedule_push",
                badgeCount: Number(item.unreadPushCount) || 1,
                sentAt: Date.now()
            }),
            vapidConfig
        );

        const keptSubs = allSubs.filter(
            (item) => !(item && item.subscription && batch.expiredEndpoints.has(item.subscription.endpoint))
        );
        writeSubscriptions(keptSubs);

        return res.json({
            ok: true,
            sentCount: batch.sentCount,
            remainingDevices: keptSubs.length,
            errors: batch.errors
        });
    } catch (err) {
        console.error("Lỗi /api/notify:", err);
        return res.status(500).json({ ok: false, message: "Lỗi máy chủ khi gửi thông báo đẩy." });
    }
});

app.get("/api/test-push", async (req, res) => {
    try {
        applyVapidDetails(vapidConfig);
        const allSubs = readSubscriptions();
        if (!allSubs.length) {
            return res.json({
                ok: false,
                message: "Chưa có thiết bị nào đăng ký trên máy chủ (total = 0)."
            });
        }

        allSubs.forEach((item) => {
            item.unreadPushCount = (Number(item.unreadPushCount) || 0) + 1;
        });

        const batch = await sendToSubscriptions(
            allSubs,
            (item) => JSON.stringify({
                title: "Thử thông báo P. Chiết – Đóng Gói",
                body: "Kết nối đẩy thông báo tới điện thoại thành công!",
                url: "./",
                tag: "pcdg_test_push",
                badgeCount: Number(item.unreadPushCount) || 1,
                sentAt: Date.now()
            }),
            vapidConfig
        );

        const keptSubs = allSubs.filter(
            (item) => !(item && item.subscription && batch.expiredEndpoints.has(item.subscription.endpoint))
        );
        writeSubscriptions(keptSubs);

        return res.json({
            ok: true,
            sentCount: batch.sentCount,
            totalTried: allSubs.length,
            errors: batch.errors
        });
    } catch (err) {
        return res.status(500).json({ ok: false, message: err.message });
    }
});

app.listen(PORT, () => {
    console.log("==========================================================");
    console.log(`Máy chủ đẩy thông báo đang chạy tại cổng: ${PORT}`);
    console.log("VAPID Subject:", vapidConfig.subject);
    console.log("VAPID Public Key:", vapidConfig.publicKey);
    console.log("==========================================================");
});