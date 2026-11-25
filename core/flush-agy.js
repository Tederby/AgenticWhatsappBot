#!/usr/bin/env node
/**
 * AgenticWhatsappBot - Safe CLI Flush for Bot-Owned Agy Sessions
 *
 * Cleans up ONLY conversation IDs recorded in logs/bot-agy-sessions.json
 * across ~/.gemini/antigravity-cli/{brain,conversations,annotations}.
 * Never touches the owner's personal agy chats.
 *
 * Usage:
 *   npm run flush
 *   node core/flush-agy.js
 */

import { flushBotAgySessions, getTrackedBotSessionCount } from "./agy-runner.js";

const before = getTrackedBotSessionCount();
const stats = flushBotAgySessions();

console.log("[flush-agy] Bot-owned agy history flush complete:");
console.log(`  - Tracked before   : ${before}`);
console.log(`  - Flushed sessions : ${stats.flushedSessions}`);
console.log(`  - Removed artifacts: ${stats.removedArtifacts}`);
console.log(`  - Remaining tracked: ${stats.remainingTracked}`);
console.log("  - Personal agy chats were untouched.");
