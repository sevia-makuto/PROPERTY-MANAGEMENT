
const { csrfSync } = require("csrf-sync");

// Configure synchroniser-token CSRF protection.
// The token is stored inside the existing Express session.
const {
    generateToken,
    csrfSynchronisedProtection,
} = csrfSync();

module.exports = {
    generateToken,
    csrfSynchronisedProtection,
};
