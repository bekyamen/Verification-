import fs from 'fs';
import path from 'path';
import logger from '../utils/logger';

export interface StoredBroadcastRecipient {
  userId: string;
  fullName: string;
  role: string;
  chatId: string;
  messageId?: number;
  success: boolean;
  error?: string;
  editedAt?: string;
}

export interface StoredBroadcast {
  id: string;
  message: string;
  targetAudience: 'ALL' | 'ADMINS' | 'CASHIER';
  senderId?: string;
  senderName: string;
  senderRole: string;
  orgName?: string;
  organizationId?: string;
  createdAt: string;
  updatedAt: string;
  editCount: number;
  totalTargeted: number;
  sentCount: number;
  failedCount: number;
  recipients: StoredBroadcastRecipient[];
}

const DATA_DIR = path.resolve(__dirname, '../../data');
const BROADCASTS_FILE = path.join(DATA_DIR, 'broadcasts.json');

// In-memory cache
let broadcastsCache: StoredBroadcast[] | null = null;

function ensureDataDir(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch (err: any) {
    logger.error(`[broadcast-store] Failed to create data dir: ${err.message}`);
  }
}

function loadBroadcasts(): StoredBroadcast[] {
  if (broadcastsCache !== null) {
    return broadcastsCache;
  }

  ensureDataDir();

  if (!fs.existsSync(BROADCASTS_FILE)) {
    broadcastsCache = [];
    return broadcastsCache;
  }

  try {
    const raw = fs.readFileSync(BROADCASTS_FILE, 'utf-8');
    broadcastsCache = JSON.parse(raw);
    if (!Array.isArray(broadcastsCache)) {
      broadcastsCache = [];
    }
  } catch (err: any) {
    logger.error(`[broadcast-store] Error reading broadcasts file: ${err.message}`);
    broadcastsCache = [];
  }

  return broadcastsCache;
}

function persistBroadcasts(): void {
  ensureDataDir();
  try {
    const data = broadcastsCache || [];
    fs.writeFileSync(BROADCASTS_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err: any) {
    logger.error(`[broadcast-store] Error persisting broadcasts file: ${err.message}`);
  }
}

export function saveBroadcastRecord(broadcast: StoredBroadcast): void {
  const list = loadBroadcasts();
  const existingIdx = list.findIndex((b) => b.id === broadcast.id);
  if (existingIdx >= 0) {
    list[existingIdx] = broadcast;
  } else {
    list.unshift(broadcast); // Newest first
  }
  persistBroadcasts();
}

export function getBroadcastRecord(id: string): StoredBroadcast | undefined {
  const list = loadBroadcasts();
  return list.find((b) => b.id === id);
}

export function listBroadcastRecords(organizationId?: string): StoredBroadcast[] {
  const list = loadBroadcasts();
  if (organizationId) {
    return list.filter((b) => !b.organizationId || b.organizationId === organizationId);
  }
  return [...list];
}

export function deleteBroadcastRecord(id: string): boolean {
  const list = loadBroadcasts();
  const idx = list.findIndex((b) => b.id === id);
  if (idx >= 0) {
    list.splice(idx, 1);
    persistBroadcasts();
    return true;
  }
  return false;
}

export function resetBroadcastStoreForTesting(): void {
  broadcastsCache = [];
}
