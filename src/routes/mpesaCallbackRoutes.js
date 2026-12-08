
const express = require("express");

const {
    processMpesaCallback,
} = require("../services/mpesaCallbackService");

const router = express.Router();

router.post("/callback", async (req, res) => {
    try {
        const result = await processMpesaCallback(req.body);

        console.log("M-Pesa callback processed:", {
            status: result.status,
            duplicate: result.duplicate,
            paymentId: result.paymentId,
        });

        return res.status(200).json({
            ResultCode: 0,
            ResultDesc: "Accepted",
        });
    } catch (error) {
        console.error("M-Pesa callback processing failed:", error.message);

        return res.status(error.statusCode || 500).json({
            ResultCode: 1,
            ResultDesc: "Callback processing failed",
        });
    }
});

module.exports = router;
