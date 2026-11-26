import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import { createServer } from "http";
import { Server } from "socket.io";
import { connectDB } from "./config/db.js";
import { initSocket } from "./config/socket.js";
import { notFound, errorHandler } from "./middleware/error.js";
import { readCookies } from "./middleware/oauthCookies.js";

import authRoutes from "./routes/auth.js";
import rideRoutes from "./routes/rides.js";
import driverRoutes from "./routes/drivers.js";
import adminRoutes from "./routes/admin.js";
import crmRoutes from "./routes/crm.js";
import placeRoutes from "./routes/places.js";
import userRoutes from "./routes/users.js";
import paymentRoutes from "./routes/payments.js";
import notificationRoutes from "./routes/notifications.js";
import settingsRoutes from "./routes/settings.js";
import contentRoutes from "./routes/content.js";
import flightRoutes from "./routes/flights.js";
import contactRoutes from "./routes/contact.js";
import { initRedis } from "./config/redis.js";
import { stripeWebhook } from "./controllers/webhookController.js";
import { startScheduledRidePromoter, stopScheduledRidePromoter } from "./services/scheduledRideService.js";

dotenv.config();

// Fail fast rather than booting a server that cannot authenticate or persist.
// Access-token signing uses JWT_ACCESS_SECRET; MONGO_URI is the only required
// store. In production, placeholder secrets must never be accepted.
const requiredEnv = ['MONGO_URI', 'JWT_ACCESS_SECRET'];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);
if (missingEnv.length) {
  throw new Error(`Missing required environment variable(s): ${missingEnv.join(', ')}`);
}
if (
  process.env.NODE_ENV === 'production' &&
  String(process.env.JWT_ACCESS_SECRET).startsWith('change-me')
) {
  throw new Error('JWT_ACCESS_SECRET must be replaced before running in production');
}
if (process.env.NODE_ENV === 'production' && !process.env.STRIPE_SECRET_KEY) {
  console.warn('STRIPE_SECRET_KEY is unset — card payments will fail closed (cash still works).');
}
if (process.env.NODE_ENV === 'production' && !process.env.STRIPE_WEBHOOK_SECRET) {
  console.warn('STRIPE_WEBHOOK_SECRET is unset — Stripe webhook reconciliation is disabled.');
}

const app = express();

// Browser origins allowed to call the API. CLIENT_ORIGIN may hold a single
// origin (also used for emailed links) — it is first in the set. The brand's
// official domains are always allowed, and comma-separated extras can be
// appended (e.g. Vercel preview domains). A missing Origin header (curl,
// server-to-server) is passed through.
const allowedOrigins = [
  ...new Set(
    [
      process.env.CLIENT_ORIGIN || "http://localhost:5173",
      "https://rominalimousineservice.com",
      "https://www.rominalimousineservice.com",
    ]
      .flatMap((entry) => String(entry).split(",").map((s) => s.trim()).filter(Boolean))
      .filter(Boolean),
  ),
];
const corsOrigin = (origin, cb) => {
  if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
  cb(null, false);
};

// Behind a reverse proxy (nginx, Render, Vercel) set TRUST_PROXY=true so
// req.ip / rate-limit see the real client address.
app.set("trust proxy", process.env.TRUST_PROXY === "true" ? 1 : false);

app.use(helmet());
app.use(
  cors({
    origin: corsOrigin,
    credentials: true,
  }),
);
// Stripe signs the exact request bytes, so this route must receive a raw body
// before the JSON parser consumes it.
app.post("/api/webhooks/stripe", express.raw({ type: "application/json" }), stripeWebhook);
app.use(express.json({ limit: "1mb" }));
// Parses the Cookie header for the OAuth CSRF state. Hand-rolled rather than
// cookie-parser — two cookies, and the attributes matter more than the parsing.
app.use(readCookies);

// Rate limiting — production hardening.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_API || 600),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please try again later." },
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_AUTH || 60),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Please try again later." },
});
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(
    process.env.RATE_LIMIT_LOGIN ||
      (process.env.NODE_ENV === "production" ? 10 : 100),
  ),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many login attempts. Please wait a few minutes." },
});
// forgot-password and resend-verification each mint a token and send an email.
// The blanket auth limit (300/15min) is far too loose for an unauthenticated
// endpoint that can be pointed at someone else's mailbox.
const emailLinkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_EMAIL_LINK || 5),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please wait before requesting another email." },
});

// reset-password and verify-email redeem a token. These do not send mail, but a
// tight cap still stops token-guessing probes from a rotating IP pool.
const redeemLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_REDEEM || 30),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Please try again shortly." },
});

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_OTP || 5),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many SMS requests. Please wait a few minutes." },
});

// Endpoints that are either unauthenticated mail cannons, unauthenticated
// third-party proxies, or expensive per-call fan-outs. The global apiLimiter
// (3000/15min) is far too generous for these.
const quoteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_QUOTE || 5),
  message: { message: 'Too many quote requests. Please try again later.' },
});

// Nominatim's usage policy caps this at ~1 req/sec. The global limit let a
// single client hammer it hard enough to get this server IP blocked.
const placesLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_PLACES || 20),
  message: { message: 'Too many searches. Please slow down.' },
});

app.use("/api/contact/quote", quoteLimiter);
app.use("/api/places/search", placesLimiter);
app.use("/api", apiLimiter);
app.use("/api/auth", authLimiter);
app.use("/api/auth/login", loginLimiter);
app.use("/api/auth/otp/send", otpLimiter);
app.use("/api/auth/forgot-password", emailLinkLimiter);
app.use("/api/auth/resend-verification", emailLinkLimiter);
app.use("/api/auth/reset-password", redeemLimiter);
app.use("/api/auth/verify-email", redeemLimiter);

app.get("/api/health", (req, res) => res.json({ status: "ok" }));

app.use("/api/auth", authRoutes);
app.use("/api/rides", rideRoutes);
app.use("/api/drivers", driverRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/crm", crmRoutes);
app.use("/api/places", placeRoutes);
app.use("/api/users", userRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/content", contentRoutes);
app.use("/api/flights", flightRoutes);
app.use("/api/contact", contactRoutes);

app.use(notFound);
app.use(errorHandler);

const server = createServer(app);
const io = new Server(server, {
  cors: { origin: corsOrigin },
});

app.set("io", io);
initSocket(io);

const PORT = process.env.PORT || 5001;

connectDB().then(async () => {
  await initRedis().catch(() => {});
  server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    startScheduledRidePromoter(io);
  });
});

const shutdown = (signal) => {
  console.log(`${signal} received, shutting down`);
  stopScheduledRidePromoter();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Node 22+ makes an unhandled rejection fatal (crash, no log context). Log it
// explicitly so failures outside Express's asyncHandler are diagnosable, and
// let the process keep serving — PM2 would otherwise restart-loop on a
// recurring rejection.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  shutdown("uncaughtException");
});
