
async function processMpesaCallback(payload) {
    const callback = payload?.Body?.stkCallback;

    if (!callback) {
        const error = new Error("Invalid M-Pesa callback structure");
        error.statusCode = 400;
        throw error;
    }

    console.log("\n========== M-PESA CALLBACK ==========");
    console.log("Merchant Request ID:", callback.MerchantRequestID);
    console.log("Checkout Request ID:", callback.CheckoutRequestID);
    console.log("Result Code:", callback.ResultCode);
    console.log("Result Description:", callback.ResultDesc);
    console.log("=====================================\n");

    // This stage only receives and acknowledges callbacks.
    // We will implement payment verification and database updates later.

    return {
        status: callback.ResultCode === 0 ? "success" : "failed",
        duplicate: false,
        paymentId: null,
    };
}

module.exports = {
    processMpesaCallback,
};
