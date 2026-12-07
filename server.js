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
    adLinks: { type: [String], default: [] }, // Up to 3 ad links
    protectContent: { type: Boolean, default: true },
    autoDeleteMinutes: { type: Number, default: 30 },
    updatedAt: { type: Date, default: Date.now }
});

const mediaVaultSchema = new mongoose.Schema({
    token: { type: String, required: true, unique: true },
    ownerId: { type: String, required: true },
    targetChannel: { type: String, required: true },
    caption: { type: String, default: '' },
    thumbFileId: { type: String, required: true },
    mediaItems: [{
        msgId: Number,
        type: String // 'video' | 'document' | 'photo'
    }],
    protectContent: { type: Boolean, default: true },
    autoDeleteMinutes: { type: Number, default: 30 },
    views: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
});

const unlockTicketSchema = new mongoose.Schema({
    ticket: { type: String, required: true, unique: true },
    token: { type: String, required: true },
    userId: { type: String, required: true },
    createdAt: { type: Date, default: Date.now, expires: 900 } // Valid 15 mins
});

const PartnerAdmin = mongoose.model('PartnerAdmin', partnerAdminSchema);
const MediaVault = mongoose.model('MediaVault', mediaVaultSchema);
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

const adminSessions = new Map();

function getSession(adminId) {
    const key = String(adminId);
    if (!adminSessions.has(key)) {
        adminSessions.set(key, {
            mode: null, // 'set_channel' | 'set_ad_1' | 'set_ad_2' | 'set_ad_3' | 'upload_thumb' | 'upload_caption' | 'upload_media'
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
            '⚠️ Please set your <b>Post Channel</b> first using <code>/settings</code> or <b>📢 Set Post Channel</b>.',
            { parse_mode: 'HTML' }
        );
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
    const recentPosts = await MediaVault.find({ ownerId: adminId }).sort({ createdAt: -1 }).limit(10);
    const allUserPosts = await MediaVault.find({ ownerId: adminId }, { views: 1 });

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

// Slash Commands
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

// Inline Callbacks
adminBot.action('adm_open_panel', async (ctx) => {
    await ctx.answerCbQuery();
    const session = getSession(ctx.from.id);
    session.mode = null;
    await sendAdminPanel(ctx, true);
});

adminBot.action('adm_stats', async (ctx) => {
    await ctx.answerCbQuery();
    await sendStatsView(ctx, true);
});

adminBot.action('adm_set_channel', async (ctx) => {
    await ctx.answerCbQuery();
    const session = getSession(ctx.from.id);
    session.mode = 'set_channel';

    await ctx.reply(
        `📢 <b>Select Your Post Channel</b>\n\n` +
        `Tap <b>📢 Choose My Channel</b> below to pick from your channels.\n` +
        `<i>(You can also type @username or -100... ID manually)</i>`,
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
    await ctx.answerCbQuery();
    const slot = Number(ctx.match[1]);
    const session = getSession(ctx.from.id);
    session.mode = `set_ad_${slot}`;
    await ctx.reply(
        `🔗 <b>Set Ad Link #${slot}</b>\n\n` +
        `Send a valid <code>https://</code> or <code>http://</code> URL.\n` +
        `Type /cancel to abort.`,
        { parse_mode: 'HTML' }
    );
});

adminBot.action('adm_clear_ads', async (ctx) => {
    await ctx.answerCbQuery('Ads cleared');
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
    await ctx.answerCbQuery(nextState ? 'Forward/Save Lock ON' : 'Forward/Save Lock OFF');
    await sendAdminPanel(ctx, true);
});

adminBot.action(/^adm_timer_(15|30|60)$/, async (ctx) => {
    const mins = Number(ctx.match[1]);
    await PartnerAdmin.updateOne(
        { adminId: String(ctx.from.id) },
        { $set: { autoDeleteMinutes: mins, updatedAt: new Date() } }
    );
    await ctx.answerCbQuery(`Auto-delete set to ${mins}m`);
    await sendAdminPanel(ctx, true);
});

adminBot.action('adm_start_upload', async (ctx) => {
    await ctx.answerCbQuery();
    await startUploadFlow(ctx);
});

// Channel Picker Result Handler
adminBot.on('chat_shared', async (ctx) => {
    const shared = ctx.message.chat_shared;
    if (!shared || shared.request_id !== 101) return;

    const channelId = String(shared.chat_id);
    const adminId = String(ctx.from.id);
    const session = getSession(adminId);

    let channelDisplay = channelId;
    try {
        const chatInfo = await ctx.telegram.getChat(channelId);
        if (chatInfo && chatInfo.title) {
            channelDisplay = `${chatInfo.title} (${channelId})`;
        }
    } catch {
        // Fallback to raw ID if info lookup fails
    }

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

// Media & Text Handlers for Upload / Settings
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
            session.draft.mediaItems.push({ msgId: copied.message_id, type: 'photo' });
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
            return ctx.reply('❌ Failed to store file in Vault DB Channel. Verify bot admin permissions in DB_CHANNEL_ID.');
        }
    }
});

adminBot.on(['video', 'document'], async (ctx) => {
    const session = getSession(ctx.from.id);
    if (session.mode !== 'upload_media') return;

    const mediaType = ctx.message.video ? 'video' : 'document';
    try {
        const copied = await ctx.telegram.copyMessage(DB_CHANNEL_ID, ctx.chat.id, ctx.message.message_id);
        session.draft.mediaItems.push({ msgId: copied.message_id, type: mediaType });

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
        return ctx.reply('❌ Failed to store file in Vault DB Channel. Verify bot admin permissions in DB_CHANNEL_ID.');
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
            return ctx.reply('❌ Invalid channel format. Use the button or send `@username` / `-100xxxxxxxxxx`.');
        }
        try {
            await ctx.telegram.getChat(formatted);
        } catch {
            return ctx.reply('❌ Could not access that channel. Make sure the bot is an admin of the channel.');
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
            return ctx.reply('❌ Please send a valid URL starting with <code>https://</code> or <code>http://</code>.', { parse_mode: 'HTML' });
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

    if (!session.draft.thumbFileId || session.draft.mediaItems.length === 0) {
        return ctx.reply('⚠️ Send a thumbnail and at least one video/media file before publishing.');
    }
    if (!partner.targetChannel) {
        return ctx.reply('⚠️ Target post channel is missing. Set it in /settings first.');
    }
    if (!VIDEO_BOT_USERNAME) {
        return ctx.reply('❌ VIDEO_BOT_USERNAME is not configured on the server.');
    }

    const token = crypto.randomBytes(6).toString('hex');

    await MediaVault.create({
        token,
        ownerId: adminId,
        targetChannel: partner.targetChannel,
        caption: session.draft.caption,
        thumbFileId: session.draft.thumbFileId,
        mediaItems: session.draft.mediaItems,
        protectContent: partner.protectContent,
        autoDeleteMinutes: partner.autoDeleteMinutes
    });

    const deepLink = `https://t.me/${VIDEO_BOT_USERNAME.replace(/^@/, '')}?start=${token}`;
    const postCaption = session.draft.caption
        ? `${escapeHtml(session.draft.caption)}\n\n📦 <b>Files:</b> ${session.draft.mediaItems.length}`
        : `📦 <b>Files:</b> ${session.draft.mediaItems.length}`;

    try {
        await adminBot.telegram.sendPhoto(partner.targetChannel, session.draft.thumbFileId, {
            caption: postCaption,
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.url('🎬 Watch Full Video', deepLink)]
            ])
        });
    } catch (err) {
        console.error('Channel post failed:', err.message);
        return ctx.reply('❌ Failed to post to your channel. Check that Admin Bot has post permissions in that channel.');
    }

    session.mode = null;
    session.draft = { thumbFileId: null, caption: '', mediaItems: [] };

    await ctx.reply(
        `🚀 <b>Published to ${escapeHtml(partner.targetChannel)}</b>\n` +
        `🔗 Vault Link: <code>${deepLink}</code>`,
        {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.callback('⚙️ Settings', 'adm_open_panel')],
                [Markup.button.callback('📊 View Stats', 'adm_stats')]
            ])
        }
    );
}

adminBot.action('adm_publish_draft', async (ctx) => {
    await ctx.answerCbQuery();
    await publishDraft(ctx);
});

adminBot.action('adm_cancel_draft', async (ctx) => {
    await ctx.answerCbQuery('Cancelled');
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

    for (const item of vaultDoc.mediaItems) {
        try {
            const sent = await videoBot.telegram.copyMessage(
                ctx.chat.id,
                DB_CHANNEL_ID,
                item.msgId,
                { protect_content: vaultDoc.protectContent }
            );
            deliveredMsgIds.push(sent.message_id);
        } catch (err) {
            console.error('Delivery error:', err.message);
        }
    }

    await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});

    if (deliveredMsgIds.length === 0) {
        return ctx.reply('❌ Media unavailable.');
    }

    const noticeMsg = await ctx.reply(
        `⏳ Auto-deletes in <b>${vaultDoc.autoDeleteMinutes} minutes</b>.${vaultDoc.protectContent ? '\n🔒 Forwarding/saving is disabled.' : ''}`,
        { parse_mode: 'HTML' }
    );

    // Increment full view counter on successful delivery
    await MediaVault.updateOne({ _id: vaultDoc._id }, { $inc: { views: 1 } });

    const delayMs = (vaultDoc.autoDeleteMinutes || 30) * 60 * 1000;
    setTimeout(async () => {
        for (const mid of deliveredMsgIds) {
            await videoBot.telegram.deleteMessage(ctx.chat.id, mid).catch(() => {});
        }
        await videoBot.telegram.deleteMessage(ctx.chat.id, noticeMsg.message_id).catch(() => {});
    }, delayMs);
}

videoBot.start(async (ctx) => {
    const payload = (ctx.startPayload || '').trim();

    if (!payload) {
        return ctx.reply('🔒 Invalid or missing video token.');
    }

    // Verified Mini App unlock ticket flow: unlock_<ticketId>
    if (payload.startsWith('unlock_')) {
        const ticketId = payload.replace('unlock_', '');
        const ticketDoc = await UnlockTicket.findOne({ ticket: ticketId, userId: String(ctx.from.id) });

        if (!ticketDoc) {
            return ctx.reply('⌛ Verification session expired. Open the Watch Video button again.');
        }

        const vaultDoc = await MediaVault.findOne({ token: ticketDoc.token });
        await UnlockTicket.deleteOne({ _id: ticketDoc._id });

        if (!vaultDoc) {
            return ctx.reply('❌ Content not found.');
        }

        return deliverVaultContent(ctx, vaultDoc);
    }

    // Initial entry from channel's "Watch Full Video" button: ?start=<token>
    const vaultDoc = await MediaVault.findOne({ token: payload });
    if (!vaultDoc) {
        return ctx.reply('❌ Link invalid or expired.');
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

// Keep Video Bot strictly command-free
videoBot.on('message', async (ctx, next) => {
    if (ctx.message && ctx.message.text && ctx.message.text.startsWith('/')) {
        return;
    }
    return next();
});

// ==========================================
// 6. BRAND-NEW MINI APP SERVER (/vault-gate)
// ==========================================
const app = express();
app.use(express.json());

app.get('/vault-gate', async (req, res) => {
    const token = String(req.query.token || '').trim();
    const uid = String(req.query.uid || '').trim();

    if (!token || !uid) {
        return res.status(400).send('<h3 style="color:#fff;background:#09090b;padding:40px;font-family:sans-serif;">Missing session parameters.</h3>');
    }

    const vaultDoc = await MediaVault.findOne({ token });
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

        const vaultDoc = await MediaVault.findOne({ token: String(token) });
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

    try {
        await adminBot.launch();
        console.log('🛠️ Admin Bot launched');

        await adminBot.telegram.setMyCommands([
            { command: 'start', description: 'Welcome & get started' },
            { command: 'settings', description: 'Channel, ads & lock settings' },
            { command: 'post', description: 'Create & publish a new video post' },
            { command: 'stats', description: 'Check total & per-video views' }
        ]);
        console.log('📋 Admin Bot slash commands registered');
    } catch (err) {
        console.error('❌ Admin Bot launch error:', err.message);
    }

    try {
        await videoBot.launch();
        console.log('📦 Video Bot launched (command-free mode)');
    } catch (err) {
        console.error('❌ Video Bot launch error:', err.message);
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
