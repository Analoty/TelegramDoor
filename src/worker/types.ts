import type { Settings } from '../shared/types';
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_PASSWORD: string;
  BOT_TOKEN: string;
  OWNER_ID: string;
}
export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}
export interface MediaFile {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  emoji?: string;
}
export interface ChecklistTask {
  id: number;
  text: string;
  text_entities?: Record<string, unknown>[];
}
export interface InlineButton {
  text: string;
  url?: string;
  callback_data?: string;
}
export interface Message {
  message_id: number;
  chat: { id: number; type: string };
  from?: TgUser;
  date?: number;
  text?: string;
  caption?: string;
  entities?: Record<string, unknown>[];
  caption_entities?: Record<string, unknown>[];
  reply_to_message?: Message;
  media_group_id?: string;
  photo?: MediaFile[];
  video?: MediaFile;
  animation?: MediaFile;
  audio?: MediaFile;
  document?: MediaFile;
  voice?: MediaFile;
  sticker?: MediaFile;
  video_note?: MediaFile;
  contact?: unknown;
  location?: unknown;
  poll?: unknown;
  dice?: unknown;
  // Checklist ("核对清单") messages carry their text here, not in text/caption.
  checklist?: { title: string; title_entities?: Record<string, unknown>[]; tasks: ChecklistTask[] };
  // Inline keyboards can only be attached by a bot (e.g. a @PostBot post), never
  // by a human typing in a private chat. A URL button is an ad's contact link.
  reply_markup?: { inline_keyboard?: InlineButton[][] };
  // Forward metadata: present when the sender forwarded an existing message/post.
  forward_origin?: unknown;
  forward_from?: TgUser;
  forward_from_chat?: unknown;
  forward_sender_name?: string;
  forward_date?: number;
  via_bot?: TgUser;
  [key: string]: unknown;
}
export interface Callback {
  id: string;
  from: TgUser;
  data?: string;
  message?: Message;
}
export interface Update {
  update_id: number;
  message?: Message;
  edited_message?: Message;
  callback_query?: Callback;
  message_reaction?: {
    chat: { id: number };
    message_id: number;
    user?: TgUser;
    new_reaction: { type: string; emoji?: string }[];
  };
}
export interface Link {
  id: string;
  user_id: string;
  source_chat: string;
  source_message: number;
  target_chat: string;
  target_message: number;
  created_at: number;
}
export interface Challenge {
  id: string;
  user_id: string;
  kind: string;
  answer: string;
  expires_at: number;
  created_at: number;
}
export interface BotContext {
  env: Env;
  settings: Settings;
  origin: string;
}
