import './polyfills';
import dotenv from 'dotenv';
dotenv.config();   // ← must run BEFORE any module that reads process.env at load time

import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import path from 'path';
import apiRoutes from './routes/api.routes';
import authRoutes from './routes/auth.routes';
import miniappRoutes from './routes/miniapp.routes';
import cashiersRoutes from './routes/cashiers.routes';
import { billingRouter, adminBillingRouter } from './routes/billing.routes';
import { warmOcrWorkers, warmOcr } from './services/receiptParser.service';
import { warmPdf } from './services/verifyCBE';
import { warmPayProofConnection } from './services/payproof.service';
import { startBot, stopBot, getTelegramWebhookMiddleware, TELEGRAM_WEBHOOK_PATH } from './telegram/bot';
import { startQuotaScheduler, stopQuotaScheduler } from './services/quota.service';
import { startPaymentRetryScheduler } from './services/paymentVerification.service';


const app = express();
const port = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Health check (used by uptime monitors to keep service alive)
app.get('/api/health', (_req, res) => res.json({ status: 'ok', uptime: process.uptime() }));
app.post(TELEGRAM_WEBHOOK_PATH, getTelegramWebhookMiddleware());

// Mount API routes
app.use('/api', apiRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/miniapp', miniappRoutes);
app.use('/api/cashiers', cashiersRoutes);
app.use('/api/billing', billingRouter);
app.use('/api/admin/billing', adminBillingRouter);

// Serve Mini App static files
// In production (compiled): __dirname is dist/  so miniapp is at dist/miniapp
// In dev (tsx):             __dirname is src/    so miniapp is at src/miniapp

const miniappDir = path.join(__dirname, 'miniapp');
app.use(
  '/miniapp',
  express.static(miniappDir, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
    },
  })
);

// SPA fallback: serve index.html for any other /miniapp route
app.use('/miniapp', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(miniappDir, 'index.html'));
});

// Unhandled error management
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Something went wrong!', details: err.message });
});

let server: ReturnType<typeof app.listen> | null = null;
let isShuttingDown = false;

async function gracefulShutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[server] Received ${signal}, shutting down gracefully...`);
  const forceExitTimer = setTimeout(() => process.exit(0), 5_000);
  forceExitTimer.unref();

  await stopBot();
  stopQuotaScheduler();
  if (server) {
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
  } else {
    process.exit(0);
  }
}

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});

server = app.listen(port, () => {
  console.log(`CheckFlow ET Backend Engine running on port ${port}`);
  // Also listen on unix socket for local testing
  try {
    const fs = require('fs');
    const socketPath = '/tmp/express.sock';
    if (fs.existsSync(socketPath)) {
      fs.unlinkSync(socketPath);
    }
    app.listen(socketPath, () => {
      console.log(`CheckFlow ET Backend also listening on ${socketPath}`);
    });
  } catch (err: any) {
    console.warn(`Could not bind unix socket: ${err.message}`);
  }

  // Pre-warm Tesseract workers, PDF engine, and PayProof keep-alive connection in background
  warmOcrWorkers();
  warmOcr();
  warmPdf();
  warmPayProofConnection();
  // Start Telegram bot (long-polling) alongside Express
  startBot();
  startQuotaScheduler();
  startPaymentRetryScheduler();

  // ── Keep-alive ping (prevents Render free-tier spin-down) ────────────────
  // Render spins down free services after ~15 min of inactivity.
  // When the service sleeps the Telegram long-poll stops too.
  // We self-ping /api/health every 10 min to stay awake.
  const RENDER_URL = process.env.RENDER_EXTERNAL_URL;
  if (RENDER_URL) {
    const pingUrl = `${RENDER_URL}/api/health`;
    setInterval(async () => {
      try {
        const http = await import('node:http');
        const https = await import('node:https');
        const mod = pingUrl.startsWith('https') ? https : http;
        mod.get(pingUrl, (res) => {
          console.log(`[keep-alive] ping → ${res.statusCode}`);
        }).on('error', (e) => {
          console.warn(`[keep-alive] ping failed: ${e.message}`);
        });
      } catch { /* ignore */ }
    }, 10 * 60 * 1000); // every 10 minutes
    console.log(`[keep-alive] Self-ping enabled → ${pingUrl}`);
  }
});





