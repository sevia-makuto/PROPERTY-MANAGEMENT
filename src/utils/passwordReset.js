
const crypto = require("crypto");

// Generate a cryptographically secure random token
function generateResetToken() {
    return crypto.randomBytes(32).toString("hex");
}

// Convert the raw token into a SHA-256 hash
function hashResetToken(token) {
    return crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");
}

module.exports = {
    generateResetToken,
    hashResetToken,
};
