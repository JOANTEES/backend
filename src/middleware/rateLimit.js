const rateLimit = require("express-rate-limit");

// Per-IP limits for endpoints that are attractive to brute force or spam.
// `app.set("trust proxy", 1)` in index.js makes req.ip the real client IP
// behind Vercel's proxy.
function limiter({ windowMinutes, max, message }) {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message, errorCode: "RATE_LIMITED" },
  });
}

// Login / register / token refresh: slows password guessing.
const authLimiter = limiter({
  windowMinutes: 15,
  max: 20,
  message: "Too many attempts. Please wait a few minutes and try again.",
});

// Forgot / reset password: stops reset-email flooding and token guessing.
const passwordResetLimiter = limiter({
  windowMinutes: 60,
  max: 5,
  message: "Too many password reset requests. Please try again later.",
});

// Public forms (reviews, contact messages, flagging): stops spam floods.
const publicFormLimiter = limiter({
  windowMinutes: 60,
  max: 10,
  message: "Too many submissions. Please try again later.",
});

module.exports = { authLimiter, passwordResetLimiter, publicFormLimiter };
