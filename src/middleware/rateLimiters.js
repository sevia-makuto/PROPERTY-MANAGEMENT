
const { rateLimit } = require("express-rate-limit");
const { slowDown } = require("express-slow-down");

// ==========================================
// GENERAL API RATE LIMITER
// ==========================================

const generalApiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,

    skip: (req) => req.method === "OPTIONS",

    message: {
        message: "Too many requests. Please try again later.",
    },
});

// ==========================================
// LOGIN RATE LIMITER
// ==========================================

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,

    skipSuccessfulRequests: true,

    skip: (req) => req.method === "OPTIONS",

    message: {
        message: "Too many unsuccessful login attempts. Please try again after 15 minutes.",
    },
});

// ==========================================
// PROGRESSIVE LOGIN DELAYS
// ==========================================

const loginSlowDown = slowDown({
    windowMs: 15 * 60 * 1000,
    delayAfter: 1,

    delayMs: (used) => {
        if (used === 2) return 2000;
        if (used === 3) return 5000;
        if (used === 4) return 10000;
        if (used >= 5) return 15000;

        return 0;
    },

    maxDelayMs: 15000,
    skipSuccessfulRequests: true,

    skip: (req) => req.method === "OPTIONS",
});

// ==========================================
// REGISTRATION RATE LIMITER
// ==========================================

const registrationLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,

    skip: (req) => req.method === "OPTIONS",

    message: {
        message: "Too many registration attempts. Please try again later.",
    },
});

// ==========================================
// FORGOT PASSWORD RATE LIMITER
// ==========================================

const forgotPasswordLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 3,
    standardHeaders: true,
    legacyHeaders: false,

    skip: (req) => req.method === "OPTIONS",

    message: {
        message: "Too many password reset requests. Please try again later.",
    },
});

// ==========================================
// RESET PASSWORD RATE LIMITER
// ==========================================

const resetPasswordLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,

    skip: (req) => req.method === "OPTIONS",

    message: {
        message: "Too many password reset attempts. Please try again later.",
    },
});

// ==========================================
// PUBLIC ENQUIRY RATE LIMITER
// Maximum 5 submissions per hour per IP.
// ==========================================

const publicEnquiryLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,

    skip: (req) => req.method === "OPTIONS",

    message: {
        message: "Too many enquiries have been submitted. Please try again later.",
    },
});

// ==========================================
// EXPORT MIDDLEWARE
// ==========================================

module.exports = {
    generalApiLimiter,
    loginLimiter,
    loginSlowDown,
    registrationLimiter,
    forgotPasswordLimiter,
    resetPasswordLimiter,
    publicEnquiryLimiter,
};
