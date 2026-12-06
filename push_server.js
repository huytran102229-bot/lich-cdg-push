"use strict";

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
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

function loadOrCreateVapidKeys() {
    const envPub = process.env.VAPID_PUBLIC_KEY;
    const envPriv = process.env.VAPID_PRIVATE_KEY;
    const subject = process.env.VAPID_SUBJECT || "mailto:admin@chietdonggoi.local";

    if (envPub && envPriv) {
        return { publicKey: envPub, privateKey: envPriv, subject };
    }

    if (fs.existsSync(VAPID_FILE)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, "utf8"));
            if (parsed && parsed.publicKey && parsed.privateKey) {
                return {
                    publicKey: parsed.publicKey,
                    privateKey: parsed.privateKey,
                    subject: parsed.subject || subject
                };
            }
        } catch (err) {
            console.error("Lỗi đọc vapid.json, sẽ tạo mới:", err.message);
        }
    }

    const generated = webpush.generateVAPIDKeys();
    const record = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject
    };
    fs.writeFileSync(VAPID_FILE, JSON.stringify(record, null, 2), "utf8");
    return record;
}

const vapidConfig = loadOrCreateVapidKeys();
webpush.setVapidDetails(
    vapidConfig.subject,
    vapidConfig.publicKey,
    vapidConfig.privateKey
);

/**
 * Kiểm tra xem cặp khóa VAPID hiện tại có thể ký token hợp lệ hay không
 */
function isValidVapidPair(publicKey, privateKey, subject) {
    if (!publicKey || !privateKey) return false;
    try {
        const headers = webpush.getVapidHeaders(
            "https://web.push.apple.com",
            subject || "mailto:admin@chietdonggoi.local",
            publicKey,
            privateKey,
            "aes128gcm"
        );
        return Boolean(headers && headers.Authorization);
    } catch (e) {
        return false;
    }
}

/**
 * Khởi tạo hoặc đọc cặp khóa VAPID (có thể truyền qua biến môi trường VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY)
 */
function loadOrCreateVapidKeys(forceRegenerate = false) {
    const envPub = (process.env.VAPID_PUBLIC_KEY || "").trim();
    const envPriv = (process.env.VAPID_PRIVATE_KEY || "").trim();
    const subject = (process.env.VAPID_SUBJECT || "mailto:admin@chietdonggoi.local").trim();

    if (!forceRegenerate && envPub && envPriv && isValidVapidPair(envPub, envPriv, subject)) {
        return { publicKey: envPub, privateKey: envPriv, subject };
    }

    if (!forceRegenerate && fs.existsSync(VAPID_FILE)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(VAPID_FILE, "utf8"));
            if (parsed && parsed.publicKey && parsed.privateKey) {
                const candidateSub = (parsed.subject || subject).trim();
                if (isValidVapidPair(parsed.publicKey, parsed.privateKey, candidateSub)) {
                    return {
                        publicKey: parsed.publicKey.trim(),
                        privateKey: parsed.privateKey.trim(),
                        subject: candidateSub
                    };
                }
            }
        } catch (err) {
            console.error("Lỗi đọc vapid.json, sẽ tạo mới:", err.message);
        }
    }

    const generated = webpush.generateVAPIDKeys();
    const record = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject
    };
    fs.writeFileSync(VAPID_FILE, JSON.stringify(record, null, 2), "utf8");
    return record;
}

let vapidConfig = loadOrCreateVapidKeys(false);
webpush.setVapidDetails(
    vapidConfig.subject,
    vapidConfig.publicKey,
    vapidConfig.privateKey
);

/**
 * Đọc / Lưu danh sách subscription của các điện thoại và máy tính
 */
function readSubscriptions() {
    if (!fs.existsSync(SUBS_FILE)) return [];
    try {
        const raw = fs.readFileSync(SUBS_FILE, "utf8");
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list : [];
    } catch (err) {
        console.error("Lỗi đọc subscriptions.json:", err.message);
        return [];
    }
}

function writeSubscriptions(list) {
    fs.writeFileSync(SUBS_FILE, JSON.stringify(list, null, 2), "utf8");
}

// Trang kiểm tra trạng thái máy chủ
app.get("/", (req, res) => {
    const subs = readSubscriptions();
    res.json({
        service: "P. Chiết – Đóng Gói Web Push Server",
        status: "running",
        subscribedDevices: subs.length,
        timestamp: new Date().toISOString()
    });
});

// Lấy VAPID Public Key cho client đăng ký Web Push
app.get("/api/vapid-public-key", (req, res) => {
    res.json({ publicKey: vapidConfig.publicKey });
});

// Ép tạo lại cặp khóa VAPID sạch nếu gặp BadJwtToken
app.get("/api/reset-vapid", (req, res) => {
    try {
        vapidConfig = loadOrCreateVapidKeys(true);
        webpush.setVapidDetails(
            vapidConfig.subject,
            vapidConfig.publicKey,
            vapidConfig.privateKey
        );
        return res.json({
            ok: true,
            message: "Đã tạo mới cặp khóa VAPID hợp lệ. Hãy bấm '🔔 Bật thông báo' lại trên điện thoại.",
            publicKey: vapidConfig.publicKey
        });
    } catch (err) {
        return res.status(500).json({ ok: false, message: err.message });
    }
});

// Đăng ký thiết bị nhận thông báo đẩy
app.post("/api/subscribe", (req, res) => {
    try {
        const { subscription, roomId, userName, deviceLabel } = req.body || {};
        if (!subscription || !subscription.endpoint || !subscription.keys) {
            return res.status(400).json({ ok: false, message: "Subscription không hợp lệ." });
        }

        const subs = readSubscriptions();
        const normalizedRoom = (roomId || "p-chiet-dong-goi-main").trim();
        const nowIso = new Date().toISOString();

        const entry = {
            subscription,
            roomId: normalizedRoom,
            userName: userName || "Thành viên",
            deviceLabel: deviceLabel || "Thiết bị",
            updatedAt: nowIso
        };

        const existingIdx = subs.findIndex(
            (item) => item.subscription && item.subscription.endpoint === subscription.endpoint
        );

        if (existingIdx !== -1) {
            subs[existingIdx] = entry;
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
            (item) => item.subscription && item.subscription.endpoint !== endpoint
        );
        writeSubscriptions(subs);
        return res.json({ ok: true, totalDevices: subs.length });
    } catch (err) {
        return res.status(500).json({ ok: false, message: "Lỗi hủy đăng ký." });
    }
});

// Gửi thông báo đẩy tới các thiết bị khi có thay đổi lịch / đơn nghỉ & đổi ca
app.post("/api/notify", async (req, res) => {
    try {
        const { title, body, roomId, url, tag } = req.body || {};
        if (!title && !body) {
            return res.status(400).json({ ok: false, message: "Thiếu nội dung thông báo." });
        }

        const targetRoom = (roomId || "").trim();
        const allSubs = readSubscriptions();
        const targets = targetRoom
            ? allSubs.filter((item) => !item.roomId || item.roomId === targetRoom)
            : allSubs;

        const payload = JSON.stringify({
            title: title || "Cập nhật Lịch Làm Việc P. Chiết – Đóng Gói",
            body: body || "Có thay đổi mới trên lịch làm việc.",
            url: url || "/",
            tag: tag || "pcdg_schedule_push",
            sentAt: Date.now()
        });

        let sentCount = 0;
        const errors = [];
        const activeSubs = [];

        await Promise.all(
            allSubs.map(async (item) => {
                if (!targets.includes(item)) {
                    activeSubs.push(item);
                    return;
                }

                try {
                    await webpush.sendNotification(item.subscription, payload, { TTL: 3600, urgency: "high" });
                    sentCount++;
                    activeSubs.push(item);
                } catch (err) {
                    const statusCode = err && err.statusCode;
                    errors.push({
                        userName: item.userName,
                        statusCode: statusCode || 0,
                        detail: (err && err.body) || (err && err.message) || "Unknown error"
                    });
                    if (statusCode !== 404 && statusCode !== 410) {
                        activeSubs.push(item);
                    }
                }
            })
        );

        writeSubscriptions(activeSubs);

        return res.json({
            ok: true,
            sentCount,
            remainingDevices: activeSubs.length,
            errors
        });
    } catch (err) {
        console.error("Lỗi /api/notify:", err);
        return res.status(500).json({ ok: false, message: "Lỗi máy chủ khi gửi thông báo đẩy." });
    }
});

// Route kiểm tra gửi Push trực tiếp trên trình duyệt: /api/test-push
app.get("/api/test-push", async (req, res) => {
    try {
        // Đảm bảo vapidDetails luôn khớp cặp khóa hiện tại trước khi gửi
        webpush.setVapidDetails(
            vapidConfig.subject,
            vapidConfig.publicKey,
            vapidConfig.privateKey
        );

        const allSubs = readSubscriptions();
        if (!allSubs.length) {
            return res.json({ ok: false, message: "Chưa có thiết bị nào đăng ký trên máy chủ (total = 0)." });
        }

        const payload = JSON.stringify({
            title: "Thử thông báo P. Chiết – Đóng Gói",
            body: "Kết nối đẩy thông báo tới iPhone/Android thành công!",
            url: "/",
            tag: "pcdg_test_push",
            sentAt: Date.now()
        });

        let sentCount = 0;
        const errors = [];
        const activeSubs = [];

        await Promise.all(
            allSubs.map(async (item) => {
                try {
                    await webpush.sendNotification(item.subscription, payload, {
                        TTL: 3600,
                        urgency: "high",
                        vapidDetails: {
                            subject: vapidConfig.subject,
                            publicKey: vapidConfig.publicKey,
                            privateKey: vapidConfig.privateKey
                        }
                    });
                    sentCount++;
                    activeSubs.push(item);
                } catch (err) {
                    const statusCode = err && err.statusCode;
                    errors.push({
                        userName: item.userName,
                        statusCode: statusCode || 0,
                        detail: (err && err.body) || (err && err.message) || "Unknown error"
                    });
                    if (statusCode !== 404 && statusCode !== 410) {
                        activeSubs.push(item);
                    }
                }
            })
        );

        writeSubscriptions(activeSubs);
        return res.json({ ok: true, sentCount, totalTried: allSubs.length, errors });
    } catch (err) {
        return res.status(500).json({ ok: false, message: err.message });
    }
});

app.listen(PORT, () => {
    console.log("==========================================================");
    console.log(`Máy chủ đẩy thông báo đang chạy tại: http://localhost:${PORT}`);
    console.log("VAPID Public Key:", vapidConfig.publicKey);
    console.log("==========================================================");
});