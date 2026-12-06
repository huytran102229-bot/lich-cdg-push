/**
 * ============================================================================
 * MÁY CHỦ ĐẨY THÔNG BÁO (WEB PUSH SERVER) — LỊCH LÀM VIỆC P. CHIẾT – ĐÓNG GÓI
 * ============================================================================
 * Chức năng:
 *   1. Cung cấp VAPID Public Key cho trình duyệt (Chrome/Android, Safari/iOS PWA, Edge/Windows).
 *   2. Lưu & quản lý danh sách thiết bị đã đăng ký nhận thông báo (/api/subscribe, /api/unsubscribe).
 *   3. Nhận sự kiện thay đổi lịch / đăng ký nghỉ & đổi ca (/api/notify) từ ứng dụng lịch
 *      và đẩy thông báo (Push Notification) tới TẤT CẢ điện thoại & máy tính đã đăng ký,
 *      kể cả khi ứng dụng lịch đã đóng hoàn toàn.
 *   4. Tự động dọn dẹp các subscription hết hạn (HTTP 404 / 410).
 */

"use strict";

const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

// Đường dẫn lưu danh sách thiết bị đăng ký & khóa VAPID
const DATA_DIR = path.join(__dirname, "data");
const SUBS_FILE = path.join(DATA_DIR, "subscriptions.json");
const VAPID_FILE = path.join(DATA_DIR, "vapid.json");

app.use(cors());
app.use(express.json({ limit: "1mb" }));

// Đảm bảo thư mục lưu trữ tồn tại
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

/**
 * Khởi tạo hoặc đọc cặp khóa VAPID (có thể truyền qua biến môi trường VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY)
 */
function loadOrCreateVapidKeys() {
    const envPub = process.env.VAPID_PUBLIC_KEY;
    const envPriv = process.env.VAPID_PRIVATE_KEY;
    const rawSubject = (process.env.VAPID_SUBJECT || "mailto:admin@chietdonggoi.local").trim();
    const subject = rawSubject.startsWith("mailto:") || rawSubject.startsWith("https://")
        ? rawSubject
        : ("mailto:" + rawSubject);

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

// Xem danh sách thiết bị đã đăng ký (ẩn một phần endpoint để bảo mật)
app.get("/api/devices", (req, res) => {
    const subs = readSubscriptions();
    const summary = subs.map((item, idx) => {
        const ep = (item.subscription && item.subscription.endpoint) || "";
        const isApple = ep.indexOf("push.apple.com") !== -1;
        return {
            index: idx + 1,
            userName: item.userName || "Thành viên",
            roomId: item.roomId || "",
            platform: isApple ? "iOS/Apple" : "Android/Web",
            updatedAt: item.updatedAt || ""
        };
    });
    res.json({ total: subs.length, devices: summary });
});

// Lấy VAPID Public Key cho client đăng ký Web Push
app.get("/api/vapid-public-key", (req, res) => {
    res.json({ publicKey: vapidConfig.publicKey });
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
        let failedCount = 0;
        const errors = [];
        const activeSubs = [];

        await Promise.all(
            allSubs.map(async (item) => {
                const shouldSend = targets.includes(item);
                if (!shouldSend) {
                    activeSubs.push(item);
                    return;
                }

                try {
                    await webpush.sendNotification(item.subscription, payload, {
                        TTL: 3600,
                        urgency: "high"
                    });
                    sentCount++;
                    activeSubs.push(item);
                } catch (err) {
                    const statusCode = err && err.statusCode;
                    const ep = (item.subscription && item.subscription.endpoint) || "";
                    const isApple = ep.indexOf("push.apple.com") !== -1;
                    failedCount++;
                    errors.push({
                        userName: item.userName || "Thành viên",
                        platform: isApple ? "iOS/Apple" : "Android/Web",
                        statusCode: statusCode || 0,
                        detail: (err && err.body) || (err && err.message) || "Unknown error"
                    });
                    // Mã 404 hoặc 410 nghĩa là thiết bị đã gỡ quyền / hết hạn subscription
                    if (statusCode === 404 || statusCode === 410) {
                        console.log("Xóa subscription hết hạn:", item.userName);
                    } else {
                        console.error("Lỗi gửi push tới", item.userName, statusCode, err.message || err);
                        activeSubs.push(item);
                    }
                }
            })
        );

        writeSubscriptions(activeSubs);

        return res.json({
            ok: true,
            sentCount,
            failedCount,
            errors,
            remainingDevices: activeSubs.length
        });
    } catch (err) {
        console.error("Lỗi /api/notify:", err);
        return res.status(500).json({ ok: false, message: "Lỗi máy chủ khi gửi thông báo đẩy." });
    }
});

app.listen(PORT, () => {
    console.log("==========================================================");
    console.log(`Máy chủ đẩy thông báo đang chạy tại: http://localhost:${PORT}`);
    console.log("VAPID Public Key:", vapidConfig.publicKey);
    console.log("==========================================================");
});