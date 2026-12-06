"use strict";

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

// Đường dẫn lưu dữ liệu tạm của máy chủ (subscriptions và cặp khóa VAPID)
const DATA_DIR = path.join(__dirname, "data");
const SUBS_FILE = path.join(DATA_DIR, "subscriptions.json");
const VAPID_FILE = path.join(DATA_DIR, "vapid.json");

app.use(cors());
app.use(express.json({ limit: "1mb" }));

// Tạo thư mục data nếu chưa tồn tại
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

/**
 * Chuẩn hóa khóa VAPID base64url, loại bỏ khoảng trắng hoặc ký tự lạ
 */
function normalizeVapidKey(key) {
    return String(key || "").replace(/[^A-Za-z0-9\-_]/g, "").trim();
}

/**
 * Chuyển chuỗi base64url sang Buffer
 */
function base64UrlToBuffer(str) {
    const clean = normalizeVapidKey(str);
    const pad = "=".repeat((4 - (clean.length % 4)) % 4);
    const b64 = (clean + pad).replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(b64, "base64");
}

/**
 * Chuyển Buffer sang chuỗi base64url chuẩn RFC 7515
 */
function bufferToBase64Url(buf) {
    return Buffer.from(buf)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

/**
 * Chuẩn hóa subject VAPID (Apple Web Push yêu cầu mailto: hoặc https:// hợp lệ)
 */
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

/**
 * Tạo cặp khóa VAPID đường cong prime256v1 (P-256) chuẩn cho Web Push & APNs
 * - Public key: 65 bytes uncompressed point (0x04 || X(32) || Y(32))
 * - Private key: 32 bytes scalar D
 */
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

/**
 * Xác thực cặp khóa VAPID có đúng định dạng P-256 và ký được header VAPID hợp lệ
 */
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

/**
 * Tải cặp khóa VAPID từ biến môi trường / file hoặc tạo mới nếu chưa có / không hợp lệ
 */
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

/**
 * Đọc / ghi danh sách thiết bị đã đăng ký nhận Web Push
 */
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

/**
 * Xác định audience (aud) chuẩn từ endpoint của từng thiết bị
 */
function getEndpointOrigin(endpoint) {
    try {
        return new URL(String(endpoint || "")).origin;
    } catch (err) {
        return "https://web.push.apple.com";
    }
}

/**
 * Gửi thông báo tới một danh sách subscription với cấu hình VAPID cụ thể
 */
async function sendToSubscriptions(items, payloadStr, cfg) {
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

// Kiểm tra trạng thái máy chủ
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

// Trả về VAPID Public Key cho trình duyệt / PWA đăng ký Push
app.get("/api/vapid-public-key", (req, res) => {
    applyVapidDetails(vapidConfig);
    res.json({ publicKey: vapidConfig.publicKey });
});

// Tạo lại cặp khóa VAPID sạch khi cần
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

// Đăng ký thiết bị mới hoặc cập nhật subscription hiện có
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
            updatedAt: new Date().toISOString()
        };

        const idx = subs.findIndex(
            (item) => item && item.subscription && item.subscription.endpoint === subscription.endpoint
        );
        if (idx !== -1) {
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

// Hủy đăng ký thiết bị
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

// Gửi thông báo đẩy tới các thiết bị trong phòng
app.post("/api/notify", async (req, res) => {
    try {
        const { title, body, roomId, url, tag } = req.body || {};
        if (!title && !body) {
            return res.status(400).json({ ok: false, message: "Thiếu nội dung thông báo." });
        }

        applyVapidDetails(vapidConfig);
        const allSubs = readSubscriptions();
        const targetRoom = String(roomId || "").trim();
        const targets = targetRoom
            ? allSubs.filter((item) => !item.roomId || item.roomId === targetRoom)
            : allSubs;

        const payloadStr = JSON.stringify({
            title: title || "Cập nhật Lịch Làm Việc P. Chiết – Đóng Gói",
            body: body || "Có thay đổi mới trên lịch làm việc.",
            url: url || "./",
            tag: tag || "pcdg_schedule_push",
            sentAt: Date.now()
        });

        const batch = await sendToSubscriptions(targets, payloadStr, vapidConfig);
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

// Kiểm tra gửi thông báo đẩy trực tiếp qua trình duyệt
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

        const payloadStr = JSON.stringify({
            title: "Thử thông báo P. Chiết – Đóng Gói",
            body: "Kết nối đẩy thông báo tới điện thoại thành công!",
            url: "./",
            tag: "pcdg_test_push",
            sentAt: Date.now()
        });

        const batch = await sendToSubscriptions(allSubs, payloadStr, vapidConfig);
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