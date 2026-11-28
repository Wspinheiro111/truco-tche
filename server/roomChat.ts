import { and, asc, eq, gt, lt } from "drizzle-orm";
import { roomChatMessages } from "../drizzle/schema";
import { getDb } from "./db";

const expiry = () => new Date(Date.now() - 24 * 60 * 60 * 1000);
const profanity = /\b(?:porra|caralho|merda|bosta|puta|puto|viado|foda|foder|fodeu|arrombado|arrombada|cuzao|fdp|pqp)\b/;
export const CHAT_RULE_NOTICE = "Uma mensagem foi bloqueada por conter linguagem ofensiva. Respeite os participantes.";

export function moderateChat(input: unknown) {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (!text || text.length > 160) return null;
  const normalized = text.normalize("NFKD").replace(/[\u0300-\u036f\u200b-\u200f\ufeff]/g, "").toLowerCase();
  return { text, blocked: profanity.test(normalized) };
}

export async function addChatMessage(roomCode: string, message: { senderId: number | null; senderName: string | null; text: string }) {
  const db = await getDb();
  if (!db) throw new Error("Chat unavailable");
  const [row] = await db.insert(roomChatMessages).values({ roomCode, ...message });
  return { id: row.insertId, roomCode, ...message };
}

export async function listChatMessages(roomCode: string, after: number) {
  const db = await getDb();
  if (!db) throw new Error("Chat unavailable");
  return db.select().from(roomChatMessages)
    .where(and(eq(roomChatMessages.roomCode, roomCode), gt(roomChatMessages.id, after), gt(roomChatMessages.createdAt, expiry())))
    .orderBy(asc(roomChatMessages.id)).limit(100);
}

export async function cleanExpiredChatMessages() {
  const db = await getDb();
  if (db) await db.delete(roomChatMessages).where(lt(roomChatMessages.createdAt, expiry()));
}
