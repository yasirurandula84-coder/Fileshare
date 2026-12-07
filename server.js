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

function formatAdminGreeting(from = {}) {
    if (from.username) {
        return `@${escapeHtml(from.username)}`;
    }
    const fullName = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
    return escapeHtml(fullName || 'Partner');
}

async function verifyBotIsChannelAdmin(botInstance, channelId, roleLabel = 'Bot') {
    try {
        const me = await botInstance.telegram.getMe();
        const member = await botInstance.telegram.getChatMember(channelId, me.id);

        if (!member || (member.status !== 'administrator' && member.status !== 'creator')) {
            return {
                ok: false,
                reason:
                    `⚠️ <b>Channel Permission Warning</b>\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `<b>${escapeHtml(roleLabel)}</b> (<code>@${escapeHtml(me.username)}</code>) is currently <b>not an Administrator</b> in channel <code>${escapeHtml(channelId)}</code>.\n\n` +
                    `<b>How to fix this:</b>\n` +
                    `1. Open your channel info → <b>Administrators</b> → <b>Add Admin</b>.\n` +
                    `2. Search for <code>@${escapeHtml(me.username)}</code> and add it.\n` +
                    `3. Make sure <b>Post Messages</b> permission is turned <b>ON</b>, then try again.`
            };
        }

        if (member.status === 'administrator' && member.can_post_messages === false) {
            return {
                ok: false,
                reason:
                    `⚠️ <b>Post Permission Disabled</b>\n` +
                    `━━━━━━━━━━━━━━━━━━━━━━\n` +
                    `<b>${escapeHtml(roleLabel)}</b> (<code>@${escapeHtml(me.username)}</code>) is an admin in <code>${escapeHtml(channelId)}</code>, but <b>Post Messages</b> is turned <b>OFF</b>.\n\n` +
                    `👉 Enable <b>Post Messages</b> in your channel administrator rights and try again.`
            };
        }

        return { ok: true, botUsername: me.username };
    } catch {
        return {
            ok: false,
            reason:
                `⚠️ <b>Could Not Verify Channel Access</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `Unable to verify <b>${escapeHtml(roleLabel)}</b> permissions in <code>${escapeHtml(channelId)}</code>.\n\n` +
                `👉 Please verify that the channel ID/username is correct and that the bot is added as an <b>Administrator</b> with <b>Post Messages</b> enabled.`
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
    onboarded: { type: Boolean, default: false },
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
        return `  ${i + 1}. ${link ? `<code>${escapeHtml(link)}</code>` : '<i>Not configured yet</i>'}`;
    }).join('\n');

    return (
        `🎛️ <b>VAULT PARTNER CONTROL CENTER</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Customize how your channel posts are published and how viewers unlock your videos.\n\n` +
        `📢 <b>Target Channel:</b> ${partner.targetChannel ? `<code>${escapeHtml(partner.targetChannel)}</code>` : '<i>Not connected yet</i>'}\n` +
        `🔒 <b>Content Protection:</b> <b>${partner.protectContent ? 'Active (Forward & Save Blocked)' : 'Disabled (Forward & Save Allowed)'}</b>\n` +
        `⏳ <b>Auto-Delete Window:</b> <b>${partner.autoDeleteMinutes} minutes</b> after delivery\n\n` +
        `🔗 <b>Sponsor Ad Links (Up to 3 Steps):</b>\n${ads}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Select an action below to update your configuration:`
    );
}

function buildPanelKeyboard(partner) {
    return Markup.inlineKeyboard([
        [Markup.button.callback('📢 Connect / Change Channel', 'adm_set_channel')],
        [
            Markup.button.callback('🔗 Set Ad 1', 'adm_set_ad_1'),
            Markup.button.callback('🔗 Set Ad 2', 'adm_set_ad_2'),
            Markup.button.callback('🔗 Set Ad 3', 'adm_set_ad_3')
        ],
        [
            Markup.button.callback('🗑️ Clear All Ads', 'adm_clear_ads'),
            Markup.button.callback(
                partner.protectContent ? '🔒 Lock: ON' : '🔓 Lock: OFF',
                'adm_toggle_lock'
            )
        ],
        [
            Markup.button.callback('⏱️ 15 Min Timer', 'adm_timer_15'),
            Markup.button.callback('⏱️ 30 Min Timer', 'adm_timer_30'),
            Markup.button.callback('⏱️ 60 Min Timer', 'adm_timer_60')
        ],
        [Markup.button.callback('📤 Create New Video Post', 'adm_start_upload')],
        [Markup.button.callback('📊 View Analytics & Views', 'adm_stats')]
    ]);
}

async function sendAdminPanel(ctx, edit = false) {
    const partner = await getOrCreatePartner(ctx.from.id);
    if (!partner.onboarded) {
        partner.onboarded = true;
        await partner.save();
    }

    const text = buildPanelText(partner);
    const keyboard = buildPanelKeyboard(partner);

    if (edit && ctx.callbackQuery) {
        return ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard }).catch(() => {});
    }
    return ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
}

async function startUploadFlow(ctx) {
    const partner = await getOrCreatePartner(ctx.from.id);
    if (!partner.onboarded) {
        partner.onboarded = true;
        await partner.save();
    }

    if (!partner.targetChannel) {
        return ctx.reply(
            `⚠️ <b>Channel Setup Required</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Before creating a video post, you need to connect the channel where your thumbnail post will be published.\n\n` +
            `👉 Tap <b>⚙️ Settings</b> or use <code>/settings</code> and select <b>📢 Connect / Change Channel</b>.`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [Markup.button.callback('⚙️ Open Settings', 'adm_open_panel')]
                ])
            }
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
        `🖼️ <b>Step 1 of 3 — Upload Post Thumbnail</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Send a clear, eye-catching cover photo that will appear on your channel post above the <b>Watch Full Video</b> button.\n\n` +
        `• Target Channel: <code>${escapeHtml(partner.targetChannel)}</code>\n` +
        `• Send <code>/cancel</code> anytime if you want to stop.`,
        { parse_mode: 'HTML' }
    );
}

async function sendStatsView(ctx, edit = false) {
    const adminId = String(ctx.from.id);
    const recentPosts = await VaultPost.find({ ownerId: adminId }).sort({ createdAt: -1 }).limit(10);
    const allUserPosts = await VaultPost.find({ ownerId: adminId }, { views: 1 });

    const totalPosts = allUserPosts.length;
    const totalViews = allUserPosts.reduce((sum, item) => sum + (item.views || 0), 0);

    let listText = '<i>No video posts have been published under your account yet. Use <b>📤 Create New Video Post</b> to publish your first one!</i>';
    if (recentPosts.length > 0) {
        listText = recentPosts.map((p, idx) => {
            const rawLabel = p.caption
                ? (p.caption.length > 28 ? p.caption.slice(0, 28) + '...' : p.caption)
                : `Vault Post #${p.token}`;
            return `${idx + 1}. <b>${escapeHtml(rawLabel)}</b>\n    └ 👁️ <b>${p.views || 0}</b> full unlocked views • 📦 ${p.vaultItems.length} file(s)`;
        }).join('\n');
    }

    const text =
        `📊 <b>PARTNER PERFORMANCE & VIEW STATS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Here is a live summary of your published posts and the full video deliveries completed through the Vault Gate.\n\n` +
        `🎬 <b>Total Published Posts:</b> <b>${totalPosts}</b>\n` +
        `👁️ <b>Total Full Video Views:</b> <b>${totalViews}</b>\n\n` +
        `📌 <b>Recent Posts Breakdown (Latest ${recentPosts.length}):</b>\n${listText}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `<i>Views increase each time a viewer completes the gate and receives the video in the delivery bot.</i>`;

    const kb = Markup.inlineKeyboard([
        [
            Markup.button.callback('🔄 Refresh Stats', 'adm_stats'),
            Markup.button.callback('⚙️ Settings', 'adm_open_panel')
        ],
        [Markup.button.callback('📤 Create New Video Post', 'adm_start_upload')]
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

    const partner = await getOrCreatePartner(ctx.from.id);
    const greetingUser = formatAdminGreeting(ctx.from);

    const hasExistingSetup = Boolean(partner.onboarded || partner.targetChannel || (partner.adLinks && partner.adLinks.length > 0));

    if (hasExistingSetup) {
        return ctx.reply(
            `Hey ${greetingUser}\n\n` +
            `Ready to publish a new video or adjust your channel and ad settings? Choose an option below:`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [
                        Markup.button.callback('📤 Create Post', 'adm_start_upload'),
                        Markup.button.callback('⚙️ Settings', 'adm_open_panel')
                    ]
                ])
            }
        );
    }

    return ctx.reply(
        `Hey ${greetingUser}\n\n` +
        `⚡ <b>WELCOME TO VAULT PARTNER STUDIO</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Publish ad-monetized video posts to your Telegram channel without managing your own file bot or server.\n\n` +
        `<b>What you can do here:</b>\n` +
        `• Connect your channel directly from your Telegram channel list.\n` +
        `• Configure up to <b>3 sponsor ad links</b> with timed verification.\n` +
        `• Upload thumbnails, captions, and videos with automatic delivery & expiry.\n\n` +
        `Tap below to begin your setup:`,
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
    await ctx.reply(
        `↩️ <b>Action Cancelled</b>\n` +
        `Your current draft or input session has been cleared safely.`,
        {
            parse_mode: 'HTML',
            reply_markup: { remove_keyboard: true }
        }
    );
    return sendAdminPanel(ctx, false);
});

// Inline Callbacks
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
        `📢 <b>Connect Your Target Channel</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Tap <b>📢 Choose My Channel</b> on the keyboard below to pick directly from the channels where you have admin rights.\n\n` +
        `• Works for both public and private channels.\n` +
        `• You can also type <code>@channelusername</code> or <code>-100...</code> manually.\n` +
        `• Make sure this Admin Bot is added as an <b>Administrator</b> with <b>Post Messages</b> enabled.`,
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
        `🔗 <b>Configure Sponsor Ad Link #${slot}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Send the full destination URL starting with <code>https://</code> or <code>http://</code> that viewers will visit during Step ${slot}.\n\n` +
        `• Viewers must stay on the sponsor page for at least <b>5 seconds</b>.\n` +
        `• Send <code>/cancel</code> to return to settings without changes.`,
        { parse_mode: 'HTML' }
    );
});

adminBot.action('adm_clear_ads', async (ctx) => {
    await ctx.answerCbQuery('All ad links cleared').catch(() => {});
    await PartnerAdmin.updateOne(
        { adminId: String(ctx.from.id) },
        { $set: { adLinks: [], onboarded: true, updatedAt: new Date() } }
    );
    await sendAdminPanel(ctx, true);
});

adminBot.action('adm_toggle_lock', async (ctx) => {
    const partner = await getOrCreatePartner(ctx.from.id);
    const nextState = !partner.protectContent;
    await PartnerAdmin.updateOne(
        { adminId: String(ctx.from.id) },
        { $set: { protectContent: nextState, onboarded: true, updatedAt: new Date() } }
    );
    await ctx.answerCbQuery(nextState ? 'Forward & Save Lock Enabled' : 'Forward & Save Lock Disabled').catch(() => {});
    await sendAdminPanel(ctx, true);
});

adminBot.action(/^adm_timer_(15|30|60)$/, async (ctx) => {
    const mins = Number(ctx.match[1]);
    await PartnerAdmin.updateOne(
        { adminId: String(ctx.from.id) },
        { $set: { autoDeleteMinutes: mins, onboarded: true, updatedAt: new Date() } }
    );
    await ctx.answerCbQuery(`Auto-delete set to ${mins} minutes`).catch(() => {});
    await sendAdminPanel(ctx, true);
});

adminBot.action('adm_start_upload', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await startUploadFlow(ctx);
});

// Channel Picker Result Handler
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
        { $set: { targetChannel: channelId, onboarded: true, updatedAt: new Date() } },
        { upsert: true }
    );

    session.mode = null;

    await ctx.reply(
        `✅ <b>Channel Connected Successfully!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Your new video posts will now be published directly to:\n` +
        `📢 <b>Channel:</b> <code>${escapeHtml(channelDisplay)}</code>\n\n` +
        `You can now use <b>📤 Create New Video Post</b> whenever you are ready.`,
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
            `✍️ <b>Step 2 of 3 — Enter Post Caption</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Great! Your thumbnail image is saved.\n\n` +
            `Now send the caption text you want displayed under the thumbnail in your channel.\n` +
            `• Type <code>skip</code> if you want to publish without a custom caption.`,
            { parse_mode: 'HTML' }
        );
    }

    if (session.mode === 'upload_media') {
        try {
            const copied = await ctx.telegram.copyMessage(DB_CHANNEL_ID, ctx.chat.id, ctx.message.message_id);
            session.draft.mediaItems.push({ msgId: Number(copied.message_id), type: 'photo' });
            return ctx.reply(
                `📥 <b>Photo Stored in Vault</b> (Total attached: <b>${session.draft.mediaItems.length}</b>)\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `You can send additional videos, files, or photos to include in this same unlock pack, or tap <b>✅ Publish Now</b> to post immediately.`,
                {
                    parse_mode: 'HTML',
                    ...Markup.inlineKeyboard([
                        [Markup.button.callback('✅ Publish Now', 'adm_publish_draft')],
                        [Markup.button.callback('❌ Cancel Draft', 'adm_cancel_draft')]
                    ])
                }
            );
        } catch (err) {
            console.error('DB Channel copy error:', err.message);
            return ctx.reply(
                `⚠️ <b>Vault Storage Warning</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `Could not store this photo in the central Vault DB channel (<code>${escapeHtml(String(DB_CHANNEL_ID))}</code>).\n\n` +
                `👉 Please verify that both <b>Admin Bot</b> and <b>Video Bot</b> are added as <b>Administrators</b> in the Vault DB channel.`,
                { parse_mode: 'HTML' }
            );
        }
    }
});

adminBot.on(['video', 'document'], async (ctx) => {
    const session = getSession(ctx.from.id);
    if (session.mode !== 'upload_media') {
        return ctx.reply(
            `⚠️ <b>Upload Flow Not Started</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Please start a post first using <code>/post</code> or <b>📤 Create New Video Post</b> so your files are attached in the right order (Thumbnail → Caption → Media).`,
            { parse_mode: 'HTML' }
        );
    }

    const mediaType = ctx.message.video ? 'video' : 'document';
    try {
        const copied = await ctx.telegram.copyMessage(DB_CHANNEL_ID, ctx.chat.id, ctx.message.message_id);
        session.draft.mediaItems.push({ msgId: Number(copied.message_id), type: mediaType });

        return ctx.reply(
            `📥 <b>${mediaType === 'video' ? 'Video' : 'Document'} Stored in Vault</b> (Total attached: <b>${session.draft.mediaItems.length}</b>)\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Send more videos or files if this post contains multiple parts, or tap <b>✅ Publish Now</b> to send the post to your channel.`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [Markup.button.callback('✅ Publish Now', 'adm_publish_draft')],
                    [Markup.button.callback('❌ Cancel Draft', 'adm_cancel_draft')]
                ])
            }
        );
    } catch (err) {
        console.error('DB Channel copy error:', err.message);
        return ctx.reply(
            `⚠️ <b>Vault Storage Warning</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Could not store this ${mediaType} in the central Vault DB channel (<code>${escapeHtml(String(DB_CHANNEL_ID))}</code>).\n\n` +
            `👉 Please verify that both <b>Admin Bot</b> and <b>Video Bot</b> are added as <b>Administrators</b> in the Vault DB channel.`,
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
        await ctx.reply(
            `↩️ <b>Cancelled</b>\n` +
            `Returned to your partner control panel.`,
            { parse_mode: 'HTML', reply_markup: { remove_keyboard: true } }
        );
        return sendAdminPanel(ctx, false);
    }

    if (session.mode === 'set_channel') {
        const formatted = normalizeChannel(text);
        if (!formatted) {
            return ctx.reply(
                `⚠️ <b>Invalid Channel Format</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `Tap <b>📢 Choose My Channel</b> on the keyboard or enter a valid <code>@channelusername</code> or <code>-100xxxxxxxxxx</code> channel ID.`,
                { parse_mode: 'HTML' }
            );
        }

        const permCheck = await verifyBotIsChannelAdmin(adminBot, formatted, 'Admin Bot');
        if (!permCheck.ok) {
            return ctx.reply(permCheck.reason, { parse_mode: 'HTML' });
        }

        await PartnerAdmin.updateOne(
            { adminId },
            { $set: { targetChannel: formatted, onboarded: true, updatedAt: new Date() } },
            { upsert: true }
        );
        session.mode = null;
        await ctx.reply(
            `✅ <b>Target Channel Saved</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Posts will now go to <code>${escapeHtml(formatted)}</code>.`,
            {
                parse_mode: 'HTML',
                reply_markup: { remove_keyboard: true }
            }
        );
        return sendAdminPanel(ctx, false);
    }

    if (session.mode && session.mode.startsWith('set_ad_')) {
        const slotIndex = Number(session.mode.replace('set_ad_', '')) - 1;
        if (!isValidHttpUrl(text)) {
            return ctx.reply(
                `⚠️ <b>Invalid Sponsor URL</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `Please send a valid web link starting with <code>https://</code> or <code>http://</code>.\n` +
                `Example: <code>https://example.com/offer</code>`,
                { parse_mode: 'HTML' }
            );
        }

        const partner = await getOrCreatePartner(adminId);
        const updatedAds = [...partner.adLinks];
        updatedAds[slotIndex] = text;
        const cleanedAds = updatedAds.filter(Boolean).slice(0, 3);

        await PartnerAdmin.updateOne(
            { adminId },
            { $set: { adLinks: cleanedAds, onboarded: true, updatedAt: new Date() } },
            { upsert: true }
        );
        session.mode = null;
        await ctx.reply(
            `✅ <b>Sponsor Ad Link #${slotIndex + 1} Updated</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Saved link: <code>${escapeHtml(text)}</code>`,
            { parse_mode: 'HTML' }
        );
        return sendAdminPanel(ctx, false);
    }

    if (session.mode === 'upload_caption') {
        session.draft.caption = text.toLowerCase() === 'skip' ? '' : text;
        session.mode = 'upload_media';

        return ctx.reply(
            `🎬 <b>Step 3 of 3 — Send Video(s) or Media Files</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `${session.draft.caption ? `📝 <b>Caption Set:</b> ${escapeHtml(session.draft.caption)}\n` : `📝 <b>Caption:</b> <i>None (skipped)</i>\n`}` +
            `\nNow send one or more video files, documents, or photos to store in the Vault.\n` +
            `Once all files are uploaded, tap <b>✅ Publish Now</b> below.`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [Markup.button.callback('✅ Publish Now', 'adm_publish_draft')],
                    [Markup.button.callback('❌ Cancel Draft', 'adm_cancel_draft')]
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
            `⚠️ <b>Missing Target Channel</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Please open <code>/settings</code> and connect your channel before publishing.`,
            { parse_mode: 'HTML' }
        );
    }

    if (!session.draft.thumbFileId && session.draft.mediaItems.length === 0) {
        return ctx.reply(
            `⚠️ <b>Draft Incomplete (Thumbnail & Media Missing)</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Please start with <code>/post</code>, send a thumbnail photo, enter your caption, and upload at least one video or media file.`,
            { parse_mode: 'HTML' }
        );
    }

    if (!session.draft.thumbFileId) {
        return ctx.reply(
            `⚠️ <b>Thumbnail Image Missing</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Every channel post needs a thumbnail photo. Please send a photo first, then tap <b>Publish Now</b>.`,
            { parse_mode: 'HTML' }
        );
    }

    if (session.draft.mediaItems.length === 0) {
        return ctx.reply(
            `⚠️ <b>No Video or Media Attached</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Please send at least one video, document, or photo before publishing this post.`,
            { parse_mode: 'HTML' }
        );
    }

    if (!VIDEO_BOT_USERNAME) {
        return ctx.reply(
            `⚠️ <b>Server Configuration Warning</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `<code>VIDEO_BOT_USERNAME</code> is missing in the environment configuration.`,
            { parse_mode: 'HTML' }
        );
    }

    const adminPerm = await verifyBotIsChannelAdmin(adminBot, partner.targetChannel, 'Admin Bot');
    if (!adminPerm.ok) {
        return ctx.reply(adminPerm.reason, { parse_mode: 'HTML' });
    }

    const statusMsg = await ctx.reply(
        `⏳ <b>Publishing Your Video Post...</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Registering Vault token and posting to <code>${escapeHtml(partner.targetChannel)}</code>...`,
        { parse_mode: 'HTML' }
    );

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
            ? `${escapeHtml(session.draft.caption)}\n\n📦 <b>Vault Files:</b> ${cleanItems.length}\n⏳ <b>Auto-Expires:</b> ${partner.autoDeleteMinutes} mins after unlock`
            : `📦 <b>Vault Files:</b> ${cleanItems.length}\n⏳ <b>Auto-Expires:</b> ${partner.autoDeleteMinutes} mins after unlock`;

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
            `🚀 <b>Video Post Published Successfully!</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Your post with the <b>Watch Full Video</b> button is now live in your channel.\n\n` +
            `📢 <b>Channel:</b> <code>${escapeHtml(partner.targetChannel)}</code>\n` +
            `📦 <b>Attached Files:</b> <b>${cleanItems.length}</b>\n` +
            `⏳ <b>Auto-Delete Timer:</b> <b>${partner.autoDeleteMinutes} minutes</b>\n` +
            `🔗 <b>Direct Vault Link:</b> <code>${deepLink}</code>`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([
                    [
                        Markup.button.callback('📤 Create Another Post', 'adm_start_upload'),
                        Markup.button.callback('📊 View Stats', 'adm_stats')
                    ],
                    [Markup.button.callback('⚙️ Settings', 'adm_open_panel')]
                ])
            }
        );
    } catch (err) {
        console.error('❌ Publish Error:', err);
        await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
        return ctx.reply(
            `⚠️ <b>Publish Failed</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `Something prevented the post from going live on <code>${escapeHtml(partner.targetChannel)}</code>.\n\n` +
            `<b>Error Details:</b> <code>${escapeHtml(err.description || err.message || 'Unknown error')}</code>\n\n` +
            `👉 Ensure Admin Bot is an <b>Administrator</b> with <b>Post Messages</b> permission in your target channel, then tap <b>Publish Now</b> again.`,
            { parse_mode: 'HTML' }
        );
    }
}

adminBot.action('adm_publish_draft', async (ctx) => {
    await ctx.answerCbQuery('Publishing post...').catch(() => {});
    await publishDraft(ctx);
});

adminBot.action('adm_cancel_draft', async (ctx) => {
    await ctx.answerCbQuery('Draft cancelled').catch(() => {});
    const session = getSession(ctx.from.id);
    session.mode = null;
    session.draft = { thumbFileId: null, caption: '', mediaItems: [] };
    await sendAdminPanel(ctx, true);
});

// ==========================================
// 5. VIDEO BOT (NO COMMANDS — PURE DELIVERY)
// ==========================================
async function deliverVaultContent(ctx, vaultDoc) {
    const statusMsg = await ctx.reply(
        `⚡ <b>Preparing Your Vault Video...</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Verification complete. Sending <b>${vaultDoc.vaultItems.length}</b> file(s) from the Vault right now...`,
        { parse_mode: 'HTML' }
    );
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
            `⚠️ <b>Vault Delivery Interrupted</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `We could not fetch the media files from the Vault storage channel at this moment.\n\n` +
            `👉 Please try again shortly or contact the channel admin if the issue continues.`,
            { parse_mode: 'HTML' }
        );
    }

    const deleteMins = vaultDoc.autoDeleteMinutes || 30;
    const lockNote = vaultDoc.protectContent
        ? `\n🔒 <b>Content Protection:</b> Forwarding, saving, and copying outside Telegram are restricted for this video.`
        : `\n🔓 <b>Content Protection:</b> Standard sharing is enabled for this video.`;

    const noticeMsg = await ctx.reply(
        `⏳ <b>Automatic Cleanup Notice (${deleteMins} Minutes)</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `To keep this delivery stream clean and protected, the video message(s) above will be <b>automatically deleted in ${deleteMins} minutes</b>.\n\n` +
        `• Please watch or finish viewing before the <b>${deleteMins}-minute</b> timer runs out.${lockNote}`,
        { parse_mode: 'HTML' }
    );

    await VaultPost.updateOne({ _id: vaultDoc._id }, { $inc: { views: 1 } });

    const delayMs = deleteMins * 60 * 1000;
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
            `⚠️ <b>Direct Bot Access Notice</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `This delivery bot works exclusively through video posts shared in partner channels.\n\n` +
            `👉 Return to the channel post and tap <b>🎬 Watch Full Video</b> to unlock your stream.`,
            { parse_mode: 'HTML' }
        );
    }

    if (payload.startsWith('unlock_')) {
        const ticketId = payload.replace('unlock_', '').trim();
        const ticketDoc = await UnlockTicket.findOne({ ticket: ticketId, userId: String(ctx.from.id) });

        if (!ticketDoc) {
            return ctx.reply(
                `⚠️ <b>Verification Session Expired</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `Your one-time unlock pass has expired or was already used.\n\n` +
                `👉 Tap <b>🎬 Watch Full Video</b> on the channel post again to open the Vault Gate and generate a fresh pass.`,
                { parse_mode: 'HTML' }
            );
        }

        const vaultDoc = await VaultPost.findOne({ token: ticketDoc.token });
        await UnlockTicket.deleteOne({ _id: ticketDoc._id });

        if (!vaultDoc) {
            return ctx.reply(
                `⚠️ <b>Video Content Unavailable</b>\n` +
                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                `The requested video could not be found in the Vault database.`,
                { parse_mode: 'HTML' }
            );
        }

        return deliverVaultContent(ctx, vaultDoc);
    }

    const vaultDoc = await VaultPost.findOne({ token: payload });
    if (!vaultDoc) {
        return ctx.reply(
            `⚠️ <b>Invalid or Expired Video Link</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `This video link is no longer valid or has expired.\n\n` +
            `👉 Check the channel for the latest post and tap <b>🎬 Watch Full Video</b>.`,
            { parse_mode: 'HTML' }
        );
    }

    const partner = await PartnerAdmin.findOne({ adminId: vaultDoc.ownerId });
    const ads = (partner && Array.isArray(partner.adLinks))
        ? partner.adLinks.filter(isValidHttpUrl).slice(0, 3)
        : [];

    const miniAppUrl = `${BASE_URL}/vault-gate?token=${encodeURIComponent(payload)}&uid=${encodeURIComponent(String(ctx.from.id))}`;
    const stepCount = ads.length > 0 ? ads.length : 1;

    return ctx.reply(
        `🎬 <b>${escapeHtml(vaultDoc.caption || 'Vault Video Stream Ready')}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Your video is locked behind the <b>Vault Access Gate</b>.\n\n` +
        `• <b>Verification Steps:</b> <b>${stepCount}</b>\n` +
        `• <b>Stay Rule:</b> Spend at least <b>5 seconds</b> on each sponsor step\n` +
        `• <b>Auto-Delete After Delivery:</b> <b>${vaultDoc.autoDeleteMinutes} minutes</b>\n\n` +
        `Tap <b>▶️ Open Vault Gate</b> below to complete verification and receive your video:`,
        {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
                [Markup.button.webApp('▶️ Open Vault Gate', miniAppUrl)]
            ])
        }
    );
});

// Keep Video Bot command-free by ignoring slash commands
videoBot.on('text', async (ctx, next) => {
    if (ctx.message.text.trim().startsWith('/')) {
        return;
    }
    return next();
});

// ==========================================
// 6. UPGRADED MINI APP SERVER (/vault-gate)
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
        return res.status(400).send('<h3 style="color:#fff;background:#07080d;padding:40px;font-family:sans-serif;">Missing session parameters.</h3>');
    }

    const vaultDoc = await VaultPost.findOne({ token });
    if (!vaultDoc) {
        return res.status(404).send('<h3 style="color:#fff;background:#07080d;padding:40px;font-family:sans-serif;">Vault item not found.</h3>');
    }

    const partner = await PartnerAdmin.findOne({ adminId: vaultDoc.ownerId });
    const rawAds = (partner && Array.isArray(partner.adLinks))
        ? partner.adLinks.filter(isValidHttpUrl).slice(0, 3)
        : [];

    const safeAdsJson = JSON.stringify(rawAds);
    const safeToken = JSON.stringify(token);
    const safeUid = JSON.stringify(uid);
    const safeBotUsername = JSON.stringify((VIDEO_BOT_USERNAME || '').replace(/^@/, ''));
    const safeTitle = escapeHtml(vaultDoc.caption || 'Protected Vault Stream');
    const safeTimerMins = Number(vaultDoc.autoDeleteMinutes || 30);

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
<title>Vault Gate</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  :root {
    --bg: #06070c;
    --card: rgba(17, 20, 33, 0.88);
    --card-border: rgba(255, 255, 255, 0.09);
    --neon: #6366f1;
    --neon-2: #a855f7;
    --neon-glow: rgba(99, 102, 241, 0.35);
    --success: #10b981;
    --success-bg: rgba(16, 185, 129, 0.14);
    --warn: #f59e0b;
    --text: #f8fafc;
    --sub: #94a3b8;
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    -webkit-tap-highlight-color: transparent;
  }

  body {
    min-height: 100vh;
    background:
      radial-gradient(circle at 15% 0%, rgba(99, 102, 241, 0.24), transparent 45%),
      radial-gradient(circle at 88% 15%, rgba(168, 85, 247, 0.18), transparent 45%),
      var(--bg);
    color: var(--text);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 18px;
  }

  .container {
    width: 100%;
    max-width: 420px;
    background: var(--card);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid var(--card-border);
    border-radius: 26px;
    padding: 24px 20px;
    box-shadow: 0 28px 70px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255,255,255,0.03) inset;
  }

  .top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #c7d2fe;
    background: rgba(99, 102, 241, 0.18);
    border: 1px solid rgba(129, 140, 248, 0.3);
    padding: 6px 11px;
    border-radius: 999px;
  }

  .pill-meta {
    font-size: 11px;
    color: var(--sub);
    background: rgba(255, 255, 255, 0.05);
    padding: 6px 10px;
    border-radius: 999px;
    border: 1px solid var(--card-border);
  }

  .title {
    font-size: 20px;
    font-weight: 800;
    line-height: 1.3;
    letter-spacing: -0.01em;
    margin-bottom: 6px;
  }

  .subtitle {
    font-size: 13px;
    line-height: 1.45;
    color: var(--sub);
    margin-bottom: 18px;
  }

  .progress-card {
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--card-border);
    border-radius: 16px;
    padding: 12px 14px;
    margin-bottom: 18px;
  }

  .progress-header {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    font-weight: 700;
    margin-bottom: 8px;
  }

  .progress-track {
    height: 8px;
    width: 100%;
    background: rgba(255, 255, 255, 0.07);
    border-radius: 999px;
    overflow: hidden;
  }

  .progress-bar {
    height: 100%;
    width: 0%;
    background: linear-gradient(90deg, var(--neon), var(--neon-2), var(--success));
    border-radius: 999px;
    transition: width 0.35s ease;
  }

  .steps-list {
    display: flex;
    flex-direction: column;
    gap: 11px;
  }

  .step-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid var(--card-border);
    border-radius: 18px;
    padding: 14px;
    transition: border-color 0.2s ease, background 0.2s ease;
  }

  .step-item.active {
    border-color: rgba(129, 140, 248, 0.5);
    background: rgba(99, 102, 241, 0.07);
  }

  .step-item.done {
    border-color: rgba(16, 185, 129, 0.35);
    background: rgba(16, 185, 129, 0.05);
  }

  .step-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }

  .step-num {
    width: 34px;
    height: 34px;
    border-radius: 11px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 800;
    font-size: 13px;
    flex-shrink: 0;
    background: rgba(255, 255, 255, 0.06);
    color: var(--sub);
  }

  .step-item.active .step-num {
    background: linear-gradient(135deg, var(--neon), var(--neon-2));
    color: #fff;
    box-shadow: 0 6px 18px var(--neon-glow);
  }

  .step-item.done .step-num {
    background: var(--success-bg);
    color: var(--success);
  }

  .step-name {
    font-size: 14px;
    font-weight: 700;
    color: var(--text);
  }

  .step-hint {
    font-size: 12px;
    color: var(--sub);
    margin-top: 2px;
  }

  .action-btn {
    border: none;
    border-radius: 12px;
    padding: 10px 15px;
    font-size: 12.5px;
    font-weight: 800;
    cursor: pointer;
    flex-shrink: 0;
    transition: transform 0.14s ease, opacity 0.2s ease;
  }

  .action-btn:active {
    transform: scale(0.96);
  }

  .btn-open {
    background: linear-gradient(135deg, var(--neon), var(--neon-2));
    color: #fff;
    box-shadow: 0 8px 20px var(--neon-glow);
  }

  .btn-lock {
    background: rgba(255, 255, 255, 0.06);
    color: #64748b;
    cursor: not-allowed;
  }

  .btn-verified {
    background: var(--success-bg);
    color: var(--success);
    cursor: default;
  }

  .verifying-banner {
    margin-top: 14px;
    padding: 12px 14px;
    border-radius: 14px;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: #fcd34d;
    font-size: 12.5px;
    line-height: 1.4;
    display: none;
  }

  .unlock-area {
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--card-border);
  }

  .unlock-btn {
    width: 100%;
    padding: 15px 18px;
    border: none;
    border-radius: 16px;
    font-size: 14.5px;
    font-weight: 800;
    letter-spacing: 0.01em;
    background: linear-gradient(135deg, #10b981, #059669);
    color: #ffffff;
    box-shadow: 0 10px 26px rgba(16, 185, 129, 0.35);
    cursor: pointer;
    display: none;
    transition: transform 0.14s ease, opacity 0.2s ease;
  }

  .unlock-btn:active {
    transform: scale(0.98);
  }

  .unlock-btn:disabled {
    opacity: 0.65;
    cursor: not-allowed;
  }

  .status-footer {
    margin-top: 11px;
    font-size: 12px;
    color: var(--sub);
    text-align: center;
    line-height: 1.4;
    min-height: 18px;
  }
</style>
</head>
<body>
  <div class="container">
    <div class="top-row">
      <div class="badge">🛡️ Vault Gate</div>
      <div class="pill-meta">⏳ ${safeTimerMins}m Auto-Delete</div>
    </div>

    <div class="title">${safeTitle}</div>
    <p class="subtitle" id="subtitle">Complete each sponsor step below and stay at least 5 seconds on the page before returning.</p>

    <div class="progress-card">
      <div class="progress-header">
        <span id="progress-label">Progress: 0 / 0</span>
        <span id="progress-pct">0%</span>
      </div>
      <div class="progress-track">
        <div class="progress-bar" id="progress-bar"></div>
      </div>
    </div>

    <div class="steps-list" id="steps-list"></div>

    <div class="verifying-banner" id="verifying-banner"></div>

    <div class="unlock-area">
      <button class="unlock-btn" id="unlock-btn" onclick="claimDelivery()">🎬 Deliver Video in Bot Now</button>
      <div class="status-footer" id="status-footer">Open Step 1 to begin verification.</div>
    </div>
  </div>

<script>
  const ADS = ${safeAdsJson};
  const TOKEN = ${safeToken};
  const UID = ${safeUid};
  const BOT_USER = ${safeBotUsername};

  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    tg.ready();
    tg.expand();
    try { tg.setHeaderColor('#06070c'); } catch {}
    try { tg.setBackgroundColor('#06070c'); } catch {}
  }

  const totalSteps = ADS.length;
  const doneSteps = new Array(totalSteps).fill(false);
  let pendingStep = null;
  let leftTimestamp = 0;

  const stepsList = document.getElementById('steps-list');
  const progressBar = document.getElementById('progress-bar');
  const progressLabel = document.getElementById('progress-label');
  const progressPct = document.getElementById('progress-pct');
  const unlockBtn = document.getElementById('unlock-btn');
  const statusFooter = document.getElementById('status-footer');
  const verifyingBanner = document.getElementById('verifying-banner');

  function updateUI() {
    stepsList.innerHTML = '';

    if (totalSteps === 0) {
      progressBar.style.width = '100%';
      progressLabel.textContent = 'Ready to Unlock';
      progressPct.textContent = '100%';
      document.getElementById('subtitle').textContent = 'No sponsor steps required for this post. Tap below to receive your video.';
      unlockBtn.style.display = 'block';
      statusFooter.textContent = 'Tap the button above to receive your video in the bot.';
      return;
    }

    const completedCount = doneSteps.filter(Boolean).length;
    const pct = Math.round((completedCount / totalSteps) * 100);
    progressBar.style.width = pct + '%';
    progressLabel.textContent = 'Completed: ' + completedCount + ' of ' + totalSteps + ' step(s)';
    progressPct.textContent = pct + '%';

    for (let i = 0; i < totalSteps; i++) {
      const isDone = doneSteps[i];
      const isUnlocked = i === 0 || doneSteps[i - 1];

      const card = document.createElement('div');
      card.className = 'step-item ' + (isDone ? 'done' : isUnlocked ? 'active' : '');

      const left = document.createElement('div');
      left.className = 'step-left';

      const numBox = document.createElement('div');
      numBox.className = 'step-num';
      numBox.textContent = isDone ? '✓' : String(i + 1);

      const textWrap = document.createElement('div');
      const titleEl = document.createElement('div');
      titleEl.className = 'step-name';
      titleEl.textContent = 'Sponsor Step ' + (i + 1);

      const hintEl = document.createElement('div');
      hintEl.className = 'step-hint';
      if (isDone) {
        hintEl.textContent = 'Verified (5s+ stay completed)';
      } else if (isUnlocked) {
        hintEl.textContent = 'Tap Open • Stay 5s on page';
      } else {
        hintEl.textContent = 'Complete Step ' + i + ' first';
      }

      textWrap.appendChild(titleEl);
      textWrap.appendChild(hintEl);
      left.appendChild(numBox);
      left.appendChild(textWrap);

      const btn = document.createElement('button');
      if (isDone) {
        btn.className = 'action-btn btn-verified';
        btn.textContent = 'Verified';
        btn.disabled = true;
      } else if (isUnlocked) {
        btn.className = 'action-btn btn-open';
        btn.textContent = 'Open';
        btn.onclick = () => launchStep(i);
      } else {
        btn.className = 'action-btn btn-lock';
        btn.textContent = 'Locked';
        btn.disabled = true;
      }

      card.appendChild(left);
      card.appendChild(btn);
      stepsList.appendChild(card);
    }

    if (completedCount === totalSteps) {
      verifyingBanner.style.display = 'none';
      unlockBtn.style.display = 'block';
      statusFooter.textContent = 'All sponsor steps verified! Tap below to deliver your video.';
    } else {
      statusFooter.textContent = 'Complete Step ' + (completedCount + 1) + ' to continue.';
    }
  }

  function launchStep(index) {
    pendingStep = index;
    leftTimestamp = Date.now();
    verifyingBanner.style.display = 'block';
    verifyingBanner.textContent = '⏳ Step ' + (index + 1) + ' opened. Stay on the sponsor page for at least 5 seconds before returning here.';
    statusFooter.textContent = 'Waiting for 5s verification on Step ' + (index + 1) + '...';

    if (tg && typeof tg.openLink === 'function') {
      tg.openLink(ADS[index]);
    } else {
      window.open(ADS[index], '_blank', 'noopener,noreferrer');
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (pendingStep === null) return;

    if (document.hidden) {
      leftTimestamp = Date.now();
    } else {
      const stayedSec = (Date.now() - leftTimestamp) / 1000;
      const stepIdx = pendingStep;
      pendingStep = null;

      if (stayedSec >= 5) {
        doneSteps[stepIdx] = true;
        verifyingBanner.style.display = 'block';
        verifyingBanner.style.background = 'rgba(16, 185, 129, 0.12)';
        verifyingBanner.style.borderColor = 'rgba(16, 185, 129, 0.35)';
        verifyingBanner.style.color = '#6ee7b7';
        verifyingBanner.textContent = '✅ Step ' + (stepIdx + 1) + ' verified (' + stayedSec.toFixed(1) + 's)!';
        updateUI();
      } else {
        verifyingBanner.style.display = 'block';
        verifyingBanner.style.background = 'rgba(245, 158, 11, 0.12)';
        verifyingBanner.style.borderColor = 'rgba(245, 158, 11, 0.35)';
        verifyingBanner.style.color = '#fcd34d';
        verifyingBanner.textContent = '⚠️ Returned too quickly (' + stayedSec.toFixed(1) + 's). Please stay at least 5 seconds on Step ' + (stepIdx + 1) + ' and try again.';
        updateUI();
      }
    }
  });

  async function claimDelivery() {
    unlockBtn.disabled = true;
    unlockBtn.textContent = 'Generating Unlock Pass...';
    statusFooter.textContent = 'Issuing secure delivery token...';

    try {
      const resp = await fetch('/api/issue-unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, uid: UID })
      });
      const data = await resp.json();

      if (!data.ok || !data.ticket) {
        unlockBtn.disabled = false;
        unlockBtn.textContent = '🎬 Deliver Video in Bot Now';
        statusFooter.textContent = data.error || 'Could not issue unlock ticket. Please try again.';
        return;
      }

      const botLink = 'https://t.me/' + BOT_USER + '?start=unlock_' + data.ticket;
      statusFooter.textContent = 'Opening delivery bot...';

      if (tg && typeof tg.openTelegramLink === 'function') {
        tg.openTelegramLink(botLink);
        setTimeout(() => {
          try { tg.close(); } catch {}
        }, 350);
      } else {
        window.location.href = botLink;
      }
    } catch {
      unlockBtn.disabled = false;
      unlockBtn.textContent = '🎬 Deliver Video in Bot Now';
      statusFooter.textContent = 'Network issue while unlocking. Please tap again.';
    }
  }

  updateUI();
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
            const commands = [
                { command: 'start', description: 'Welcome & quick actions' },
                { command: 'settings', description: 'Channel, ads, lock & timer settings' },
                { command: 'post', description: 'Create & publish a new video post' },
                { command: 'stats', description: 'View total & per-video views' }
            ];
            await adminBot.telegram.setMyCommands(commands);
            await adminBot.telegram.setChatMenuButton({
                menuButton: { type: 'commands' }
            });
            console.log('📋 Admin Bot slash commands & chat menu button registered');
        } catch (err) {
            console.error('❌ Menu setup error:', err.message);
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
