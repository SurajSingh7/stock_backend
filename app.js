import express from "express";
import mongoose from "mongoose";
import dotenv from "dotenv";
import cors from "cors";
import cookieParser from "cookie-parser";
import path from "path";

import stockRoutes from "./routes/v1.stock.routes.js";
import internalRoutes from "./routes/internal.routes.js";
import publicApiRoutes from "./routes/public.api.routes.js";
import { seedModules } from "./seeders/stock.module.seeder.js";
import { multerErrorHandler } from "./helpers/stock.upload.helper.js";
import { startAlertWorker } from "./services/stock.alert.worker.js";
import { startWebhookWorker } from "./services/stock.api.webhook.service.js";

dotenv.config();

const app = express();


// CORS
app.use(
  cors({
    origin: (origin, callback) => {
      callback(null, origin || true);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);


app.use(express.json());
app.use(cookieParser());


// ✅ ADD THIS BEFORE ROUTES
app.use(
  "/uploads",
  express.static(
    path.join(process.cwd(), "uploads")
  )
);


// Health check
app.get("/", (req, res) =>
  res.json({
    status: "Stock API running",
  })
);


// APIs
app.use("/api/v1/stock", stockRoutes);

// Service-to-service only — never hit from a browser (see verifyInternalServiceKey).
app.use("/internal", internalRoutes);

// Public API for API clients (Administration → API Access): a key per client,
// with its own permissions, rate limit and request log. Has its own 404.
app.use("/api/public/v1", publicApiRoutes);

// Multer errors (file too large / wrong type) bypass the controller's
// try/catch entirely — must be mounted here to turn them into a clean 400
// instead of Express's default HTML error page.
app.use(multerErrorHandler);

// 404 always last
app.use((req, res) =>
  res.status(404).json({
    success: false,
    message: "Route not found",
  })
);


mongoose
.connect(process.env.MONGO_URI)
.then(async () => {
  console.log("✅ MongoDB connected");

  await seedModules();

  // Alerts & Escalations: sender, WhatsApp status poll, escalation checker.
  startAlertWorker();

  // Webhooks to API clients (e.g. the NOC website): sends queued notices, retries failures.
  startWebhookWorker();

  app.listen(process.env.PORT || 5000, () => {
    console.log(
      `🚀 Server running on http://localhost:${process.env.PORT || 5000}`
    );
  });
})
.catch((err) => {
  console.error(
    "❌ DB connection failed:",
    err.message
  );
  process.exit(1);
});