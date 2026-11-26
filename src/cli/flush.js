#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2 - Safe CLI Flush for Bot-Owned Agy Sessions (`npm run flush`)
 * Deletes ONLY conversation IDs recorded in data/bot.db (`bot_agy_sessions`).
 * Personal agy chats are never touched.
 */

import config from "../shared/config.js";
import { BotDatabase } from "../shared/db.js";
import { AgyHistoryCleaner } from "../agent-daemon/history-cleaner.js";

const db = new BotDatabase(config.botDbPath);
const cleaner = new AgyHistoryCleaner({ db, config });

const before = db.countUncleanedBotAgySessions();
const stats = cleaner.flushAll();
db.close();

console.log("[flush] Pembersihan history agy milik bot selesai:");
console.log(`  - Tercatat sebelumnya : ${before}`);
console.log(`  - Sesi dibersihkan    : ${stats.flushedSessions}`);
console.log(`  - Artefak dihapus     : ${stats.removedArtifacts}`);
console.log(`  - Sisa tercatat       : ${stats.remainingTracked}`);
console.log("  - Chat agy pribadimu tidak disentuh.");
