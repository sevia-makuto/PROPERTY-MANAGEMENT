
const session = require("express-session");
const pgSession = require("connect-pg-simple")(session);
const pool = require("./db");

if (!process.env.SESSION_SECRET) {
    throw new Error("SESSION_SECRET is missing from .env");
}

const sessionMiddleware = session({
    store: new pgSession({
        pool,
        tableName: "user_sessions",
        createTableIfMissing: true,
    }),

    name: "manageasy.sid",
    secret: process.env.SESSION_SECRET,

    resave: false,
    saveUninitialized: false,

    cookie: {
        httpOnly: true,
        secure: false, // Local HTTP development only
        sameSite: "lax",
        maxAge: 1000 * 60 * 60 * 24,
    },
});

module.exports = sessionMiddleware;
