import { reactionEmoji } from '../shared/types';
import type { Person } from '../shared/types';
import type { BotContext, Callback, Env, Link, Message, Update } from './types';
import {
  hasUrlButton,
  isBanned,
  isForwarded,
  mediaUniqueIds,
  messageKind,
  messageText,
  now,
  validUserId,
} from './security';
import {
  blockMedia,
  blockMediaEntries,
  changeUser,
  findLink,
  getSettings,
  getUser,
  getUserMedia,
  isBlockedMedia,
  logEvent,
  recordUserMedia,
  setValue,
  takeRate,
  touchUser,
  unblockMedia,
  unblockMediaByUser,
} from './store';
import { issueChallenge, nativeVerify, updateChallengeMessage } from './verification';
import { sendText, telegram, TelegramError } from './telegram';

const help = `TelegramDoor 使用说明\n\n引用机器人转发给你的访客消息，输入回复，即可发给对应访客。未引用访客消息的普通消息会被静默忽略；命令照常处理。\n\n/ban [用户ID] [1h/1d/7d] [原因] — 封禁（可回复消息）；封禁同时拉黑该用户发过的所有媒体文件，不必另发 /blockmedia\n/unban [用户ID] — 解封（同时解除该用户的媒体拉黑）\n/trust [用户ID] — 加入白名单\n/untrust [用户ID] — 移出白名单\n/reset [用户ID] — 要求重新验证\n/who [用户ID] — 查看用户\n/blockmedia — （可选）只拉黑某个文件、不封人时用：回复一条访客媒体消息，拉黑它的文件指纹\n/unblockmedia — 回复一条媒体消息，撤销它的文件指纹拉黑\n/react 👍 — 回复消息添加回应\n/react clear — 撤销回应\n/stats — 最近24小时统计\n/pause — 暂停接收\n/resume — 恢复接收\n\n双方都可引用消息发送 /react 表情。私聊长按产生的原生表情事件不会推送给机器人，无法自动同步。`;

// Blacklist every file this user has ever sent (recorded in user_media on
// arrival), plus the media of an optional extra message (e.g. the message a
// /ban replies to, which may predate the recording). This is what makes one
// /ban enough: the user is banned for text, their files are banned for media.
async function banMediaSweep(ctx: BotContext, userId: string, extra?: Message): Promise<number> {
  const entries = new Map<string, string>();
  if (extra) {
    const kind = messageKind(extra);
    for (const id of mediaUniqueIds(extra)) entries.set(id, kind);
  }
  for (const row of await getUserMedia(ctx.env, userId)) entries.set(row.file_unique_id, row.kind);
  if (!entries.size) return 0;
  return blockMediaEntries(
    ctx.env,
    [...entries].map(([file_unique_id, kind]) => ({ file_unique_id, kind })),
    userId,
  );
}
function counterpart(link: Link, chat: string): { chat: string; message: number } {
  return link.source_chat === chat
    ? { chat: link.target_chat, message: link.target_message }
    : { chat: link.source_chat, message: link.source_message };
}
export async function filterContent(
  ctx: BotContext,
  user: Person,
  message: Message,
): Promise<string | null> {
  if (isBanned(user)) return 'banned';
  if (ctx.settings.paused) return 'paused';
  if (user.trusted) return null;
  if (user.cooldown_until > now()) return 'cooldown';
  if (user.verified_until <= now()) return 'unverified';
  // messageText also covers checklist title/tasks, whose wording never
  // appears in text/caption.
  const text = messageText(message);
  const entities = [
    ...(message.entities || []),
    ...(message.caption_entities || []),
    ...(message.checklist?.title_entities || []),
    ...(message.checklist?.tasks || []).flatMap((task) => task.text_entities || []),
  ];
  const buttons = (message.reply_markup?.inline_keyboard || []).flat();
  const buttonText = buttons.map((b) => `${b.text || ''} ${b.url || ''}`).join('\n');
  // A human typing in a private chat cannot attach an inline URL button; only
  // a bot-made post (e.g. via @PostBot) carries one, and it is the ad's
  // contact link. Block it regardless of the blockLinks setting.
  if (hasUrlButton(message)) return 'url_button';
  // A forwarded message is a ready-made post being redistributed, not the
  // visitor's own words. Channel ad posts arrive this way (text included),
  // so forwarded messages are blocked as a class; a genuine visitor can
  // copy-paste the text, and trusted users are exempt above.
  if (isForwarded(message)) return 'forwarded';
  // Nearly every ad that reaches a relay bot ends with an @handle pointing
  // at the advertiser's bot or channel. A stranger writing to the owner has
  // no need to mention a third-party username, so mentions are blocked for
  // non-trusted users. The lookbehind keeps e-mail addresses (name@host)
  // from matching.
  if (
    entities.some((e) => e.type === 'mention' || e.type === 'text_mention') ||
    /(?<![\w.])@[a-zA-Z][a-zA-Z0-9_]{4,31}\b/.test(`${text}\n${buttonText}`)
  )
    return 'mention';
  if (
    ctx.settings.blockLinks &&
    (/(?:https?:\/\/|www\.|t\.me\/|telegram\.me\/|(?:[a-z0-9-]+\.)+(?:com|net|org|io|xyz|cn|top)\b)/i.test(
      `${text}\n${buttonText}`,
    ) ||
      entities.some((e) => e.type === 'url' || e.type === 'text_link'))
  )
    return 'links';
  const hiddenUrls = entities
    .filter((e) => e.type === 'text_link')
    .map((e) => String(e.url || ''))
    .join('\n');
  // Strip spaces, punctuation and symbols before matching so spacing a
  // keyword out ("快 搜", "快.搜") or decorating it with emoji cannot slip
  // past the list.
  const squash = (value: string) =>
    value
      .normalize('NFKC')
      .toLocaleLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '');
  const normalized = squash(`${text}\n${hiddenUrls}\n${buttonText}`);
  if (ctx.settings.keywords.some((word) => normalized.includes(squash(word)))) return 'keyword';
  // Exact-file blacklist: the same image/video/document resent by a new
  // account still carries the same file_unique_id values.
  if (await isBlockedMedia(ctx.env, message)) return 'blocked_media';
  return null;
}
async function blocked(
  ctx: BotContext,
  user: Person,
  message: Message,
  reason: string,
  updateId: number,
) {
  await logEvent(ctx.env, {
    id: `update:${updateId}:blocked`,
    user: user.id,
    direction: 'in',
    status: 'blocked',
    reason,
    message,
    storeContent: ctx.settings.storeContent,
  });
  // Ad scripts split one pitch across several short messages so that only
  // one or two lines trip a filter and the filler lines still land. Two
  // ad-signal hits within a day therefore mute the account for a week,
  // which stops the rest of the script; a single accidental hit only loses
  // that one message. The owner can lift the mute early with /unban.
  const adSignals = ['keyword', 'mention', 'links', 'url_button', 'forwarded', 'blocked_media'];
  if (adSignals.includes(reason) && !(await takeRate(ctx.env, `ad-strike:${user.id}`, 1, 86400))) {
    // Mute directly instead of changeUser('ban') so the visitor's
    // verification survives: after the week (or an early /unban) they can
    // write again without re-verifying.
    await ctx.env.DB.prepare(
      'UPDATE users SET banned_until=?,ban_reason=? WHERE id=? AND trusted=0',
    )
      .bind(now() + 7 * 86400, `auto: repeated ad signals (${reason})`, user.id)
      .run();
    await logEvent(ctx.env, {
      user: user.id,
      status: 'action',
      reason: 'ban',
      detail: `auto: repeated ad signals (${reason})`,
    });
  }
  if (reason === 'unverified') await issueChallenge(ctx, user);
  else if (reason !== 'banned' && (await takeRate(ctx.env, `blocked-notice:${user.id}`, 1, 60))) {
    const notices: Record<string, string> = {
      paused: '主人暂时停止接收留言，请稍后再来。',
      rate_limit: '消息发送太快了，请稍后再试。',
      links: '当前不接受包含链接的留言。',
      keyword: '这条留言未通过过滤，请调整内容后重试。',
      url_button: '这条留言未通过过滤，请调整内容后重试。',
      forwarded: '这条留言未通过过滤，请调整内容后重试。',
      mention: '这条留言未通过过滤，请调整内容后重试。',
      blocked_media: '这条留言未通过过滤，请调整内容后重试。',
      cooldown: '验证尝试过多，请稍后重新验证。',
    };
    await sendText(ctx.env, user.id, notices[reason] || '这条留言暂时无法送达。');
  }
}
async function react(ctx: BotContext, chat: string, link: Link, emoji: string): Promise<void> {
  const user = await getUser(ctx.env, link.user_id);
  if (!user || isBanned(user)) throw new TelegramError(400, '用户已封禁，无法发送回应');
  const target = counterpart(link, chat);
  await telegram(ctx.env, 'setMessageReaction', {
    chat_id: target.chat,
    message_id: target.message,
    reaction: emoji ? [{ type: 'emoji', emoji }] : [],
  });
  await logEvent(ctx.env, {
    user: link.user_id,
    status: 'action',
    reason: 'reaction',
    detail: emoji || '撤销',
    direction: chat === ctx.env.OWNER_ID ? 'out' : 'in',
  });
}
async function reactionCommand(ctx: BotContext, message: Message, args: string[]): Promise<void> {
  const chat = String(message.chat.id);
  const link = message.reply_to_message
    ? await findLink(ctx.env, chat, message.reply_to_message.message_id)
    : null;
  const value = args[0];
  const emoji = value === 'clear' ? '' : value?.replace(/\uFE0F/g, '');
  // Validate the shape, then let Telegram decide which emoji the target supports.
  // Keep the old six-button list only for callbacks on messages sent before this version.
  const singleEmoji =
    value &&
    value.length <= 64 &&
    /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(value) &&
    [...new Intl.Segmenter().segment(value)].length === 1 &&
    !message.entities?.some((entity) => entity.type === 'custom_emoji');
  if (
    !link ||
    (chat !== ctx.env.OWNER_ID && link.user_id !== chat) ||
    args.length !== 1 ||
    (emoji !== '' && !singleEmoji)
  ) {
    await sendText(
      ctx.env,
      chat,
      '请引用一条对话消息，发送 /react 👍（一个普通表情），或 /react clear。',
    );
    return;
  }
  try {
    await react(ctx, chat, link, emoji!);
    await sendText(ctx.env, chat, emoji ? `已回应 ${emoji}` : '已撤销回应');
  } catch (error) {
    if (!(error instanceof TelegramError) || error.code >= 500 || error.code === 429) throw error;
    await sendText(
      ctx.env,
      chat,
      /REACTION_INVALID|REACTIONS_TOO_MANY|reactions? (?:are |is )?not (?:allowed|available|supported)/i.test(
        error.description,
      )
        ? '这个表情或这条消息不支持回应，未发送给对方。'
        : `未能回应：${error.description}`,
    );
  }
}
async function describeUser(env: Env, id: string): Promise<string> {
  const user = await getUser(env, id);
  if (!user) return '没有找到这个用户。';
  const state = isBanned(user)
    ? `已封禁${user.banned_until === -1 ? '（永久）' : `（至 ${new Date(user.banned_until * 1000).toISOString()}）`}`
    : user.trusted
      ? '白名单'
      : user.verified_until > now()
        ? '已验证'
        : '未验证';
  return `用户：${user.name}\nID：${user.id}\n用户名：${user.username ? `@${user.username}` : '未设置'}\n状态：${state}${user.ban_reason ? `\n封禁原因：${user.ban_reason}` : ''}`;
}
async function ownerCommand(ctx: BotContext, message: Message): Promise<boolean> {
  const text = message.text || '';
  if (!text.startsWith('/')) return false;
  const [raw, ...args] = text.trim().split(/\s+/),
    command = raw.split('@')[0].toLowerCase();
  const { env } = ctx;
  if (command === '/start' || command === '/help') {
    await sendText(env, env.OWNER_ID, help);
    return true;
  }
  if (command === '/pause' || command === '/resume') {
    ctx.settings.paused = command === '/pause';
    await setValue(env, 'config', JSON.stringify(ctx.settings));
    await logEvent(env, {
      status: 'action',
      reason: 'settings',
      detail: ctx.settings.paused ? '暂停接收' : '恢复接收',
    });
    await sendText(
      env,
      env.OWNER_ID,
      ctx.settings.paused ? '已暂停接收。发送 /resume 恢复。' : '已恢复接收留言。',
    );
    return true;
  }
  if (command === '/stats') {
    const rows = await env.DB.prepare(
      'SELECT status,COUNT(*) AS n FROM events WHERE created_at>=? GROUP BY status',
    )
      .bind(now() - 86400)
      .all<{ status: string; n: number }>();
    await sendText(
      env,
      env.OWNER_ID,
      `最近 24 小时\n${rows.results.map((r) => `${({ delivered: '送达', blocked: '拦截', error: '失败', verified: '验证', action: '操作' } as Record<string, string>)[r.status] || r.status}：${r.n}`).join('\n') || '暂无记录'}`,
    );
    return true;
  }
  if (command === '/react') {
    await reactionCommand(ctx, message, args);
    return true;
  }
  if (command === '/blockmedia' || command === '/unblockmedia') {
    const target = message.reply_to_message;
    if (!target || !mediaUniqueIds(target).length) {
      await sendText(env, env.OWNER_ID, '请回复一条带图片、视频或文件的访客消息，再发送这个命令。');
      return true;
    }
    const mediaLink = await findLink(env, env.OWNER_ID, target.message_id);
    const count =
      command === '/blockmedia'
        ? await blockMedia(env, target, mediaLink?.user_id || '')
        : await unblockMedia(env, target);
    await logEvent(env, {
      user: mediaLink?.user_id,
      status: 'action',
      reason: command === '/blockmedia' ? 'block_media' : 'unblock_media',
      detail: `${count} 个媒体指纹`,
    });
    await sendText(
      env,
      env.OWNER_ID,
      command === '/blockmedia'
        ? `已拉黑这条消息的 ${count} 个媒体指纹，同一文件换号重发会被拦截。`
        : `已撤销这条消息的 ${count} 个媒体指纹拉黑。`,
    );
    return true;
  }
  const link = message.reply_to_message
    ? await findLink(env, env.OWNER_ID, message.reply_to_message.message_id)
    : null;
  const actions = ['/ban', '/unban', '/trust', '/untrust', '/reset', '/who'];
  if (!actions.includes(command)) {
    await sendText(
      env,
      env.OWNER_ID,
      '未知命令，发送 /help 查看。需要发送以 / 开头的原文时，请使用后台回复。',
    );
    return true;
  }
  const explicitId = args[0] && validUserId(args[0]) ? args.shift() : undefined;
  const id = explicitId || link?.user_id;
  if (!id) {
    await sendText(env, env.OWNER_ID, '请回复目标用户的一条消息，或在命令后填写数字用户 ID。');
    return true;
  }
  if (command === '/who') {
    await sendText(env, env.OWNER_ID, await describeUser(env, id));
    return true;
  }
  let duration = 0;
  if (command === '/ban' && args[0] && /^\d+[mhd]$/.test(args[0])) {
    const value = args.shift()!,
      units: Record<string, number> = { m: 60, h: 3600, d: 86400 };
    duration = Math.min(365 * 86400, Number.parseInt(value) * units[value.slice(-1)]);
    if (duration < 60) {
      await sendText(env, env.OWNER_ID, '临时封禁时长至少 1 分钟。');
      return true;
    }
  }
  const action = command.slice(1) as 'ban' | 'unban' | 'trust' | 'untrust' | 'reset';
  const success = await changeUser(env, id, action, args.join(' '), duration);
  let note = '';
  // One /ban covers both sides: the account is banned for text, and every
  // file it ever sent (recorded on arrival) is blacklisted for media, so
  // the same ad cannot simply come back from a fresh account. No separate
  // /blockmedia is needed; that command stays for media-only blocks.
  if (success && command === '/ban') {
    const count = await banMediaSweep(ctx, id, message.reply_to_message);
    if (count) {
      note = `\n已同时拉黑该用户的 ${count} 个媒体指纹，同一文件换号重发会被拦截。`;
      await logEvent(env, {
        user: id,
        status: 'action',
        reason: 'block_media',
        detail: `${count} 个媒体指纹`,
      });
    }
  }
  if (success && command === '/unban') {
    const count = await unblockMediaByUser(env, id);
    if (count) note = `\n已同时解除该用户的 ${count} 个媒体指纹拉黑。`;
  }
  await sendText(
    env,
    env.OWNER_ID,
    success ? `${await describeUser(env, id)}${note}` : '操作未执行：用户不存在或目标是管理员。',
  );
  return true;
}
async function callback(ctx: BotContext, query: Callback): Promise<void> {
  const { env } = ctx,
    userId = String(query.from.id),
    chatId = String(query.message?.chat.id || '');
  if (chatId !== userId || query.message?.chat.type !== 'private') return;
  let response = '操作已失效';
  try {
    if (!(await takeRate(env, `callback:${userId}`, 20, 60))) {
      response = '操作过于频繁';
      return;
    }
    const data = (query.data || '').split(':');
    if (data[0] === 'v') {
      const result = await nativeVerify(ctx, userId, data[1] || '', data[2] || '');
      response = result.text;
      if (result.updateMessage)
        await updateChallengeMessage(ctx, userId, query.message.message_id, result.text);
    } else if (data[0] === 'r') {
      const link = await env.DB.prepare('SELECT * FROM message_links WHERE id=?')
        .bind(data[1] || '')
        .first<Link>();
      const index = Number(data[2]),
        emoji = data[2] === 'clear' ? '' : reactionEmoji[index];
      if (
        !link ||
        link.target_chat !== chatId ||
        link.target_message !== query.message?.message_id ||
        emoji === undefined ||
        (userId !== env.OWNER_ID && userId !== link.user_id)
      )
        return;
      await react(ctx, chatId, link, emoji);
      response = emoji ? `已回应 ${emoji}` : '已撤销回应';
    } else if (userId === env.OWNER_ID && data[0] === 'ban' && validUserId(data[1] || '')) {
      const banned = await changeUser(env, data[1], 'ban', '通过消息按钮封禁');
      if (banned) await banMediaSweep(ctx, data[1], query.message);
      response = banned ? '已封禁，不再接收该用户消息' : '未找到用户';
    } else if (userId === env.OWNER_ID && data[0] === 'who' && validUserId(data[1] || '')) {
      await sendText(env, env.OWNER_ID, await describeUser(env, data[1]));
      response = '用户信息已发送';
    }
  } catch (error) {
    if (error instanceof TelegramError && error.code < 500)
      response = error.description.slice(0, 150);
    else throw error;
  } finally {
    // Expired callback acknowledgements must never retry an already completed action.
    await telegram(env, 'answerCallbackQuery', {
      callback_query_id: query.id,
      text: response.slice(0, 190),
      show_alert: false,
    }).catch(() => undefined);
  }
}
async function relay(
  ctx: BotContext,
  message: Message,
  user: Person,
  toOwner: boolean,
): Promise<void> {
  const { env } = ctx,
    source = String(message.chat.id),
    target = toOwner ? env.OWNER_ID : user.id;
  // If Telegram retries a completed relay, reuse the existing mapping.
  const existing = await env.DB.prepare(
    'SELECT id FROM message_links WHERE source_chat=? AND source_message=?',
  )
    .bind(source, message.message_id)
    .first();
  if (existing) return;
  const replyLink =
    !toOwner && message.reply_to_message
      ? await findLink(env, source, message.reply_to_message.message_id)
      : null;
  const reply = replyLink?.user_id === user.id ? counterpart(replyLink, source) : null;
  const id = crypto.randomUUID();
  // Native forwards show the visitor's attribution without our own identity/menu rows.
  // Copy owner replies to avoid exposing their personal Telegram account.
  // forwardMessage does not accept reply_parameters or reply_markup.
  const sent = await telegram<{ message_id: number }>(
    env,
    toOwner ? 'forwardMessage' : 'copyMessage',
    {
      chat_id: target,
      from_chat_id: source,
      message_id: message.message_id,
      ...(reply && reply.chat === target
        ? { reply_parameters: { message_id: reply.message, allow_sending_without_reply: true } }
        : {}),
    },
  );
  await env.DB.prepare(
    'INSERT INTO message_links(id,user_id,source_chat,source_message,target_chat,target_message,created_at) VALUES(?,?,?,?,?,?,?)',
  )
    .bind(id, user.id, source, message.message_id, target, sent.message_id, now())
    .run();
}
async function edit(ctx: BotContext, message: Message, userId: string): Promise<boolean> {
  const link = await ctx.env.DB.prepare(
    'SELECT * FROM message_links WHERE source_chat=? AND source_message=?',
  )
    .bind(String(message.chat.id), message.message_id)
    .first<Link>();
  if (!link || link.user_id !== userId) return false;
  const base = { chat_id: link.target_chat, message_id: link.target_message };
  try {
    if (message.text !== undefined)
      await telegram(ctx.env, 'editMessageText', {
        ...base,
        text: message.text,
        entities: message.entities,
        link_preview_options: { is_disabled: true },
      });
    else {
      const kind = messageKind(message),
        file =
          kind === 'photo'
            ? message.photo?.at(-1)?.file_id
            : (message[kind] as { file_id?: string } | undefined)?.file_id;
      if (file && ['photo', 'video', 'animation', 'audio', 'document'].includes(kind)) {
        await telegram(ctx.env, 'editMessageMedia', {
          ...base,
          media: {
            type: kind,
            media: file,
            caption: message.caption || '',
            caption_entities: message.caption_entities,
          },
        });
      } else if (message.caption !== undefined)
        await telegram(ctx.env, 'editMessageCaption', {
          ...base,
          caption: message.caption,
          caption_entities: message.caption_entities,
        });
      else return false;
    }
  } catch (error) {
    if (!(error instanceof TelegramError && error.description.includes('message is not modified')))
      throw error;
  }
  return true;
}
export async function handleUpdate(env: Env, update: Update, origin: string): Promise<void> {
  const ctx: BotContext = { env, settings: await getSettings(env), origin };
  if (update.callback_query) {
    await callback(ctx, update.callback_query);
    return;
  }
  const message = update.message || update.edited_message;
  if (
    !message?.from ||
    message.chat.type !== 'private' ||
    message.from.is_bot ||
    String(message.from.id) !== String(message.chat.id)
  )
    return;
  const owner = String(message.from.id) === env.OWNER_ID,
    edited = !!update.edited_message;
  let user: Person | null;
  if (owner) {
    if (!edited) {
      try {
        if (await ownerCommand(ctx, message)) return;
      } catch (error) {
        if (!(error instanceof TelegramError) || error.code >= 500 || error.code === 429)
          throw error;
        await sendText(env, env.OWNER_ID, `操作未完成：${error.description}`);
        return;
      }
    }
    // New replies must quote a visitor message that we delivered into the owner's chat.
    // Never infer a recipient from the latest conversation, an owner reply, or forward_origin.
    const ownerLink = edited
      ? await env.DB.prepare('SELECT * FROM message_links WHERE source_chat=? AND source_message=?')
          .bind(env.OWNER_ID, message.message_id)
          .first<Link>()
      : message.reply_to_message
        ? await env.DB.prepare(
            'SELECT * FROM message_links WHERE target_chat=? AND target_message=?',
          )
            .bind(env.OWNER_ID, message.reply_to_message.message_id)
            .first<Link>()
        : null;
    if (
      !ownerLink ||
      (edited ? ownerLink.target_chat : ownerLink.source_chat) !== ownerLink.user_id
    )
      return;
    user = ownerLink ? await getUser(env, ownerLink.user_id) : null;
    if (!user) return;
    if (isBanned(user)) {
      await sendText(env, env.OWNER_ID, '该用户已被封禁，请先 /unban 后再回复。');
      return;
    }
  } else {
    user = await touchUser(env, message.from);
    // Record file fingerprints before any filtering, so a later /ban can
    // blacklist everything this visitor sent, delivered or blocked alike.
    await recordUserMedia(env, message, user.id);
    if (isBanned(user)) {
      await blocked(ctx, user, message, 'banned', update.update_id);
      return;
    }
    // Rate-limit before commands and challenge issuance to avoid command spam.
    if (!(await takeRate(env, `incoming:${user.id}`, ctx.settings.messagesPerMinute, 60))) {
      await blocked(ctx, user, message, 'rate_limit', update.update_id);
      return;
    }
    const command = (message.text || '').split(/\s/)[0].split('@')[0];
    if (!edited && ['/start', '/verify', '/help'].includes(command)) {
      if (ctx.settings.paused) {
        await blocked(ctx, user, message, 'paused', update.update_id);
        return;
      }
      if (user.trusted || user.verified_until > now())
        await sendText(
          env,
          user.id,
          '你已通过验证，可以直接发送留言。可引用消息发送 /react 👍 回应，/react clear 撤销。私聊长按点赞无法自动同步。',
        );
      else if (command === '/help')
        await sendText(
          env,
          user.id,
          '你尚未完成验证，暂时无法发送留言。发送 /start 或 /verify 获取验证题，完成验证后请重新发送留言。',
        );
      else await issueChallenge(ctx, user, true);
      return;
    }
    const reason = await filterContent(ctx, user, message);
    if (reason) {
      await blocked(ctx, user, message, reason, update.update_id);
      return;
    }
    if (!edited && command.toLowerCase() === '/react') {
      await reactionCommand(ctx, message, (message.text || '').trim().split(/\s+/).slice(1));
      return;
    }
  }
  try {
    if (edited) {
      if (!(await edit(ctx, message, user.id))) return;
    } else await relay(ctx, message, user, !owner);
    await logEvent(env, {
      id: `update:${update.update_id}:delivered`,
      user: user.id,
      direction: owner ? 'out' : 'in',
      status: 'delivered',
      reason: edited ? 'edited' : 'relayed',
      message,
      storeContent: ctx.settings.storeContent,
    });
  } catch (error) {
    if (!(error instanceof TelegramError) || error.code >= 500 || error.code === 429) throw error;
    await logEvent(env, {
      id: `update:${update.update_id}:error`,
      user: user.id,
      direction: owner ? 'out' : 'in',
      status: 'error',
      reason: 'delivery_failed',
      message,
      detail: error.description,
      storeContent: ctx.settings.storeContent,
    });
    if (await takeRate(env, `delivery-notice:${message.chat.id}`, 1, 60)) {
      await sendText(
        env,
        String(message.chat.id),
        edited
          ? '这次修改未能同步，对方看到的仍是之前的版本。原生转发或部分消息不能编辑，请重新发送修改后的内容。'
          : owner
            ? `未能送达：${error.description}`
            : '这条消息未能送达，请稍后重试或改用普通文本。',
      ).catch(() => undefined);
    }
  }
}

export async function sendAdminReply(env: Env, userId: string, text: string): Promise<void> {
  const user = await getUser(env, userId);
  if (!user || isBanned(user)) throw new TelegramError(400, '用户不存在或已封禁');
  const settings = await getSettings(env);
  // Mirror web replies into the owner's chat so later replies/reactions have two endpoints.
  const latest = await env.DB.prepare(
    'SELECT target_message FROM message_links WHERE user_id=? AND target_chat=? ORDER BY created_at DESC,target_message DESC LIMIT 1',
  )
    .bind(userId, env.OWNER_ID)
    .first<{ target_message: number }>();
  const replyTo = latest
    ? {
        message_id: latest.target_message,
        chat: { id: Number(env.OWNER_ID), type: 'private' },
      }
    : undefined;
  const sent = await sendText(env, env.OWNER_ID, text, {
    ...(replyTo
      ? { reply_parameters: { message_id: replyTo.message_id, allow_sending_without_reply: true } }
      : {}),
  });
  try {
    await relay(
      { env, settings, origin: '' },
      {
        message_id: sent.message_id,
        chat: { id: Number(env.OWNER_ID), type: 'private' },
        text,
        reply_to_message: replyTo,
      },
      user,
      false,
    );
    await logEvent(env, {
      user: userId,
      direction: 'out',
      status: 'delivered',
      reason: 'relayed',
      content: text,
      storeContent: settings.storeContent,
      detail: '后台回复',
    });
  } catch (error) {
    await logEvent(env, {
      user: userId,
      direction: 'out',
      status: 'error',
      reason: 'delivery_failed',
      content: text,
      storeContent: settings.storeContent,
      detail: '后台回复未送达，管理员聊天中的镜像不表示发送成功',
    });
    throw error;
  }
}
