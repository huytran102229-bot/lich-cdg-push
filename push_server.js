<<<<<<< SEARCH
        const targetRoom = (roomId || "").trim();
        const allSubs = readSubscriptions();
        const targets = targetRoom
            ? allSubs.filter((item) => !item.roomId || item.roomId === targetRoom)
            : allSubs;
=======
        const targetRoom = (roomId || "").trim();
        const allSubs = readSubscriptions();
        const roomMatched = targetRoom
            ? allSubs.filter((item) => !item.roomId || item.roomId === targetRoom)
            : allSubs;
        const targets = roomMatched.length > 0 ? roomMatched : allSubs;
>>>>>>> REPLACE
<<<<<<< SEARCH
app.listen(PORT, () => {
=======
// Route test nhanh trực tiếp trên trình duyệt: /api/test-push
app.get("/api/test-push", async (req, res) => {
    try {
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
                    if (statusCode !== 404 && statusCode !== 410) activeSubs.push(item);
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
>>>>>>> REPLACE