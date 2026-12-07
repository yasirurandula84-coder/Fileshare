require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { Telegraf, Markup } = require('telegraf');

// ==========================================
// 1. CONFIGURATION & VALIDATION
// ==========================================
const {
    MONGO_URI,
    DB_CHANNEL_ID,
    ADMIN_BOT_TOKEN,
    VIDEO_BOT_TOKEN,
    VIDEO_BOT_USERNAME,
    APP_BASE_URL,
    PORT = 3000
} = process.env;

if (!MONGO_URI || !DB_CHANNEL_ID || !ADMIN_BOT_TOKEN || !VIDEO_BOT_TOKEN) {
    console.error('❌ Missing required environment variables: MONGO_URI, DB_CHANNEL_ID, ADMIN_BOT_TOKEN, VIDEO_BOT_TOKEN');
    process.exit(1);
}

const BASE_URL = (APP_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

function isValidHttpUrl(str) {
    try {
        const u = new URL(str.trim());
        return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
        return false;
    }
}

function normalizeChannel(input) {
    if (!input) return '';
    const trimmed = input.trim();
    if (/^-100\d+$/.test(trimmed)) return trimmed;
    const cleaned = trimmed.replace(/^https?:\/\/(t\.me|telegram\.me)\//i, '').replace(/^@/, '').trim();
    if (!cleaned) return '';
    return cleaned.startsWith('-') ? cleaned : `@${cleaned}`;
}

function escapeHtml(str = '') {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

async function verifyBotIsChannelAdmin(botInstance, channelId, roleLabel = 'Bot') {
    try {
        const me = await botInstance.telegram.getMe();
        const member = await botInstance.telegram.getChatMember(channelId, me.id);

        if (!member || (member.status !== 'administrator' && member.status !== 'creator')) {
            return {
                ok: false,
                reason:
                    `⚠️ <b>Warning:</b> <b>${escapeHtml(roleLabel)}</b> (@${escapeHtml(me.username)}) is <b>not an Administrator</b> in <code>${escapeHtml(channelId)}</code> yet.\n\n` +
                    `👉 Add <b>@${escapeHtml(me.username)}</b> as an <b>Administrator</b> (with <b>Post Messages</b> permission) in your channel and try again.`
            };
        }

        if (member.status === 'administrator' && member.can_post_messages === false) {
            return {
                ok: false,
                reason:
                    `⚠️ <b>Warning:</b> <b>${escapeHtml(roleLabel)}</b> (@${escapeHtml(me.username)}) does not have <b>Post Messages</b> permission enabled in <code>${escapeHtml(channelId)}</code>.\n\n` +
                    `👉 Enable <b>Post Messages</b> in Channel Admins and try again.`
            };
        }

        return { ok: true, botUsername: me.username };
    } catch {
        return {
            ok: false,
            reason:
                `⚠️ <b>Warning:</b> Could not verify <b>${escapeHtml(roleLabel)}</b> permissions in <code>${escapeHtml(channelId)}</code>.\n\n` +
                `👉 Make sure the channel is valid and the bot is added as an <b>Administrator</b> with <b>Post Messages</b> permission.`
        };
    }
}

// ==========================================
// 2. MONGODB MODELS (FRESH MULTI-TENANT)
// ==========================================
mongoose.connect(MONGO_URI)
    .then(() => console.log('✅ MongoDB Connected'))
    .catch(err => {
        console.error('❌ MongoDB Connection Error:', err.message);
        process.exit(1);
    });

const partnerAdminSchema = new mongoose.Schema({
    adminId: { type: String, required: true, unique: true },
    targetChannel: { type: String, default: '' },
    adLinks: { type: [String], default: [] },
    protectContent: { type: Boolean, default: true },
    autoDeleteMinutes: { type: Number, default: 30 },
    updatedAt: { type: Date, default: Date.now }
});

const vaultPostSchema = new mongoose.Schema({
    token: { type: String, required: true, unique: true },
    ownerId: { type: String, required: true },
    targetChannel: { type: String, required: true },
    caption: { type: String, default: '' },
    thumbFileId: { type: String, required: true },
    vaultItems: {
        type: [
            new mongoose.Schema(
                {
                    msgId: { type: Number, required: true },
                    type: { type: String, required: true }
                },
                { _id: false }
            )
        ],
        default: []
    },
    protectContent: { type: Boolean, default: true },
    autoDeleteMinutes: { type: Number, default: 30 },
    views: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
});

const unlockTicketSchema = new mongoose.Schema({
    ticket: { type: String, required: true, unique: true },
    token: { type: String, required: true },
    userId: { type: String, required: true },
    createdAt: { type: Date, default: Date.now, expires: 900 }
});

delete mongoose.models.MediaVault;
delete mongoose.models.VaultPost;

const PartnerAdmin = mongoose.model('PartnerAdmin', partnerAdminSchema);
const VaultPost = mongoose.model('VaultPost', vaultPostSchema);
const UnlockTicket = mongoose.model('UnlockTicket', unlockTicketSchema);

async function getOrCreatePartner(adminId) {
    const id = String(adminId);
    let doc = await PartnerAdmin.findOne({ adminId: id });
    if (!doc) {
        doc = await PartnerAdmin.create({ adminId: id });
    }
    return doc;
}

// ==========================================
// 3. BOTS & SESSION STATE
// ==========================================
const adminBot = new Telegraf(ADMIN_BOT_TOKEN);
const videoBot = new Telegraf(VIDEO_BOT_TOKEN);

adminBot.catch((err, ctx) => {
    console.error(`❌ AdminBot error on ${ctx.updateType}:`, err);
});

videoBot.catch((err, ctx) => {
    console.error(`❌ VideoBot error on ${ctx.updateType}:`, err);
});

const adminSessions = new Map();

function getSession(adminId) {
    const key = String(adminId);
    if (!adminSessions.has(key)) {
        adminSessions.set(key, {
            mode: null,
            draft: {
                thumbFileId: null,
                caption: '',
                mediaItems: []
            }
        });
    }
    return adminSessions.get(key);
}

// ==========================================
// 4. ADMIN BOT PANEL, STATS & FLOWS
// ==========================================
function buildPanelText(partner) {
    const ads = [0, 1, 2].map(i => {
        const link = partner.adLinks[i];
        return `• Ad ${i + 1}: ${link ? `<code>${escapeHtml(link)}</code>` : '<i>Not set</i>'}`;
    }).join('\n');

    return (
        `🎛️ <b>PARTNER ADMIN SETTINGS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `📢 <b>Post Channel:</b> ${partner.targetChannel ? `<code>${escapeHtml(partner.targetChannel)}</code>` : '<i>Not set (Required)</i>'}\n` +
        `🛡️ <b>Forward/Save Lock:</b> <b>${partner.protectContent ? 'ENABLED 🔒' : 'OFF 🔓'}</b>\n` +
        `⏱️ <b>Auto-Delete Timer:</b> <b>${partner.autoDeleteMinutes} mins</b>\n\n` +
        `🔗 <b>Ad Links (Max 3):</b>\n${ads}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Choose an option below:`
    );
}

function buildPanelKeyboard(partner) {
    return Markup.inlineKeyboard([
        [Markup.button.callback('📢 Set Post Channel', 'adm_set_channel')],
        [
            Markup.button.callback('🔗 Ad 1', 'adm_set_ad_1'),
            Markup.button.callback('🔗 Ad 2', 'adm_set_ad_2'),
            Markup.button.callback('🔗 Ad 3', 'adm_set_ad_3')
        ],
        [
            Markup.button.callback('🗑️ Clear Ads', 'adm_clear_ads'),
            Markup.button.callback(
                partner.protectContent ? '🔒 Lock: ON' : '🔓 Lock: OFF',
                'adm_toggle_lock'
            )
        ],
        [
            Markup.button.callback('⏱️ Timer: 15m', 'adm_timer_15'),
            Markup.button.callback('⏱️ Timer: 30m', 'adm_timer_30'),
            Markup.button.callback('⏱️ Timer: 60m', 'adm_timer_60')
        ],
        [Markup.button.callback('📤 Create Post', 'adm_start_upload')],
        [Markup.button.callback('📊 My Stats & Views', 'adm_stats')]
    ]);
}

async function sendAdminPanel(ctx, edit = false) {
    const partner = await getOrCreatePartner(ctx.from.id);
    const text = buildPanelText(partner);
    const keyboard = buildPanelKeyboard(partner);

    if (edit && ctx.callbackQuery) {
        return ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard }).catch(() => {});
    }
    return ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
}

async function startUploadFlow(ctx) {
    const partner = await getOrCreatePartner(ctx.from.id);
    if (!partner.targetChannel) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> You have not set your <b>Post Channel</b> yet.\n' +
            '👉 Go to <code>/settings</code> and tap <b>📢 Set Post Channel</b> first.',
            { parse_mode: 'HTML' }
        );
    }

    const permCheck = await verifyBotIsChannelAdmin(adminBot, partner.targetChannel, 'Admin Bot');
    if (!permCheck.ok) {
        return ctx.reply(permCheck.reason, { parse_mode: 'HTML' });
    }

    const session = getSession(ctx.from.id);
    session.mode = 'upload_thumb';
    session.draft = { thumbFileId: null, caption: '', mediaItems: [] };

    return ctx.reply(
        `🖼️ <b>Step 1/3: Send Thumbnail Image</b>\n\n` +
        `Send the photo that will appear on your channel post.\n` +
        `Type /cancel to abort.`,
        { parse_mode: 'HTML' }
    );
}

async function sendStatsView(ctx, edit = false) {
    const adminId = String(ctx.from.id);
    const recentPosts = await VaultPost.find({ ownerId: adminId }).sort({ createdAt: -1 }).limit(10);
    const allUserPosts = await VaultPost.find({ ownerId: adminId }, { views: 1 });

    const totalPosts = allUserPosts.length;
    const totalViews = allUserPosts.reduce((sum, item) => sum + (item.views || 0), 0);

    let listText = '<i>No posts published yet.</i>';
    if (recentPosts.length > 0) {
        listText = recentPosts.map((p, idx) => {
            const rawLabel = p.caption
                ? (p.caption.length > 26 ? p.caption.slice(0, 26) + '...' : p.caption)
                : `Vault #${p.token}`;
            return `${idx + 1}. <b>${escapeHtml(rawLabel)}</b> — 👁️ <b>${p.views || 0}</b> full views`;
        }).join('\n');
    }

    const text =
        `📊 <b>YOUR VIDEO STATS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `🎬 <b>Total Posts:</b> <b>${totalPosts}</b>\n` +
        `👁️ <b>Total Full Views:</b> <b>${totalViews}</b>\n\n` +
        `📌 <b>Recent Posts (Latest ${recentPosts.length}):</b>\n${listText}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━`;

    const kb = Markup.inlineKeyboard([
        [
            Markup.button.callback('🔄 Refresh', 'adm_stats'),
            Markup.button.callback('⚙️ Settings', 'adm_open_panel')
        ],
        [Markup.button.callback('📤 Create Post', 'adm_start_upload')]
    ]);

    if (edit && ctx.callbackQuery) {
        return ctx.editMessageText(text, { parse_mode: 'HTML', ...kb }).catch(() => {});
    }
    return ctx.reply(text, { parse_mode: 'HTML', ...kb });
}

adminBot.start(async (ctx) => {
    const session = getSession(ctx.from.id);
    session.mode = null;

    await getOrCreatePartner(ctx.from.id);

    await ctx.reply(
        `⚡ <b>VAULT PARTNER STUDIO</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Manage your channel, up to <b>3 Ad Links</b>, and video posts in one place.\n\n` +
        `Commands:\n` +
        `• /start — Welcome screen\n` +
        `• /settings — Channel, ads & lock settings\n` +
        `• /post — Create & auto-publish a video post\n` +
        `• /stats — View total & per-video full views`,
        {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.callback('🚀 Start Work With Me', 'adm_open_panel')]
            ])
        }
    );
});

adminBot.command('settings', async (ctx) => {
    const session = getSession(ctx.from.id);
    session.mode = null;
    await sendAdminPanel(ctx, false);
});

adminBot.command('post', async (ctx) => {
    await startUploadFlow(ctx);
});

adminBot.command('stats', async (ctx) => {
    const session = getSession(ctx.from.id);
    session.mode = null;
    await sendStatsView(ctx, false);
});

adminBot.command('cancel', async (ctx) => {
    const session = getSession(ctx.from.id);
    session.mode = null;
    session.draft = { thumbFileId: null, caption: '', mediaItems: [] };
    await ctx.reply('↩️ Current action cancelled.', {
        reply_markup: { remove_keyboard: true }
    });
    return sendAdminPanel(ctx, false);
});

adminBot.action('adm_open_panel', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const session = getSession(ctx.from.id);
    session.mode = null;
    await sendAdminPanel(ctx, true);
});

adminBot.action('adm_stats', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await sendStatsView(ctx, true);
});

adminBot.action('adm_set_channel', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const session = getSession(ctx.from.id);
    session.mode = 'set_channel';

    await ctx.reply(
        `📢 <b>Select Your Post Channel</b>\n\n` +
        `Tap <b>📢 Choose My Channel</b> below to select from your channels.\n` +
        `<i>(You can also send @username or -100... manually)</i>\n\n` +
        `⚠️ <b>Remember:</b> Add this Admin Bot as an <b>Administrator</b> in your channel with <b>Post Messages</b> permission.`,
        {
            parse_mode: 'HTML',
            reply_markup: {
                keyboard: [
                    [
                        {
                            text: '📢 Choose My Channel',
                            request_chat: {
                                request_id: 101,
                                chat_is_channel: true,
                                user_administrator_rights: {
                                    can_post_messages: true
                                },
                                bot_administrator_rights: {
                                    can_post_messages: true
                                }
                            }
                        }
                    ],
                    [{ text: '❌ Cancel' }]
                ],
                resize_keyboard: true,
                one_time_keyboard: true
            }
        }
    );
});

adminBot.action(/^adm_set_ad_(1|2|3)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const slot = Number(ctx.match[1]);
    const session = getSession(ctx.from.id);
    session.mode = `set_ad_${slot}`;
    await ctx.reply(
        `🔗 <b>Set Ad Link #${slot}</b>\n\n` +
        `Send a valid URL starting with <code>https://</code> or <code>http://</code>.\n` +
        `Type /cancel to abort.`,
        { parse_mode: 'HTML' }
    );
});

adminBot.action('adm_clear_ads', async (ctx) => {
    await ctx.answerCbQuery('Ads cleared').catch(() => {});
    await PartnerAdmin.updateOne(
        { adminId: String(ctx.from.id) },
        { $set: { adLinks: [], updatedAt: new Date() } }
    );
    await sendAdminPanel(ctx, true);
});

adminBot.action('adm_toggle_lock', async (ctx) => {
    const partner = await getOrCreatePartner(ctx.from.id);
    const nextState = !partner.protectContent;
    await PartnerAdmin.updateOne(
        { adminId: String(ctx.from.id) },
        { $set: { protectContent: nextState, updatedAt: new Date() } }
    );
    await ctx.answerCbQuery(nextState ? 'Forward/Save Lock ON' : 'Forward/Save Lock OFF').catch(() => {});
    await sendAdminPanel(ctx, true);
});

adminBot.action(/^adm_timer_(15|30|60)$/, async (ctx) => {
    const mins = Number(ctx.match[1]);
    await PartnerAdmin.updateOne(
        { adminId: String(ctx.from.id) },
        { $set: { autoDeleteMinutes: mins, updatedAt: new Date() } }
    );
    await ctx.answerCbQuery(`Auto-delete set to ${mins}m`).catch(() => {});
    await sendAdminPanel(ctx, true);
});

adminBot.action('adm_start_upload', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await startUploadFlow(ctx);
});

adminBot.on('chat_shared', async (ctx) => {
    const shared = ctx.message.chat_shared;
    if (!shared || shared.request_id !== 101) return;

    const channelId = String(shared.chat_id);
    const adminId = String(ctx.from.id);
    const session = getSession(adminId);

    const check = await verifyBotIsChannelAdmin(adminBot, channelId, 'Admin Bot');
    if (!check.ok) {
        await ctx.reply(check.reason, {
            parse_mode: 'HTML',
            reply_markup: { remove_keyboard: true }
        });
        return sendAdminPanel(ctx, false);
    }

    let channelDisplay = channelId;
    try {
        const chatInfo = await ctx.telegram.getChat(channelId);
        if (chatInfo && chatInfo.title) {
            channelDisplay = `${chatInfo.title} (${channelId})`;
        }
    } catch {}

    await PartnerAdmin.updateOne(
        { adminId },
        { $set: { targetChannel: channelId, updatedAt: new Date() } },
        { upsert: true }
    );

    session.mode = null;

    await ctx.reply(
        `✅ <b>Channel Connected!</b>\n📢 <b>Target:</b> <code>${escapeHtml(channelDisplay)}</code>`,
        {
            parse_mode: 'HTML',
            reply_markup: { remove_keyboard: true }
        }
    );

    return sendAdminPanel(ctx, false);
});

adminBot.on('photo', async (ctx) => {
    const session = getSession(ctx.from.id);

    if (session.mode === 'upload_thumb') {
        const largest = ctx.message.photo[ctx.message.photo.length - 1];
        session.draft.thumbFileId = largest.file_id;
        session.mode = 'upload_caption';

        return ctx.reply(
            `✍️ <b>Step 2/3: Send Post Caption</b>\n\n` +
            `Type the caption text that will appear below the thumbnail in your channel.\n` +
            `Send <code>skip</code> if you don't want a caption.`,
            { parse_mode: 'HTML' }
        );
    }

    if (session.mode === 'upload_media') {
        try {
            const copied = await ctx.telegram.copyMessage(DB_CHANNEL_ID, ctx.chat.id, ctx.message.message_id);
            session.draft.mediaItems.push({ msgId: Number(copied.message_id), type: 'photo' });
            return ctx.reply(
                `📥 Added photo to Vault batch (<b>${session.draft.mediaItems.length}</b> item(s)).\n` +
                `Send more videos/photos/files or tap <b>Publish Now</b>.`,
                {
                    parse_mode: 'HTML',
                    ...Markup.inlineKeyboard([
                        [Markup.button.callback('✅ Publish Now', 'adm_publish_draft')],
                        [Markup.button.callback('❌ Cancel', 'adm_cancel_draft')]
                    ])
                }
            );
        } catch (err) {
            console.error('DB Channel copy error:', err.message);
            return ctx.reply(
                '⚠️ <b>Warning:</b> Could not save photo into the central <b>Vault DB Channel</b>.\n' +
                '👉 Make sure both <b>Admin Bot</b> and <b>Video Bot</b> are added as <b>Administrators</b> in <code>DB_CHANNEL_ID</code>.',
                { parse_mode: 'HTML' }
            );
        }
    }
});

adminBot.on(['video', 'document'], async (ctx) => {
    const session = getSession(ctx.from.id);
    if (session.mode !== 'upload_media') {
        return ctx.reply(
            '⚠️ <b>Warning:</b> Start a post first using <code>/post</code> or <b>📤 Create Post</b> before sending videos/files.',
            { parse_mode: 'HTML' }
        );
    }

    const mediaType = ctx.message.video ? 'video' : 'document';
    try {
        const copied = await ctx.telegram.copyMessage(DB_CHANNEL_ID, ctx.chat.id, ctx.message.message_id);
        session.draft.mediaItems.push({ msgId: Number(copied.message_id), type: mediaType });

        return ctx.reply(
            `📥 Added ${mediaType} to Vault batch (<b>${session.draft.mediaItems.length}</b> item(s)).\n` +
            `Send more media or tap <b>Publish Now</b>.`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [Markup.button.callback('✅ Publish Now', 'adm_publish_draft')],
                    [Markup.button.callback('❌ Cancel', 'adm_cancel_draft')]
                ])
            }
        );
    } catch (err) {
        console.error('DB Channel copy error:', err.message);
        return ctx.reply(
            '⚠️ <b>Warning:</b> Could not save media into the central <b>Vault DB Channel</b>.\n' +
            '👉 Make sure both <b>Admin Bot</b> and <b>Video Bot</b> are added as <b>Administrators</b> in <code>DB_CHANNEL_ID</code>.',
            { parse_mode: 'HTML' }
        );
    }
});

adminBot.on('text', async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;

    const session = getSession(ctx.from.id);
    const adminId = String(ctx.from.id);

    if (text === '❌ Cancel') {
        session.mode = null;
        await ctx.reply('↩️ Cancelled.', { reply_markup: { remove_keyboard: true } });
        return sendAdminPanel(ctx, false);
    }

    if (session.mode === 'set_channel') {
        const formatted = normalizeChannel(text);
        if (!formatted) {
            return ctx.reply(
                '⚠️ <b>Warning:</b> Invalid channel format.\n👉 Use <b>📢 Choose My Channel</b> or send <code>@username</code> / <code>-100xxxxxxxxxx</code>.',
                { parse_mode: 'HTML' }
            );
        }

        const permCheck = await verifyBotIsChannelAdmin(adminBot, formatted, 'Admin Bot');
        if (!permCheck.ok) {
            return ctx.reply(permCheck.reason, { parse_mode: 'HTML' });
        }

        await PartnerAdmin.updateOne(
            { adminId },
            { $set: { targetChannel: formatted, updatedAt: new Date() } },
            { upsert: true }
        );
        session.mode = null;
        await ctx.reply(`✅ Post channel saved: <code>${escapeHtml(formatted)}</code>`, {
            parse_mode: 'HTML',
            reply_markup: { remove_keyboard: true }
        });
        return sendAdminPanel(ctx, false);
    }

    if (session.mode && session.mode.startsWith('set_ad_')) {
        const slotIndex = Number(session.mode.replace('set_ad_', '')) - 1;
        if (!isValidHttpUrl(text)) {
            return ctx.reply(
                '⚠️ <b>Warning:</b> Invalid URL format.\n👉 Send a valid link starting with <code>https://</code> or <code>http://</code>.',
                { parse_mode: 'HTML' }
            );
        }

        const partner = await getOrCreatePartner(adminId);
        const updatedAds = [...partner.adLinks];
        updatedAds[slotIndex] = text;
        const cleanedAds = updatedAds.filter(Boolean).slice(0, 3);

        await PartnerAdmin.updateOne(
            { adminId },
            { $set: { adLinks: cleanedAds, updatedAt: new Date() } },
            { upsert: true }
        );
        session.mode = null;
        await ctx.reply(`✅ Ad Link #${slotIndex + 1} updated.`);
        return sendAdminPanel(ctx, false);
    }

    if (session.mode === 'upload_caption') {
        session.draft.caption = text.toLowerCase() === 'skip' ? '' : text;
        session.mode = 'upload_media';

        return ctx.reply(
            `🎬 <b>Step 3/3: Send Video(s) / Media</b>\n\n` +
            `Send one or more videos/documents/photos to store in the Vault DB.\n` +
            `When ready, tap <b>Publish Now</b>.`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [Markup.button.callback('✅ Publish Now', 'adm_publish_draft')],
                    [Markup.button.callback('❌ Cancel', 'adm_cancel_draft')]
                ])
            }
        );
    }
});

async function publishDraft(ctx) {
    const adminId = String(ctx.from.id);
    const session = getSession(adminId);
    const partner = await getOrCreatePartner(adminId);

    if (!partner.targetChannel) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> Post Channel is not set yet.\n👉 Open <code>/settings</code> and select your channel first.',
            { parse_mode: 'HTML' }
        );
    }

    if (!session.draft.thumbFileId && session.draft.mediaItems.length === 0) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> Thumbnail and Video/Media files are both missing.\n👉 Send a thumbnail photo first, then caption, then your video/file.',
            { parse_mode: 'HTML' }
        );
    }

    if (!session.draft.thumbFileId) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> Thumbnail image is missing.\n👉 Please send a thumbnail photo before publishing.',
            { parse_mode: 'HTML' }
        );
    }

    if (session.draft.mediaItems.length === 0) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> No video or media file has been uploaded yet.\n👉 Send at least one video/document/photo before clicking Publish Now.',
            { parse_mode: 'HTML' }
        );
    }

    if (!VIDEO_BOT_USERNAME) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> <code>VIDEO_BOT_USERNAME</code> is not configured in server environment variables.',
            { parse_mode: 'HTML' }
        );
    }

    const adminPerm = await verifyBotIsChannelAdmin(adminBot, partner.targetChannel, 'Admin Bot');
    if (!adminPerm.ok) {
        return ctx.reply(adminPerm.reason, { parse_mode: 'HTML' });
    }

    const statusMsg = await ctx.reply('⏳ <b>Publishing to your channel...</b>', { parse_mode: 'HTML' });

    try {
        const token = crypto.randomBytes(6).toString('hex');
        const cleanItems = session.draft.mediaItems.map(item => ({
            msgId: Number(item.msgId),
            type: String(item.type)
        }));

        await VaultPost.create({
            token,
            ownerId: adminId,
            targetChannel: partner.targetChannel,
            caption: session.draft.caption,
            thumbFileId: session.draft.thumbFileId,
            vaultItems: cleanItems,
            protectContent: partner.protectContent,
            autoDeleteMinutes: partner.autoDeleteMinutes
        });

        const cleanBotUser = VIDEO_BOT_USERNAME.replace(/^@/, '').trim();
        const deepLink = `https://t.me/${cleanBotUser}?start=${token}`;
        const postCaption = session.draft.caption
            ? `${escapeHtml(session.draft.caption)}\n\n📦 <b>Files:</b> ${cleanItems.length}`
            : `📦 <b>Files:</b> ${cleanItems.length}`;

        await adminBot.telegram.sendPhoto(partner.targetChannel, session.draft.thumbFileId, {
            caption: postCaption,
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.url('🎬 Watch Full Video', deepLink)]
            ])
        });

        session.mode = null;
        session.draft = { thumbFileId: null, caption: '', mediaItems: [] };

        await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});

        return ctx.reply(
            `🚀 <b>Published Successfully!</b>\n` +
            `📢 <b>Channel:</b> <code>${escapeHtml(partner.targetChannel)}</code>\n` +
            `🔗 <b>Vault Link:</b> <code>${deepLink}</code>`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [Markup.button.callback('⚙️ Settings', 'adm_open_panel')],
                    [Markup.button.callback('📊 View Stats', 'adm_stats')]
                ])
            }
        );
    } catch (err) {
        console.error('❌ Publish Error:', err);
        await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
        return ctx.reply(
            `⚠️ <b>Warning — Publish Failed!</b>\n` +
            `<b>Reason:</b> <code>${escapeHtml(err.description || err.message || 'Unknown error')}</code>\n\n` +
            `👉 Make sure Admin Bot is an <b>Administrator</b> with <b>Post Messages</b> permission in <code>${escapeHtml(partner.targetChannel)}</code>.`,
            { parse_mode: 'HTML' }
        );
    }
}

adminBot.action('adm_publish_draft', async (ctx) => {
    await ctx.answerCbQuery('Publishing...').catch(() => {});
    await publishDraft(ctx);
});

adminBot.action('adm_cancel_draft', async (ctx) => {
    await ctx.answerCbQuery('Cancelled').catch(() => {});
    const session = getSession(ctx.from.id);
    session.mode = null;
    session.draft = { thumbFileId: null, caption: '', mediaItems: [] };
    await sendAdminPanel(ctx, true);
});

// ==========================================
// 5. VIDEO BOT (NO COMMANDS — PURE DELIVERY)
// ==========================================
async function deliverVaultContent(ctx, vaultDoc) {
    const statusMsg = await ctx.reply('⚡ <b>Unlocking Vault stream...</b>', { parse_mode: 'HTML' });
    const deliveredMsgIds = [];

    for (const item of vaultDoc.vaultItems) {
        try {
            const sent = await videoBot.telegram.copyMessage(
                ctx.chat.id,
                DB_CHANNEL_ID,
                item.msgId,
                { protect_content: vaultDoc.protectContent }
            );
            deliveredMsgIds.push(sent.message_id);
        } catch (err) {
            console.error('❌ VideoBot copyMessage error:', err.message);
        }
    }

    await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});

    if (deliveredMsgIds.length === 0) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> Could not deliver media from Vault DB.\n' +
            '👉 Ensure <b>Video Bot</b> is added as an <b>Administrator</b> in <code>DB_CHANNEL_ID</code>.',
            { parse_mode: 'HTML' }
        );
    }

    const noticeMsg = await ctx.reply(
        `⏳ Auto-deletes in <b>${vaultDoc.autoDeleteMinutes} minutes</b>.${vaultDoc.protectContent ? '\n🔒 Forwarding/saving is disabled.' : ''}`,
        { parse_mode: 'HTML' }
    );

    await VaultPost.updateOne({ _id: vaultDoc._id }, { $inc: { views: 1 } });

    const delayMs = (vaultDoc.autoDeleteMinutes || 30) * 60 * 1000;
    setTimeout(async () => {
        for (const mid of deliveredMsgIds) {
            await videoBot.telegram.deleteMessage(ctx.chat.id, mid).catch(() => {});
        }
        await videoBot.telegram.deleteMessage(ctx.chat.id, noticeMsg.message_id).catch(() => {});
    }, delayMs);
}

videoBot.start(async (ctx) => {
    const rawText = (ctx.message && ctx.message.text) ? ctx.message.text.trim() : '';
    const textPayload = rawText.includes(' ') ? rawText.split(/\s+/).slice(1).join(' ').trim() : '';
    const payload = String(ctx.startPayload || ctx.payload || textPayload || '').trim();

    console.log(`📥 VideoBot /start from user=${ctx.from && ctx.from.id}, payload="${payload}"`);

    if (!payload) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> Direct bot access without a video token is not supported.\n' +
            '👉 Tap <b>🎬 Watch Full Video</b> on a channel post to begin.',
            { parse_mode: 'HTML' }
        );
    }

    if (payload.startsWith('unlock_')) {
        const ticketId = payload.replace('unlock_', '').trim();
        const ticketDoc = await UnlockTicket.findOne({ ticket: ticketId, userId: String(ctx.from.id) });

        if (!ticketDoc) {
            return ctx.reply(
                '⚠️ <b>Warning:</b> Verification ticket expired or invalid.\n' +
                '👉 Tap <b>🎬 Watch Full Video</b> again to open the gate.',
                { parse_mode: 'HTML' }
            );
        }

        const vaultDoc = await VaultPost.findOne({ token: ticketDoc.token });
        await UnlockTicket.deleteOne({ _id: ticketDoc._id });

        if (!vaultDoc) {
            return ctx.reply(
                '⚠️ <b>Warning:</b> Requested Vault content was not found.',
                { parse_mode: 'HTML' }
            );
        }

        return deliverVaultContent(ctx, vaultDoc);
    }

    const vaultDoc = await VaultPost.findOne({ token: payload });
    if (!vaultDoc) {
        return ctx.reply(
            '⚠️ <b>Warning:</b> Video link is invalid or expired.',
            { parse_mode: 'HTML' }
        );
    }

    const partner = await PartnerAdmin.findOne({ adminId: vaultDoc.ownerId });
    const ads = (partner && Array.isArray(partner.adLinks))
        ? partner.adLinks.filter(isValidHttpUrl).slice(0, 3)
        : [];

    const miniAppUrl = `${BASE_URL}/vault-gate?token=${encodeURIComponent(payload)}&uid=${encodeURIComponent(String(ctx.from.id))}`;

    return ctx.reply(
        `🎬 <b>${escapeHtml(vaultDoc.caption || 'Vault Video Ready')}</b>\n` +
        `Steps required: <b>${ads.length > 0 ? ads.length : 1}</b>`,
        {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.webApp('▶️ Watch Video', miniAppUrl)]
            ])
        }
    );
});

// Ignore other slash commands silently while keeping normal messages & callbacks intact
videoBot.on('text', async (ctx, next) => {
    if (ctx.message.text.trim().startsWith('/')) {
        return;
    }
    return next();
});

// ==========================================
// 6. BRAND-NEW MINI APP SERVER (/vault-gate)
// ==========================================
const app = express();
app.use(express.json());

app.get('/', (req, res) => {
    res.status(200).send('Vault Server Running');
});

app.get('/vault-gate', async (req, res) => {
    const token = String(req.query.token || '').trim();
    const uid = String(req.query.uid || '').trim();

    if (!token || !uid) {
        return res.status(400).send('<h3 style="color:#fff;background:#09090b;padding:40px;font-family:sans-serif;">Missing session parameters.</h3>');
    }

    const vaultDoc = await VaultPost.findOne({ token });
    if (!vaultDoc) {
        return res.status(404).send('<h3 style="color:#fff;background:#09090b;padding:40px;font-family:sans-serif;">Vault item not found.</h3>');
    }

    const partner = await PartnerAdmin.findOne({ adminId: vaultDoc.ownerId });
    const rawAds = (partner && Array.isArray(partner.adLinks))
        ? partner.adLinks.filter(isValidHttpUrl).slice(0, 3)
        : [];

    const safeAdsJson = JSON.stringify(rawAds);
    const safeToken = JSON.stringify(token);
    const safeUid = JSON.stringify(uid);
    const safeBotUsername = JSON.stringify((VIDEO_BOT_USERNAME || '').replace(/^@/, ''));
    const safeTitle = escapeHtml(vaultDoc.caption || 'Private Vault Stream');

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Vault Gate</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  :root {
    --bg: #07070a;
    --panel: #111117;
    --border: rgba(255,255,255,0.08);
    --accent: #f43f5e;
    --accent-soft: rgba(244,63,94,0.14);
    --ok: #10b981;
    --text: #f8fafc;
    --muted: #94a3b8;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
  body {
    min-height: 100vh;
    background: radial-gradient(circle at 50% -10%, rgba(244,63,94,0.18), transparent 55%), var(--bg);
    color: var(--text);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .vault-shell {
    width: 100%;
    max-width: 400px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 24px;
    padding: 24px;
    box-shadow: 0 24px 60px rgba(0,0,0,0.65);
  }
  .tag {
    display: inline-block;
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent);
    background: var(--accent-soft);
    padding: 5px 10px;
    border-radius: 999px;
    font-weight: 700;
    margin-bottom: 12px;
  }
  h1 { font-size: 19px; font-weight: 800; line-height: 1.3; margin-bottom: 6px; }
  .sub { font-size: 13px; color: var(--muted); margin-bottom: 18px; }
  .meter-wrap {
    height: 7px;
    width: 100%;
    background: rgba(255,255,255,0.06);
    border-radius: 99px;
    overflow: hidden;
    margin-bottom: 20px;
  }
  .meter-fill {
    height: 100%;
    width: 0%;
    background: linear-gradient(90deg, #f43f5e, #fb7185);
    transition: width 0.35s ease;
  }
  .step-card {
    background: rgba(255,255,255,0.02);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 14px;
    margin-bottom: 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .step-title { font-size: 14px; font-weight: 700; }
  .step-desc { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .btn {
    border: none;
    border-radius: 12px;
    padding: 10px 14px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    transition: transform 0.12s ease, opacity 0.2s ease;
  }
  .btn:active { transform: scale(0.97); }
  .btn-primary { background: var(--accent); color: #fff; }
  .btn-disabled { background: rgba(255,255,255,0.07); color: var(--muted); cursor: not-allowed; }
  .btn-done { background: rgba(16,185,129,0.16); color: var(--ok); cursor: default; }
  .claim-box {
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--border);
  }
  .claim-btn {
    width: 100%;
    padding: 14px;
    border-radius: 14px;
    font-size: 14px;
    font-weight: 800;
    border: none;
    background: var(--ok);
    color: #04130d;
    cursor: pointer;
    display: none;
  }
  .status-msg {
    font-size: 12px;
    color: var(--muted);
    text-align: center;
    margin-top: 10px;
    min-height: 18px;
  }
</style>
</head>
<body>
  <div class="vault-shell">
    <div class="tag">Vault Access Gate</div>
    <h1>${safeTitle}</h1>
    <p class="sub" id="subtitle">Complete each sponsor step (5s minimum per step) to unlock.</p>

    <div class="meter-wrap">
      <div class="meter-fill" id="meter"></div>
    </div>

    <div id="steps-container"></div>

    <div class="claim-box">
      <button class="claim-btn" id="claim-btn" onclick="issueUnlock()">🔓 Deliver Video in Bot</button>
      <div class="status-msg" id="status-msg"></div>
    </div>
  </div>

<script>
  const ADS = ${safeAdsJson};
  const TOKEN = ${safeToken};
  const UID = ${safeUid};
  const BOT_USER = ${safeBotUsername};

  if (window.Telegram && window.Telegram.WebApp) {
    window.Telegram.WebApp.ready();
    window.Telegram.WebApp.expand();
  }

  const totalSteps = ADS.length;
  const completed = new Array(totalSteps).fill(false);
  let activeIndex = null;
  let awayAt = 0;

  const container = document.getElementById('steps-container');
  const meter = document.getElementById('meter');
  const claimBtn = document.getElementById('claim-btn');
  const statusMsg = document.getElementById('status-msg');

  function renderSteps() {
    container.innerHTML = '';
    if (totalSteps === 0) {
      meter.style.width = '100%';
      claimBtn.style.display = 'block';
      document.getElementById('subtitle').textContent = 'Ready for immediate delivery.';
      return;
    }

    for (let i = 0; i < totalSteps; i++) {
      const unlocked = i === 0 || completed[i - 1];
      const done = completed[i];

      const row = document.createElement('div');
      row.className = 'step-card';

      const info = document.createElement('div');
      info.innerHTML = '<div class="step-title">Sponsor Step ' + (i + 1) + '</div>' +
                       '<div class="step-desc">' + (done ? 'Verified' : unlocked ? 'Open link & stay 5s' : 'Complete previous step first') + '</div>';

      const actionBtn = document.createElement('button');
      if (done) {
        actionBtn.className = 'btn btn-done';
        actionBtn.textContent = '✓ Done';
        actionBtn.disabled = true;
      } else if (unlocked) {
        actionBtn.className = 'btn btn-primary';
        actionBtn.textContent = 'Open';
        actionBtn.onclick = () => startSponsor(i);
      } else {
        actionBtn.className = 'btn btn-disabled';
        actionBtn.textContent = 'Locked';
        actionBtn.disabled = true;
      }

      row.appendChild(info);
      row.appendChild(actionBtn);
      container.appendChild(row);
    }

    const doneCount = completed.filter(Boolean).length;
    meter.style.width = Math.round((doneCount / totalSteps) * 100) + '%';

    if (doneCount === totalSteps) {
      claimBtn.style.display = 'block';
      statusMsg.textContent = 'All steps verified. Tap below to receive your video.';
    }
  }

  function startSponsor(index) {
    activeIndex = index;
    awayAt = Date.now();
    statusMsg.textContent = 'Verifying Step ' + (index + 1) + '... stay on sponsor page for at least 5 seconds.';
    window.open(ADS[index], '_blank', 'noopener,noreferrer');
  }

  document.addEventListener('visibilitychange', () => {
    if (activeIndex === null) return;
    if (document.hidden) {
      awayAt = Date.now();
    } else {
      const elapsedSec = (Date.now() - awayAt) / 1000;
      const idx = activeIndex;
      activeIndex = null;

      if (elapsedSec >= 5) {
        completed[idx] = true;
        statusMsg.textContent = 'Step ' + (idx + 1) + ' verified!';
        renderSteps();
      } else {
        statusMsg.textContent = 'Too fast (' + elapsedSec.toFixed(1) + 's). Please spend at least 5 seconds on Step ' + (idx + 1) + '.';
      }
    }
  });

  async function issueUnlock() {
    claimBtn.disabled = true;
    statusMsg.textContent = 'Generating secure delivery token...';
    try {
      const resp = await fetch('/api/issue-unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, uid: UID })
      });
      const data = await resp.json();
      if (!data.ok || !data.ticket) {
        statusMsg.textContent = data.error || 'Could not issue unlock ticket.';
        claimBtn.disabled = false;
        return;
      }

      const botDeepLink = 'https://t.me/' + BOT_USER + '?start=unlock_' + data.ticket;
      if (window.Telegram && window.Telegram.WebApp) {
        window.Telegram.WebApp.openTelegramLink(botDeepLink);
        setTimeout(() => window.Telegram.WebApp.close(), 350);
      } else {
        window.location.href = botDeepLink;
      }
    } catch {
      statusMsg.textContent = 'Network error. Please try again.';
      claimBtn.disabled = false;
    }
  }

  renderSteps();
</script>
</body>
</html>`);
});

app.post('/api/issue-unlock', async (req, res) => {
    try {
        const { token, uid } = req.body || {};
        if (!token || !uid) {
            return res.status(400).json({ ok: false, error: 'Invalid request' });
        }

        const vaultDoc = await VaultPost.findOne({ token: String(token) });
        if (!vaultDoc) {
            return res.status(404).json({ ok: false, error: 'Content not found' });
        }

        const ticket = crypto.randomBytes(12).toString('hex');
        await UnlockTicket.create({
            ticket,
            token: String(token),
            userId: String(uid)
        });

        return res.json({ ok: true, ticket });
    } catch (err) {
        console.error('Issue unlock error:', err.message);
        return res.status(500).json({ ok: false, error: 'Server error' });
    }
});

// ==========================================
// 7. START SERVER, COMMAND MENU & BOTH BOTS
// ==========================================
app.listen(PORT, async () => {
    console.log(`🌐 Vault Server listening on port ${PORT}`);

    const [admRes, vidRes] = await Promise.allSettled([
        adminBot.launch(),
        videoBot.launch()
    ]);

    if (admRes.status === 'fulfilled') {
        console.log('🛠️ Admin Bot launched');
        try {
            await adminBot.telegram.setMyCommands([
                { command: 'start', description: 'Welcome & get started' },
                { command: 'settings', description: 'Channel, ads & lock settings' },
                { command: 'post', description: 'Create & publish a new video post' },
                { command: 'stats', description: 'Check total & per-video views' }
            ]);
            console.log('📋 Admin Bot slash commands registered');
        } catch (err) {
            console.error('❌ setMyCommands error:', err.message);
        }
    } else {
        console.error('❌ Admin Bot launch error:', admRes.reason && admRes.reason.message);
    }

    if (vidRes.status === 'fulfilled') {
        console.log('📦 Video Bot launched (command-free mode)');
    } else {
        console.error('❌ Video Bot launch error:', vidRes.reason && vidRes.reason.message);
    }
});

process.once('SIGINT', () => {
    adminBot.stop('SIGINT');
    videoBot.stop('SIGINT');
    process.exit(0);
});
process.once('SIGTERM', () => {
    adminBot.stop('SIGTERM');
    videoBot.stop('SIGTERM');
    process.exit(0);
});
