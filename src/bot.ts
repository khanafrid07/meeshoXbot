import { Telegraf, Scenes, session, Markup } from 'telegraf';
import { randomUUID, createHash } from 'crypto';
import axios from 'axios';
import * as dotenv from 'dotenv';
import * as path from 'path';
import * as fs from 'fs';
import mongoose from 'mongoose';

import QRCode from 'qrcode';
import { resolveProduct } from './product-helper.js';
import { generateShieldSession, sendShieldAttributes } from './shield.js';
import {
    getAllAccounts,
    getActiveAccount,
    saveAccount,
    switchActiveAccount,
    incrementAccountOrderCount,
    decrementAccountOrderCount,
    isMongoConnected,
    unpackXo,
    findAccount,
    formatSessionForExport
} from './account-manager.js';
import {
    requestLoginOtp,
    verifyLoginOtp,
    type DeviceSession
} from './meesho-auth.js';
import HttpsProxyAgentPkg from 'https-proxy-agent';
const HttpsProxyAgent = (HttpsProxyAgentPkg as any).HttpsProxyAgent || HttpsProxyAgentPkg;
import dns from "node:dns";
import https from "node:https";
import net from "node:net";
dns.setDefaultResultOrder("ipv4first");
if (typeof (net as any).setDefaultAutoSelectFamily === "function") {
    (net as any).setDefaultAutoSelectFamily(false);
}

dotenv.config();
if (!process.env.BOT_TOKEN) dotenv.config({ path: path.resolve('..', '.env') });
const BOT_TOKEN = process.env.BOT_TOKEN || '';
if (!BOT_TOKEN) { console.error('❌ BOT_TOKEN missing'); process.exit(1); }

// Global optional outbound Proxy configuration
const PROXY_URL = process.env.PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
if (PROXY_URL) {
    try {
        const masked = PROXY_URL.replace(/:\/\/[^:]+:[^@]+@/, '://***:***@');
        console.log(`🌐 [Bot] Proxy active: Routing Meesho requests via ${masked}`);
        const agent = new HttpsProxyAgent(PROXY_URL);
        axios.defaults.httpsAgent = agent;
        axios.defaults.proxy = false;
    } catch (e: any) {
        console.error('⚠️ [Bot] Failed to configure ProxyAgent:', e.message);
    }
}

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || 'mongodb://localhost:27017/afridXmeesho';

// Initialize MongoDB connection gracefully in background
if (MONGO_URI) {
    mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 2000 })
        .then(() => console.log('🍃 Connected to MongoDB Cluster!'))
        .catch(err => console.log('⚠️ MongoDB connection notice (using local sync fallback):', err.message));
}

const H = (s: string | number) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const HTML = { parse_mode: 'HTML' as const };

export function buildUToken(phone: string): string {
    const clean = phone.replace(/\D/g, '').slice(-10);
    // Real Meesho app: u-token = base64("+91" + 10digits), e.g. base64("+918174029572")
    return Buffer.from('+91' + clean).toString('base64');
}

export function parseSessionInput(text: string): any | null {
    // 1. Sanitize invisible characters, non-breaking spaces (\u00A0), and mobile smart quotes
    const sanitized = text
        .replace(/[\u00A0\u1680\u2000-\u200B\u2028\u2029\u202F\u205F\u3000\uFEFF]/g, ' ')
        .replace(/[“”]/g, '"')
        .replace(/[‘’]/g, "'");

    const trimmed = sanitized.trim();
    // 1. Try JSON
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            const acc = Array.isArray(parsed) ? parsed[0] : parsed;
            if (acc?.xo || acc?.user_id) return acc;
        } catch { }
    }

    // 2. Try cURL command
    if (trimmed.includes('curl') || trimmed.includes('-H ')) {
        const acc: any = {};
        const getHeader = (name: string) => {
            const m = trimmed.match(new RegExp(`-H\\s+['"]${name}:\\s*([^'"]+)['"]`, 'i')) ||
                trimmed.match(new RegExp(`['"]?${name}['"]?:\\s*['"]?([^'"]+)['"]?`, 'i'));
            return m?.[1] ? m[1].trim() : null;
        };

        const auth = getHeader('authorization');
        if (auth) acc.authorization = auth;

        const xo = getHeader('xo');
        if (xo) acc.xo = xo;

        const userId = getHeader('app-user-id');
        if (userId) acc.user_id = Number(userId);

        const instanceId = getHeader('instance-id');
        if (instanceId) acc.instance_id = instanceId;

        const sessionId = getHeader('app-session-id');
        if (sessionId) acc.app_session_id = sessionId;

        const gaid = getHeader('app-gaid') || getHeader('x-gaid');
        if (gaid) acc.gaid = gaid;

        const shieldId = getHeader('shield-session-id');
        if (shieldId) {
            acc.shield_session_id = shieldId;
            acc.shieldSessionId = shieldId;
        }

        const uToken = getHeader('u-token');
        if (uToken) {
            acc.u_token = uToken;
            try {
                const dec = Buffer.from(uToken, 'base64').toString('utf8');
                acc.phone = dec;
                acc.mobile = dec.replace(/^\+91/, '');
            } catch { }
        }

        const bodyMatch = trimmed.match(/"user_id":\s*(\d+)/);
        if (bodyMatch && !acc.user_id) acc.user_id = Number(bodyMatch[1]);

        if (acc.xo) return acc;
    }
    return null;
}

async function loadSavedSession(telegramUserId?: number): Promise<any | null> {
    try {
        const active = await getActiveAccount(telegramUserId);
        if (active?.xo) return active;
        if (fs.existsSync('src/session_active.json')) {
            const raw = fs.readFileSync('src/session_active.json', 'utf8');
            const data = JSON.parse(raw);
            if (data?.xo) return data;
        }
    } catch { }
    return null;
}

const humanDelay = (minMs = 1500, maxMs = 3000) => new Promise(r => setTimeout(r, minMs + Math.random() * (maxMs - minMs)));

export function buildHeaders(acc: any, pincode = '272175', city = 'khalilabad', addressId: number | null = null): Record<string, string> {
    const unpacked = acc.xo ? unpackXo(acc.xo) : null;
    const rawPhone = String(acc.phone || acc.mobile || '').replace(/^\++/, '+');
    const userId = String(acc.user_id || acc.userId || unpacked?.userId || '');

    // Derive deterministic unique device identifiers per account if not present
    const seed = `meesho_dev_${userId || rawPhone || 'default'}`;
    const defaultInstanceId = createHash('md5').update(seed).digest('hex');
    const hash = createHash('sha256').update(seed).digest('hex');
    const defaultGaid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;

    const instanceId = unpacked?.instanceId || acc.instance_id || acc.instanceId || acc.identity?.instance_id || defaultInstanceId;
    const gaid = acc.gaid || acc.identity?.gaid || defaultGaid;
    const appSessionId = acc.app_session_id || acc.appSessionId || acc.identity?.app_session_id || randomUUID();
    const raw10 = rawPhone.replace(/\D/g, '').slice(-10);
    // Real Meesho app: u-token = base64("+91" + 10digits)
    const uToken = raw10 ? Buffer.from('+91' + raw10).toString('base64') : (acc.u_token || acc.uToken || '');

    const effectiveAuth = acc.authorization || '32c4d8137cn9eb493a1921f203173080';
    const shieldSession = acc.shield_session_id || acc.shieldSessionId || process.env.SHIELD_SESSION_ID || '';
    const fcmToken = acc.fcm_token || acc.fcmToken || acc.identity?.fcm_token || '';

    const uNum = Number(userId || 1);
    const latJitter = ((uNum % 70) - 35) * 0.0002;
    const lngJitter = ((uNum % 90) - 45) * 0.0002;
    const appUserLocation = Buffer.from(JSON.stringify({
        lat: (26.7120 + latJitter).toFixed(4),
        long: (82.9793 + lngJitter).toFixed(4),
        pincode: pincode || '272175',
        city: city || 'khalilabad',
        address_id: addressId ? String(addressId) : null
    })).toString('base64');

    const headers: Record<string, string> = {
        'authorization': effectiveAuth,
        'xo': acc.xo,
        'app-version': '30.0',
        'app-version-code': '880',
        'app-sdk-version': '32',
        'app-client-id': 'android',
        'application-id': 'com.meesho.supply',
        'instance-id': instanceId,
        'country-iso': 'in',
        'app-session-id': appSessionId,
        'app-session-count': '3',
        'app-user-id': userId,
        'shield-session-id': shieldSession,
        'u-token': uToken,
        'app-user-location': appUserLocation,
        'app-iso-language-code': 'en',
        'meesho-user-context': 'logged_in',
        'content-type': 'application/json; charset=UTF-8',
        'user-agent': 'Cronet',
        'accept-encoding': 'gzip, deflate',
        'priority': 'u=1, i'
    };

    if (gaid) {
        headers['app-gaid'] = gaid;
    }
    if (fcmToken) {
        headers['app-fcm-token'] = fcmToken;
    }

    return headers;
}

async function refreshXo(acc: any): Promise<string | null> {
    const uid = Number(acc.user_id || acc.userId);
    if (!acc.ox || !uid) return null;
    try {
        console.log('🔄 Attempting to refresh xo token using ox...');
        const h = buildHeaders(acc);
        const res = await axios.post('https://prod.meeshoapi.com/api/2.0/xo', {
            ox: acc.ox,
            user_id: uid
        }, {
            headers: h,
            timeout: 10000
        });
        const newXo = res.data?.xoox?.xo || res.data?.xo || res.data?.data?.xo;
        if (newXo) {
            console.log('✅ xo token refreshed successfully!');
            acc.xo = newXo;
            try {
                fs.writeFileSync('src/session_active.json', JSON.stringify(acc, null, 2));
                saveAccount(acc, acc.telegramUserId).catch(() => {});
            } catch { }
            return newXo;
        }
    } catch (e: any) {
        console.log('xo refresh failed:', e.response?.status, e.response?.data || e.message);
    }
    return null;
}

interface SavedAddr {
    id: number;
    name: string;
    mobile: string;
    city: string;
    pin: string;
    address_line_1: string;
    address_line_2?: string;
    state?: string;
    pin_serviceable?: boolean;
}

interface WizardState extends Scenes.WizardSessionData {
    // Phone Login Wizard state
    loginPhone?: string;
    loginRequestId?: string;
    loginDevice?: DeviceSession;

    // Order Wizard state
    account?: any;
    productId?: number;
    variantId?: number;
    supplierId?: number;
    variationName?: string;
    productTitle?: string;
    price?: number | undefined;
    prepaidPrice?: number | undefined;
    mrp?: number | undefined;
    savedAddresses?: SavedAddr[];
    addressId?: number;
    pin?: string;
    addrName?: string;
    addrPhone?: string;
    addrLine1?: string;
    addrLine2?: string;
    addrCity?: string;
    addrState?: string;
    paymentMethod?: 'upi';
    awaitingNewPhone?: boolean;
}
interface BotCtx extends Scenes.WizardContext<WizardState> { }

async function handleProductResolution(ctx: BotCtx, input: string): Promise<any> {
    if (!input) {
        await ctx.reply('❌ Please send a Meesho product URL or numeric Product ID:');
        return;
    }

    await ctx.reply('⏳ Resolving product variants & supplier info from Meesho...', HTML);

    try {
        const acc = ctx.scene.session.account;
        const resolved = await resolveProduct(input, buildHeaders(acc));

        ctx.scene.session.productId = resolved.productId;
        ctx.scene.session.variantId = resolved.variationId;
        ctx.scene.session.supplierId = resolved.supplierId;
        ctx.scene.session.variationName = resolved.variation;
        ctx.scene.session.productTitle = resolved.productTitle;
        ctx.scene.session.price = resolved.price;
        ctx.scene.session.mrp = resolved.mrp;
        ctx.scene.session.prepaidPrice = resolved.prepaidPrice;

        const addrs = ctx.scene.session.savedAddresses || [];
        let addrMsg = `📦 <b>Product:</b> ${H(resolved.productTitle)}\n`;

        const isFresh = Number(acc.orderCount || 0) === 0;
        const hasGenuineFod = Boolean(resolved.fodDiscount || resolved.fodText);
        const onlinePrice = resolved.prepaidPrice || resolved.price || resolved.mrp;
        const totalSaved = resolved.mrp && onlinePrice ? (resolved.mrp - Number(onlinePrice)) : 0;

        if (hasGenuineFod) {
            addrMsg += `💰 <b>🎉 FOD Discounted Price:</b> ₹${onlinePrice} (Online UPI)`;
            if (totalSaved > 0) {
                addrMsg += ` (MRP: ₹${resolved.mrp}, Save ₹${totalSaved})`;
            }
            addrMsg += '\n';
            addrMsg += `🎁 <b>First Order Discount:</b> <code>${H(resolved.fodText || `₹${resolved.fodDiscount} OFF`)}</code>\n`;
        } else {
            if (onlinePrice) {
                addrMsg += `💰 <b>Price:</b> ₹${onlinePrice} (Online UPI)`;
            }
            if (totalSaved > 0) {
                addrMsg += ` (MRP: ₹${resolved.mrp}, Save ₹${totalSaved})`;
            }
            addrMsg += '\n';
            if (isFresh) {
                addrMsg += `⚠️ <b>FOD Status:</b> <i>Not applied on this product/account yet (check Indian VPN/IP or session)</i>\n`;
            }
        }

        addrMsg += `🏷️ <b>Variant:</b> ${H(resolved.variation)} (ID: <code>${resolved.variationId}</code>)\n` +
            `🏬 <b>Supplier:</b> <code>${resolved.supplierId || 'Default'}</code>\n\n` +
            `🏠 <b>Step 3 — Address Selection</b>\n\n`;

        if (addrs.length > 0) {
            addrMsg += 'Saved addresses found:\n';
            addrs.slice(0, 5).forEach((a, i) => {
                const unserv = a.pin_serviceable === false ? ' ⚠️ <b>[Unserviceable Pincode]</b>' : '';
                addrMsg += `<b>[${i + 1}]</b> ${H(a.name)} (${H(a.mobile)}) - ${H(a.address_line_1)}, ${H(a.city)} (${H(a.pin)})${unserv}\n`;
            });
            addrMsg += `\nReply with a number (<b>1 to ${Math.min(addrs.length, 5)}</b>) to use a saved address,\nOR type <b>new</b> to enter a new address:`;
        } else {
            addrMsg += 'No saved address found.\nPlease enter <b>Recipient Full Name</b>:';
        }

        await ctx.reply(addrMsg, HTML);
        return ctx.wizard.next();
    } catch (err: any) {
        await ctx.reply(`❌ <b>Product Resolution Failed:</b>\n<pre>${H(err.message || String(err))}</pre>\n\nPlease check the link or send numeric Product ID:`, HTML);
        return;
    }
}

function withCancelCheck(stepFn: (ctx: BotCtx) => Promise<any>) {
    return async (ctx: BotCtx) => {
        if (ctx.message && 'text' in ctx.message) {
            const rawText = ctx.message.text || '';
            const text = rawText
                .replace(/[\u00A0\u1680\u2000-\u200B\u2028\u2029\u202F\u205F\u3000\uFEFF]/g, ' ')
                .replace(/[“”]/g, '"')
                .trim();

            if (/^(\/cancel|cancel)$/i.test(text)) {
                await ctx.scene.leave();
                await ctx.reply('❌ <b>Order process cancelled.</b>\nTap 🛒 Order to restart.', { parse_mode: 'HTML', ...MAIN_KEYBOARD });
                return;
            }
            if (text === '🛒 Order' || text === '/order') {
                await ctx.scene.leave();
                return sendAccountSelector(ctx, 1);
            }
            if (text === '📦 My Orders' || text === '/orders') {
                await ctx.scene.leave();
                return showMyOrders(ctx);
            }
            if (text === '👤 Accounts' || text === '/accounts') {
                await ctx.scene.leave();
                return sendAccountSelector(ctx, 1);
            }
            if (text === '📱 Phone Login' || text === '/login' || text === '/signup') {
                await ctx.scene.leave();
                return ctx.scene.enter('PHONE_LOGIN_WIZARD');
            }
            if (text === '➕ Add JSON') {
                await ctx.scene.leave();
                await ctx.reply('📋 <b>Paste Session JSON or cURL:</b>\n\nPaste the exported session JSON or cURL command of the new Meesho account here:', HTML);
                return;
            }
            if (text === '📤 Export Session' || text === '/export') {
                await ctx.scene.leave();
                const active = await getActiveAccount(ctx.from?.id);
                if (!active) {
                    await ctx.reply('❌ No active account found to export.', HTML);
                    return;
                }
                const cleanJson = formatSessionForExport(active);
                await ctx.reply(
                    `📤 <b>Meesho Auth Session Export</b>\n\n` +
                    `📱 <b>Account:</b> <code>${H(active.phone || active.mobile || active.userId)}</code>\n` +
                    `🆔 <b>User ID:</b> <code>${active.userId}</code>\n\n` +
                    `<pre>${H(cleanJson)}</pre>`,
                    HTML
                );
                return;
            }
        }
        return stepFn(ctx);
    };
}

const orderWizard = new Scenes.WizardScene<BotCtx>(
    'ORDER_WIZARD',

    // Step 0: Check saved session or request login
    async (ctx) => {
        const telegramUserId = ctx.from?.id;
        const saved = await loadSavedSession(telegramUserId);
        if (saved?.xo || saved?.ox) {
            if (saved.ox) {
                await refreshXo(saved);
            }
            ctx.scene.session.account = saved;
            const phone = saved.phone || saved.mobile || saved.user_id;
            await ctx.reply(`✅ <b>Active Session:</b> <code>${H(phone)}</code>\n\n⏳ Loading saved addresses...\n\n<i>(Type /accounts to switch or manage accounts anytime)</i>`, HTML);

            try {
                const h = buildHeaders(saved);
                const addrRes = await axios.get('https://prod.meeshoapi.com/api/3.0/addresses', {
                    params: { offset: 0, limit: 50, check_pin: true, context: 'cart', cart_identifier: 'buy_now' },
                    headers: h,
                    timeout: 8000
                });
                ctx.scene.session.savedAddresses = addrRes.data?.addresses || [];
            } catch (e: any) {
                console.log('Saved addresses lookup error:', e.response?.data || e.message);
                ctx.scene.session.savedAddresses = [];
            }

            await ctx.reply('📦 <b>Step 2 — Product Link</b>\n\nSend a Meesho product URL or numeric Product ID:\n\n<i>(Send /cancel anytime to cancel)</i>', HTML);
            return ctx.wizard.selectStep(2); // Jump directly to Step 2 (Product resolution)!
        }

        await ctx.reply('🔑 <b>Step 1 — Login / Add Account</b>\n\nPaste your Meesho session JSON or cURL command here:\n\n<i>(Send /cancel anytime to cancel)</i>', HTML);
        return ctx.wizard.next(); // Go to Step 1 to wait for login input
    },

    // Step 1: Validate session & fetch saved addresses (only runs if no saved session)
    withCancelCheck(async (ctx) => {
        const text = ctx.text?.trim() || '';

        const acc = parseSessionInput(text);
        if (!acc || (!acc.xo && !acc.ox)) {
            await ctx.reply('❌ Invalid format. Please paste a valid session JSON or cURL command.');
            return;
        }

        if (acc.ox) {
            await refreshXo(acc);
        }

        const telegramUserId = ctx.from?.id;
        const savedAccount = await saveAccount(acc, telegramUserId);
        ctx.scene.session.account = savedAccount;

        const phone = savedAccount.phone || savedAccount.mobile || savedAccount.userId;
        await ctx.reply(`✅ <b>Account Saved & Activated:</b> <code>${H(phone)}</code>\n\n⏳ Loading saved addresses...`, HTML);

        try {
            const h = buildHeaders(acc);
            const addrRes = await axios.get('https://prod.meeshoapi.com/api/3.0/addresses', {
                params: { offset: 0, limit: 50, check_pin: true, context: 'cart', cart_identifier: 'buy_now' },
                headers: h,
                timeout: 8000
            });
            ctx.scene.session.savedAddresses = addrRes.data?.addresses || [];
        } catch (e: any) {
            console.log('Saved addresses lookup error:', e.response?.data || e.message);
            ctx.scene.session.savedAddresses = [];
        }

        await ctx.reply('📦 <b>Step 2 — Product Link</b>\n\nSend a Meesho product URL or numeric Product ID:\n\n<i>(Send /cancel anytime to cancel)</i>', HTML);
        return ctx.wizard.next(); // Advance to Step 2
    }),

    // Step 2: Resolve product & address selection
    withCancelCheck(async (ctx) => {
        const input = ctx.text?.trim() || '';
        // If user wants to switch session here, handle it:
        if (input.startsWith('{') || input.includes('curl') || input.includes('-H \'xo:')) {
            const newAcc = parseSessionInput(input);
            if (newAcc?.xo || newAcc?.ox) {
                if (newAcc.ox) {
                    await refreshXo(newAcc);
                }
                const savedAcc = await saveAccount(newAcc, ctx.from?.id);
                ctx.scene.session.account = savedAcc;

                try {
                    const h = buildHeaders(newAcc);
                    const addrRes = await axios.get('https://prod.meeshoapi.com/api/3.0/addresses', {
                        params: { offset: 0, limit: 50, check_pin: true, context: 'cart', cart_identifier: 'buy_now' },
                        headers: h,
                        timeout: 8000
                    });
                    ctx.scene.session.savedAddresses = addrRes.data?.addresses || [];
                } catch (e: any) {
                    console.log('Saved addresses lookup error after switch:', e.response?.data || e.message);
                    ctx.scene.session.savedAddresses = [];
                }

                await ctx.reply(`✅ <b>Switched Account:</b> <code>${H(newAcc.phone || newAcc.user_id)}</code>\n\nNow send the Meesho product link:`, HTML);
                return;
            }
        }
        return await handleProductResolution(ctx, input);
    }),

    // Step 3: Handle address choice or first field of new address
    withCancelCheck(async (ctx) => {
        const input = ctx.text?.trim() || '';
        const addrs = ctx.scene.session.savedAddresses || [];

        const idx = Number(input) - 1;
        if (/^[1-5]$/.test(input) && addrs[idx]) {
            const selected = addrs[idx]!;
            if (selected.pin_serviceable === false) {
                await ctx.reply(`❌ <b>Address Unserviceable:</b>\nPincode <code>${selected.pin}</code> for <i>${H(selected.city)}</i> is marked as non-serviceable for delivery by Meesho.\n\nPlease choose another address or type <b>new</b> to enter a serviceable delivery address:`, HTML);
                return;
            }
            ctx.scene.session.addressId = selected.id;
            ctx.scene.session.pin = selected.pin;
            ctx.scene.session.addrCity = selected.city;
            ctx.scene.session.addrName = selected.name;
            ctx.scene.session.addrPhone = selected.mobile;
            ctx.scene.session.paymentMethod = 'upi';

            await sendOrderConfirmationCard(ctx);
            return ctx.wizard.selectStep(10);
        }

        if (input.toLowerCase() === 'new' && addrs.length > 0) {
            await ctx.reply('Enter <b>Recipient Full Name</b>:', HTML);
            return;
        }

        ctx.scene.session.addrName = input;
        await ctx.reply('Enter <b>10-digit Phone Number</b>:', HTML);
        return ctx.wizard.next();
    }),

    // Step 4: New address phone
    withCancelCheck(async (ctx) => {
        const phone = ctx.text?.trim().replace(/^\+?91/, '') || '';
        if (!/^\d{10}$/.test(phone)) {
            await ctx.reply('❌ Enter a valid 10-digit phone number:');
            return;
        }
        ctx.scene.session.addrPhone = phone;
        await ctx.reply('Enter <b>House / Building / Line 1</b>:', HTML);
        return ctx.wizard.next();
    }),

    // Step 5: New address line 1
    withCancelCheck(async (ctx) => {
        ctx.scene.session.addrLine1 = ctx.text?.trim() || '';
        await ctx.reply('Enter <b>Road / Locality / Line 2</b> (or type - to skip):', HTML);
        return ctx.wizard.next();
    }),

    // Step 6: New address line 2
    withCancelCheck(async (ctx) => {
        const l2 = ctx.text?.trim() || '';
        ctx.scene.session.addrLine2 = l2 === '-' ? '' : l2;
        await ctx.reply('Enter <b>City</b>:', HTML);
        return ctx.wizard.next();
    }),

    // Step 7: New address city
    withCancelCheck(async (ctx) => {
        ctx.scene.session.addrCity = ctx.text?.trim() || '';
        await ctx.reply('Enter <b>State</b> (e.g. Uttar Pradesh):', HTML);
        return ctx.wizard.next();
    }),

    // Step 8: New address state
    withCancelCheck(async (ctx) => {
        ctx.scene.session.addrState = ctx.text?.trim() || '';
        await ctx.reply('Enter <b>6-digit Pincode</b>:', HTML);
        return ctx.wizard.next();
    }),

    // Step 9: Pincode -> Create address & Checkout
    withCancelCheck(async (ctx) => {
        const pin = ctx.text?.trim() || '';
        if (!/^\d{6}$/.test(pin)) {
            await ctx.reply('❌ Enter a valid 6-digit pincode:');
            return;
        }
        ctx.scene.session.pin = pin;

        const acc = ctx.scene.session.account;
        const headers = buildHeaders(acc, pin, ctx.scene.session.addrCity || 'khalilabad');

        await ctx.reply('📍 <b>[1/5]</b> Creating delivery address on Meesho...', HTML);

        try {
            const addrPayload = {
                alternative_mobile: null,
                pin: pin,
                address_type: "Home",
                city: ctx.scene.session.addrCity,
                name: ctx.scene.session.addrName,
                address_line_1: ctx.scene.session.addrLine1,
                address_line_2: ctx.scene.session.addrLine2 || "",
                mobile: ctx.scene.session.addrPhone,
                state: ctx.scene.session.addrState,
                id: 0,
                landmark: "",
                country_id: 1,
                user_id: Number(acc.user_id)
            };

            const addrRes = await axios.post(
                'https://prod.meeshoapi.com/api/2.0/addresses?context=cart&cart_identifier=buy_now',
                addrPayload,
                { headers }
            );

            const addrId = addrRes.data?.id || addrRes.data?.address?.id || addrRes.data?.data?.id;
            if (!addrId) throw new Error('Address ID missing in response');

            ctx.scene.session.addressId = addrId;
            ctx.scene.session.paymentMethod = 'upi';
            await ctx.reply(`✅ Address created! ID: <code>${addrId}</code>`, HTML);
            await sendOrderConfirmationCard(ctx);
            return ctx.wizard.selectStep(10);
        } catch (err: any) {
            const errData = err.response?.data || err.message;
            await ctx.reply(`❌ <b>Address Creation Failed:</b>\n<pre>${H(JSON.stringify(errData, null, 2))}</pre>`, HTML);
            return ctx.scene.leave();
        }
    }),

    // Step 10: Confirmation or payment selection & trigger checkout
    withCancelCheck(async (ctx) => {
        const text = ctx.text?.trim() || '';

        // If user tapped [Change number]
        if (ctx.scene.session.awaitingNewPhone) {
            const raw = text.replace(/^\+?91/, '').replace(/\D/g, '');
            if (!/^\d{10}$/.test(raw)) {
                await ctx.reply('❌ <b>Invalid Number:</b> Please enter a valid 10-digit mobile number:', HTML);
                return;
            }

            ctx.scene.session.awaitingNewPhone = false;
            ctx.scene.session.addrPhone = raw;

            const acc = ctx.scene.session.account;
            const headers = buildHeaders(acc, ctx.scene.session.pin, ctx.scene.session.addrCity);
            const addrObj = ctx.scene.session.savedAddresses?.find((a: any) => a.id === ctx.scene.session.addressId);

            try {
                await ctx.reply('⏳ <i>Updating delivery contact number on Meesho address...</i>', HTML);
                const addrPayload = {
                    alternative_mobile: null,
                    pin: ctx.scene.session.pin || addrObj?.pin || '272175',
                    address_type: "Home",
                    city: ctx.scene.session.addrCity || addrObj?.city || 'khalilabad',
                    name: ctx.scene.session.addrName || addrObj?.name || 'Customer',
                    address_line_1: ctx.scene.session.addrLine1 || addrObj?.address_line_1 || (addrObj as any)?.line_1 || 'Main Market',
                    address_line_2: ctx.scene.session.addrLine2 || addrObj?.address_line_2 || (addrObj as any)?.line_2 || '',
                    mobile: raw,
                    state: ctx.scene.session.addrState || addrObj?.state || (addrObj as any)?.state || 'Uttar Pradesh',
                    id: 0,
                    landmark: '',
                    country_id: 1,
                    user_id: Number(acc.user_id)
                };

                const addrRes = await axios.post(
                    'https://prod.meeshoapi.com/api/2.0/addresses?context=cart&cart_identifier=buy_now',
                    addrPayload,
                    { headers }
                );

                const newAddrId = addrRes.data?.id || addrRes.data?.address?.id || addrRes.data?.data?.id;
                if (newAddrId) {
                    ctx.scene.session.addressId = newAddrId;
                }
                await ctx.reply(`✅ <b>Delivery number updated to:</b> <code>+91${raw}</code>`, HTML);
            } catch (err: any) {
                console.log('Address phone update error:', err.response?.data || err.message);
                await ctx.reply(`✅ <b>Delivery number updated locally:</b> <code>+91${raw}</code>`, HTML);
            }

            await sendOrderConfirmationCard(ctx);
            return;
        }

        ctx.scene.session.paymentMethod = 'upi';
        return await runCheckoutPipeline(ctx);
    })
);

async function sendOrderConfirmationCard(ctx: any) {
    const s = ctx.scene.session;
    const acc = s.account || {};
    const accMasked = acc.phone ? acc.phone.replace(/^\+91|^91|\+/, '').slice(-6) : String(acc.userId || acc.user_id || '').slice(-6);

    const addrObj = s.savedAddresses?.find((a: any) => a.id === s.addressId);
    const addrName = s.addrName || addrObj?.name || 'Customer';
    const addrCity = s.addrCity || addrObj?.city || '';
    const pin = s.pin || addrObj?.pin || '';
    const orderPhone = s.addrPhone || addrObj?.mobile || acc.phone || acc.mobile || '';

    const onlinePrice = s.prepaidPrice || (s.price ? Math.max(1, s.price - 20) : (s.mrp || 0));

    const text = `📋 <b>Confirm your order</b>\n\n` +
        `👤 <b>Account:</b> ${H(accMasked)} (selected)\n` +
        `📍 <b>Address:</b> ${H(addrName)}, ${H(addrCity)} ${H(pin)}\n` +
        `📞 <b>Order number:</b> +${H(String(orderPhone).replace(/^\++/, ''))}\n` +
        `💳 <b>Payment:</b> 📱 Online UPI\n\n` +
        `🛍️ <b>Cart (1 products — one order):</b>\n` +
        `1. ${H(s.productTitle || ('Product ' + s.productId))} × 1\n` +
        (s.price ? `— ₹${onlinePrice} (Online UPI)\n` : '');

    const buttons = [
        [{ text: '✅ Confirm & Order', callback_data: 'confirm_order_now' }],
        [{ text: '📞 Change number', callback_data: 'change_order_number' }],
        [{ text: '❌ Cancel', callback_data: 'cancel_wizard' }]
    ];

    await ctx.reply(text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons }
    });
}

orderWizard.action('confirm_order_now', async (ctx) => {
    await ctx.answerCbQuery('Starting order...');
    try {
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
    } catch { }
    return await runCheckoutPipeline(ctx);
});

orderWizard.action('change_order_number', async (ctx) => {
    ctx.scene.session.awaitingNewPhone = true;
    await ctx.answerCbQuery();
    await ctx.reply(
        '📞 <b>Delivery Phone Number:</b>\n\nEnter new 10-digit mobile number (e.g. <code>9876543210</code>):\n<i>(Delivery boy will contact this number upon arrival)</i>\n\nSend /cancel to go back.',
        HTML
    );
});

orderWizard.action('cancel_wizard', async (ctx) => {
    await ctx.answerCbQuery('Order cancelled');
    await ctx.scene.leave();
    try {
        await ctx.deleteMessage();
    } catch { }
    await ctx.reply('❌ <b>Order process cancelled.</b>\nTap 🛒 Order to restart.', { parse_mode: 'HTML', ...MAIN_KEYBOARD });
});

function saveOrder(order: any) {
    try {
        let orders: any[] = [];
        if (fs.existsSync('orders.json')) {
            const raw = fs.readFileSync('orders.json', 'utf8');
            orders = JSON.parse(raw);
        }
        orders.unshift(order);
        fs.writeFileSync('orders.json', JSON.stringify(orders, null, 2));
    } catch (e: any) {
        console.error('Failed to save order to orders.json:', e.message);
    }
}

function updateOrderStatus(orderNum: string, status: string) {
    try {
        if (fs.existsSync('orders.json')) {
            const raw = fs.readFileSync('orders.json', 'utf8');
            let orders = JSON.parse(raw);
            orders = orders.map((o: any) => {
                if (String(o.orderNum) === String(orderNum)) {
                    return { ...o, status };
                }
                return o;
            });
            fs.writeFileSync('orders.json', JSON.stringify(orders, null, 2));
        }
    } catch (e: any) {
        console.error('Failed to update order status in orders.json:', e.message);
    }
}

interface ActivePaymentSession {
    orderNum: string;
    transactionId: string;
    cartSession: string;
    userId: number;
    headers: Record<string, string>;
    pollInterval?: NodeJS.Timeout;
    chatId?: number;
    customerAmount: number;
    preOrderId?: number | string;
    statusMsgId?: number;
    progressLines?: string[];
}
const activePayments = new Map<string, ActivePaymentSession>();

async function handlePaymentSuccess(
    orderNum: string,
    sess: ActivePaymentSession,
    ctxOrTelegram: { reply: (msg: string, extra?: any) => Promise<any>; telegram?: any; chat?: any }
) {
    if (sess.pollInterval) {
        clearInterval(sess.pollInterval);
    }
    activePayments.delete(orderNum);

    let estDelivery = "";
    let orderStatusMsg = "We have received your order";

    console.log(`[PaymentSuccess] Payment verified via Juspay for order ${orderNum}. Syncing order confirmation with Meesho OMS...`);

    // 1. Post-payment OMS confirmation & order details sync (matches curls/orderno.txt & curls/orderdetail.txt)
    try {
        const orderConfirmRes = await axios.post('https://prod.meeshoapi.com/api/3.0/order', {
            pre_order_id: sess.preOrderId ?? -1,
            is_selling_to_customer: false,
            order_num: orderNum,
            cart_session: sess.cartSession || '',
            user_id: Number(sess.userId)
        }, { headers: sess.headers, timeout: 8000 });
        estDelivery = orderConfirmRes.data?.orders?.[0]?.delivery_details?.estimated_delivery_date || estDelivery;
        orderStatusMsg = orderConfirmRes.data?.order_status_message || orderConfirmRes.data?.message || orderStatusMsg;
    } catch (e: any) {
        console.log('[PaymentSuccess] POST /api/3.0/order notice:', e.response?.status, e.response?.data || e.message);
    }

    try {
        const detRes = await axios.post('https://prod.meeshoapi.com/api/3.0/user/order-details', {
            order_num: orderNum,
            sub_order_num: `${orderNum}_1`,
            user_id: Number(sess.userId)
        }, { headers: sess.headers, timeout: 8000 });
        estDelivery = detRes.data?.order?.delivery_details?.estimated_delivery_date || detRes.data?.delivery_details?.estimated_delivery_date || estDelivery;
        orderStatusMsg = detRes.data?.order?.order_status_message || detRes.data?.order_status_message || orderStatusMsg;
    } catch (e: any) {
        console.log('[PaymentSuccess] POST /api/3.0/user/order-details notice:', e.response?.status, e.response?.data || e.message);
    }

    // 2. Update orders.json
    updateOrderStatus(orderNum, 'CONFIRMED_ONLINE_PAID');

    // 3. Increment account order count
    if (sess.userId) {
        incrementAccountOrderCount(Number(sess.userId)).catch(() => { });
    }

    // 4. Update the live checkout progress message if active
    if (sess.statusMsgId && sess.chatId && sess.progressLines) {
        try {
            sess.progressLines.push('✅ <b>Payment Successful</b>');
            sess.progressLines.push('📦 <b>Order ordered successfully!</b>');
            const tg = (ctxOrTelegram as any).telegram || bot.telegram;
            await tg.editMessageText(sess.chatId, sess.statusMsgId, undefined, sess.progressLines.join('\n'), HTML);
        } catch { }
    }

    // 5. Notify user with confirmed order message
    await ctxOrTelegram.reply(
        `✅ <b>Payment Successful!</b>\n\n` +
        `🎉 <b>Order #${orderNum} Confirmed on Meesho!</b>\n` +
        `💰 <b>Amount Paid:</b> ₹${sess.customerAmount}\n` +
        (estDelivery ? `🚚 <b>Estimated Delivery:</b> ${H(estDelivery)}\n` : '') +
        `📦 <b>Status:</b> ${H(orderStatusMsg)}\n\n` +
        `<i>Order ordered successfully! You can track this in your Meesho app under "My Orders".</i>`,
        {
            ...HTML,
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '📤 Export Meesho Auth Session', callback_data: `export_order_session:${orderNum}` },
                        { text: '❌ Cancel Order', callback_data: `cancel_order:${orderNum}` }
                    ]
                ]
            }
        }
    );
}

async function cancelMeeshoOrder(ctx: any, orderNum: string): Promise<void> {
    if (!orderNum) return;

    // 1. Check in-memory active payments
    let sess = activePayments.get(orderNum);
    if (sess) {
        if (sess.pollInterval) {
            clearInterval(sess.pollInterval);
        }
        activePayments.delete(orderNum);
    }

    // 2. Look up in orders.json
    let savedOrder: any = null;
    try {
        if (fs.existsSync('orders.json')) {
            const raw = fs.readFileSync('orders.json', 'utf8');
            const orders = JSON.parse(raw);
            savedOrder = orders.find((o: any) => String(o.orderNum) === String(orderNum));
        }
    } catch { }

    // Check if order is already cancelled
    if (savedOrder?.status === 'CANCELLED_BY_USER' || savedOrder?.status === 'CANCELLED') {
        try {
            await ctx.answerCbQuery('Order is already cancelled');
        } catch { }
        await ctx.reply(`ℹ️ <b>Order #${orderNum} is already cancelled.</b>`, HTML);
        try {
            await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
        } catch { }
        return;
    }

    try {
        await ctx.answerCbQuery('Cancelling order on Meesho...');
    } catch { }

    // 3. Reconstruct session headers & credentials if not in memory
    const telegramUserId = ctx.from?.id;
    let acc: any = null;
    if (!sess) {
        try {
            const accounts = await getAllAccounts(telegramUserId);
            if (savedOrder?.accountUserId) {
                acc = accounts.find((a: any) => Number(a.userId) === Number(savedOrder.accountUserId));
            }
            if (!acc) {
                acc = await getActiveAccount(telegramUserId);
            }
            if (acc) {
                const headers = buildHeaders(acc, savedOrder?.pin || '272175', savedOrder?.city || 'khalilabad', savedOrder?.addressId);
                sess = {
                    orderNum: String(orderNum),
                    transactionId: savedOrder?.juspayOrderId || '',
                    cartSession: savedOrder?.cartSession || '',
                    userId: Number(acc.user_id || acc.userId),
                    headers,
                    customerAmount: savedOrder?.amount || 0
                };
            }
        } catch (e: any) {
            console.error('Failed to reconstruct account headers for cancellation:', e.message);
        }
    }

    // 4. Send cancellation/failure calls to Meesho
    if (sess) {
        const cartSession = sess.cartSession || savedOrder?.cartSession || '';
        const preOrderId = savedOrder?.preOrderId || -1;

        // A. Report failure to Meesho preorder backend: POST /api/2.0/order/failure
        try {
            console.log(`Sending /api/2.0/order/failure for order ${orderNum}...`);
            await axios.post('https://prod.meeshoapi.com/api/2.0/order/failure', {
                pre_order_id: preOrderId,
                order_num: orderNum,
                cart_session: cartSession,
                user_id: sess.userId
            }, { headers: sess.headers, timeout: 8000 });
            console.log(`✅ Order failure reported to Meesho for ${orderNum}`);
        } catch (failErr: any) {
            console.log('Order failure call notice:', failErr.response?.data || failErr.message);
        }

        // B. Report payment status update: POST /api/1.0/preorders/payments/status
        try {
            await axios.post('https://prod.meeshoapi.com/api/1.0/preorders/payments/status', {
                pre_order_id: preOrderId,
                is_selling_to_customer: false,
                order_num: orderNum,
                retry_in_sec: 0,
                status: 'FAILED',
                payment_status: 'FAILED',
                cart_session: cartSession,
                user_id: sess.userId
            }, { headers: sess.headers, timeout: 8000 });
        } catch { }

        // C. If order was confirmed (COD or paid), attempt OMS cancel endpoint
        if (savedOrder?.status === 'CONFIRMED_COD' || savedOrder?.status === 'CONFIRMED_ONLINE_PAID') {
            try {
                console.log(`Attempting OMS cancel for confirmed order ${orderNum}...`);
                await axios.post('https://prod.meeshoapi.com/api/2.0/order/cancel', {
                    order_num: orderNum,
                    reason: 'Order placed by mistake',
                    reason_id: 1,
                    user_id: sess.userId
                }, { headers: sess.headers, timeout: 8000 });
            } catch (omsErr: any) {
                console.log('Meesho OMS cancel notice:', omsErr.response?.data || omsErr.message);
            }
        }
    }

    // 5. Update orders.json record
    updateOrderStatus(orderNum, 'CANCELLED_BY_USER');

    // 6. Decrement account order count if it was previously confirmed
    const uid = sess?.userId || savedOrder?.accountUserId;
    if (uid && (savedOrder?.status === 'CONFIRMED_COD' || savedOrder?.status === 'CONFIRMED_ONLINE_PAID')) {
        await decrementAccountOrderCount(Number(uid)).catch(() => { });
    }

    // 7. Remove inline keyboard from previous message if triggered via button
    try {
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
    } catch { }

    await ctx.reply(
        `❌ <b>Order #${orderNum} Cancelled!</b>\n\n` +
        `The order request has been terminated on Meesho.\n` +
        `Tap 🛒 Order anytime to start a new order.`,
        { parse_mode: 'HTML', ...MAIN_KEYBOARD }
    );
}

// ─── Automated Checkout Pipeline (UPI Online Only) ───────────────────────────
function extractUpiPaymentParams(data: any): { transactionId: string; intentUrl: string } {
    let transactionId = '';
    let intentUrl = '';

    const parseMaybeJson = (val: any) => {
        if (typeof val === 'string') {
            try { return JSON.parse(val); } catch { return val; }
        }
        return val;
    };

    const findUpiDeep = (obj: any, depth = 0): string => {
        if (!obj || depth > 8) return '';
        if (typeof obj === 'string') {
            const m = obj.match(/upi:\/\/pay\?[^\s"']+/i);
            return m ? m[0] : (obj.startsWith('upi://') ? obj : '');
        }
        if (Array.isArray(obj)) {
            for (const item of obj) {
                const found = findUpiDeep(item, depth + 1);
                if (found) return found;
            }
            return '';
        }
        if (typeof obj === 'object') {
            for (const k of Object.keys(obj)) {
                const found = findUpiDeep(obj[k], depth + 1);
                if (found) return found;
            }
        }
        return '';
    };

    for (const rawBlock of [data?.qr_transaction_params, data?.transaction_params, data]) {
        const blk = parseMaybeJson(rawBlock);
        if (!blk || typeof blk !== 'object') continue;
        transactionId = transactionId || blk?.transaction_id || blk?.payload?.transaction_id || blk?.order_id || blk?.payload?.order_id || '';
        intentUrl = intentUrl ||
            blk?.payload?.payment_details?.data?.upi?.intent_url ||
            blk?.payload?.payment_details?.data?.qr_intent_url ||
            blk?.payload?.upi?.intent_url ||
            blk?.payload?.qr_intent_url ||
            blk?.payload?.intent_url ||
            blk?.payment_details?.data?.upi?.intent_url ||
            blk?.payment_details?.data?.qr_intent_url ||
            blk?.qr_intent_url ||
            blk?.intent_url ||
            blk?.upi_intent_url ||
            '';
        if (!intentUrl) {
            intentUrl = findUpiDeep(blk);
        }
    }
    return { transactionId: String(transactionId || ''), intentUrl: String(intentUrl || '') };
}

async function runCheckoutPipeline(ctx: any) {
    const s = ctx.scene.session;
    const acc = s.account;
    if (acc) {
        acc.user_id = Number(acc.user_id || acc.userId);
        acc.userId = acc.user_id;
        acc.phone = String(acc.phone || acc.mobile || acc.user_id).replace(/^\++/, '+');
    }
    let headers = buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', s.addressId || null);
    let currentStepName = 'Cart Add';

    const accMasked = acc.phone ? acc.phone.replace(/^\+91|^91|\+/, '').slice(-6) : String(acc.user_id).slice(-6);

    let progressLines: string[] = [
        `🚀 <b>Order starting — 📱 Online UPI</b>\n`,
        `👤 <b>Account · ${H(accMasked)}</b>`,
        `🚀 Order started...`
    ];

    let statusMsg: any = null;
    try {
        statusMsg = await ctx.reply(progressLines.join('\n'), HTML);
    } catch { }

    const updateProgress = async (newLine: string) => {
        progressLines.push(newLine);
        if (statusMsg && ctx.chat?.id) {
            try {
                await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, progressLines.join('\n'), HTML);
            } catch { }
        }
    };

    try {
        // Step 0: Authentic Configs, FCM & Logged-in FOD Handshake
        try {
            if (headers['app-fcm-token']) {
                await axios.post('https://prod.meeshoapi.com/api/1.0/user/fcm/refresh', {
                    token: headers['app-fcm-token'],
                    user_id: Number(acc.user_id)
                }, { headers, timeout: 5000 }).catch(() => {});
            }
            await axios.get('https://prod.meeshoapi.com/api/1.0/configs/user', { headers, timeout: 5000 });
            await axios.post('https://prod.meeshoapi.com/api/1.0/fod-personalisation', {
                offer_bucket: '',
                from_language_modal: false,
                installer_package: 'com.android.vending',
                user_id: Number(acc.user_id)
            }, { headers, timeout: 6000 });
            await axios.post('https://prod.meeshoapi.com/api/1.0/home-page/fetch', {}, { headers, timeout: 5000 });
        } catch { }

        // Natural human delay before adding to cart
        await humanDelay(1500, 2500);

        const priceTypes = ["basic_return_price", "premium_return_price", "all_return_price", null];
        let cartAdded = false;
        let lastError: any = null;
        let cartSession = "";

        for (const pType of priceTypes) {
            const cartAddPayload: any = {
                context: "pdp",
                identifier: "buy_now",
                cart_session: null,
                replaceable: false,
                items: [
                    {
                        identifier: "buy_now",
                        product_id: Number(s.productId),
                        supplier_id: Number(s.supplierId) > 0 ? Number(s.supplierId) : 2806087,
                        variation_id: Number(s.variantId) > 0 ? Number(s.variantId) : 167,
                        variation: s.variationName || "Free Size",
                        quantity: 1,
                        selected_price_type_id: pType,
                        client_metadata: null
                    }
                ],
                address_id: null,
                user_id: Number(acc.user_id)
            };
            if (!pType) delete cartAddPayload.items[0].selected_price_type_id;

            try {
                console.log(`Sending /api/1.0/cart/add with priceType=${pType}...`);
                const cartRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/add', cartAddPayload, { headers });

                if (cartRes.data?.success === false) {
                    const err = cartRes.data?.error || {};
                    console.log(`Cart add returned error for priceType=${pType}:`, err);
                    if (err?.code === 'CART_OOS' || err?.title === 'Out of Stock') {
                        throw new Error(`📦 <b>Product Out of Stock:</b> ${err?.message || 'This product is currently out of stock on Meesho. Please try another product.'}`);
                    }
                    lastError = { response: { status: 400, data: err } };
                    continue;
                }

                const returnedSession = cartRes.data?.cart_session || cartRes.data?.data?.cart_session;
                if (!returnedSession) {
                    lastError = { response: { status: 400, data: cartRes.data } };
                    continue;
                }

                cartAdded = true;
                cartSession = returnedSession;
                console.log(`✅ Cart add succeeded with priceType: ${pType}!`);
                break;
            } catch (e: any) {
                if (e.message && e.message.includes('Product Out of Stock')) {
                    throw e;
                }
                lastError = e;
                console.log(`Cart add attempt with ${pType} failed (HTTP ${e.response?.status}):`, e.response?.data || e.message);

                if (e.response?.status === 401 && acc.ox) {
                    const refreshed = await refreshXo(acc);
                    if (refreshed) {
                        headers = buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', s.addressId || null);
                        try {
                            const cartRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/add', cartAddPayload, { headers });
                            if (cartRes.data?.success === false) {
                                const err = cartRes.data?.error || {};
                                if (err?.code === 'CART_OOS' || err?.title === 'Out of Stock') {
                                    throw new Error(`📦 <b>Product Out of Stock:</b> ${err?.message || 'This product is currently out of stock on Meesho. Please try another product.'}`);
                                }
                                lastError = { response: { status: 400, data: err } };
                            } else {
                                const returnedSession = cartRes.data?.cart_session || cartRes.data?.data?.cart_session;
                                if (returnedSession) {
                                    cartAdded = true;
                                    cartSession = returnedSession;
                                    break;
                                }
                            }
                        } catch (reErr: any) {
                            if (reErr.message && reErr.message.includes('Product Out of Stock')) throw reErr;
                            lastError = reErr;
                        }
                    }
                }
            }
        }

        if (!cartAdded || !cartSession) {
            const status = lastError?.response?.status || 'Unknown';
            const errorBody = lastError?.response?.data || lastError?.message;
            if (status === 401) {
                throw new Error(`Session Expired (HTTP 401). Meesho rejected the login token for +${String(acc.phone || acc.mobile || acc.user_id).replace(/^\++/, '')}. Please open this account in Meesho and export a fresh session.`);
            }
            const errMsg = typeof errorBody === 'object' ? (errorBody.message || errorBody.title || JSON.stringify(errorBody)) : String(errorBody);
            throw new Error(`Cart Add Failed: ${errMsg}`);
        }

        await updateProgress('🛒 Cart ready');
        headers = buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', s.addressId || null);

        // 1b. Initial Cart Review (/api/9.0/cart) + Wallet + Payment Options (matches real app capture after cart/add)
        try {
            const initRevRes = await axios.post('https://prod.meeshoapi.com/api/9.0/cart', {
                context: "review",
                identifier: "buy_now",
                cart_session: cartSession,
                dest_pin: null,
                address_id: null,
                customerAmount: null,
                payment_modes: null,
                replaceable: null,
                item: null,
                payment_instrument: null,
                bank_offers: null,
                filter_products: true,
                is_self_pickup: null,
                self_pickup_address: null,
                is_emi: null,
                user_id: Number(acc.user_id)
            }, { headers, timeout: 8000 });
            if (initRevRes.data?.cart_session) cartSession = initRevRes.data.cart_session;
        } catch (revInitErr: any) {
            console.log('Initial /api/9.0/cart (review) notice:', revInitErr.response?.status, revInitErr.response?.data || revInitErr.message);
        }

        try {
            await axios.post('https://prod.meeshoapi.com/api/v1/wallet/list', {
                user_id: Number(acc.user_id)
            }, { headers, timeout: 6000 });
        } catch (wErr: any) {
            console.log('Wallet list notice:', wErr.response?.status, wErr.response?.data || wErr.message);
        }

        try {
            const smsId = `l:m_${acc.user_id}:bn_${randomUUID()}`;
            const optRes = await axios.post('https://prod.meeshoapi.com/api/v1/list/payment-options', {
                payment_identifier: 'checkout',
                checkout_identifier: 'buy_now',
                cart_session: cartSession,
                sms_id: smsId,
                order_total: 0,
                available_upi_apps: [],
                skip_bnpl_eligibility: true,
                user_id: Number(acc.user_id)
            }, {
                headers: { ...headers, 'line-of-business': 'MEESHO_MARKETPLACE' },
                timeout: 8000
            });
            if (optRes.data?.cart_session) cartSession = optRes.data.cart_session;
        } catch (optErr: any) {
            console.log('Payment options notice:', optErr.response?.status, optErr.response?.data || optErr.message);
        }

        // Human pause: simulating navigation to address selection screen
        await humanDelay(1800, 3000);

        // 2. Select Address Delivery Location
        currentStepName = 'POST /api/1.0/user/delivery-location';
        try {
            await axios.post('https://prod.meeshoapi.com/api/1.0/user/delivery-location', {
                pincode: s.pin || "272175",
                context: "address_bottom_sheet_summary",
                user_id: Number(acc.user_id)
            }, { headers });
        } catch (e: any) {
            console.log('User delivery-location notice:', e.response?.data || e.message);
        }

        await humanDelay(1200, 2200);

        // 3. Cart Location (Binds address into cart session)
        currentStepName = 'POST /api/1.0/cart/location';
        const cartLocationPayload = {
            context: "review",
            identifier: "buy_now",
            cart_session: cartSession,
            dest_pin: s.pin || "272175",
            address_id: Number(s.addressId),
            customerAmount: null,
            payment_modes: null,
            replaceable: null,
            item: null,
            payment_instrument: null,
            bank_offers: null,
            filter_products: null,
            is_self_pickup: null,
            self_pickup_address: null,
            is_emi: null,
            user_id: Number(acc.user_id)
        };
        const locRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/location', cartLocationPayload, { headers });
        if (locRes.data?.success === false) {
            const err = locRes.data?.error || {};
            throw new Error(`Delivery Location Error: ${err.message || err.title || JSON.stringify(err)}`);
        }
        if (locRes.data?.cart_session) cartSession = locRes.data.cart_session;

        await updateProgress('📍 Address applied');

        // Human pause: simulating checkout summary -> payment screen transition
        await humanDelay(1600, 2800);

        // 4. Payment Summary Cart (/api/9.0/cart context=payment_summary)
        currentStepName = 'POST /api/9.0/cart (Payment Summary)';
        let summaryTotal = Number(s.prepaidPrice || s.price || 0);
        try {
            const sumRes = await axios.post('https://prod.meeshoapi.com/api/9.0/cart', {
                context: "payment_summary",
                identifier: "buy_now",
                cart_session: cartSession,
                dest_pin: null,
                address_id: null,
                customerAmount: null,
                payment_modes: [],
                replaceable: false,
                item: null,
                payment_instrument: null,
                bank_offers: null,
                filter_products: null,
                is_self_pickup: null,
                self_pickup_address: null,
                is_emi: null,
                user_id: Number(acc.user_id)
            }, { headers, timeout: 8000 });
            if (sumRes.data?.cart_session) cartSession = sumRes.data.cart_session;
            const sumTotal = sumRes.data?.result?.effective_total_with_ppd || sumRes.data?.result?.effective_total || sumRes.data?.result?.total;
            if (sumTotal) summaryTotal = Number(sumTotal);
        } catch (sumErr: any) {
            console.log('Payment summary /api/9.0/cart notice:', sumErr.response?.status, sumErr.response?.data || sumErr.message);
        }

        // 4b. User details update for cart session
        currentStepName = 'POST /api/1.0/payments/user-details';
        try {
            const udPayload = {
                actions: ["updateOrder"],
                identifier: "buy_now",
                is_headless_enabled: true,
                cart_session: cartSession,
                user_id: Number(acc.user_id)
            };
            const udRes = await axios.post('https://prod.meeshoapi.com/api/1.0/payments/user-details', udPayload, { headers });
            if (udRes.data?.cart_session) cartSession = udRes.data.cart_session;
            if (udRes.data?.order_total) summaryTotal = Number(udRes.data.order_total);
        } catch (udErr: any) {
            console.log('Payments user-details notice:', udErr.response?.status, udErr.response?.data || udErr.message);
        }

        const rawPhone = String(acc.phone || acc.mobile || '').replace(/^\++/, '+');
        const formattedPhone = rawPhone.startsWith('+') ? rawPhone : `+91${rawPhone.replace(/\D/g, '').slice(-10)}`;

        // 4c. Razorpay Customer Auth (/api/v1/customer/auth, matches curls/paymentauth.txt)
        try {
            await axios.post('https://prod.meeshoapi.com/api/v1/customer/auth', {
                payment_provider: "RAZORPAY",
                customer_details: {
                    customer_reference: formattedPhone
                },
                user_id: Number(acc.user_id)
            }, { headers, timeout: 8000 });
        } catch (custAuthErr: any) {
            console.log('Customer auth notice:', custAuthErr.response?.status, custAuthErr.response?.data || custAuthErr.message);
        }

        await humanDelay(900, 1600);

        // 4d. Offers List (/api/v3/offers/list, matches curls/offerlist.txt)
        currentStepName = 'POST /api/v3/offers/list';
        try {
            const offersPayload = {
                customer: {
                    email: null,
                    id: String(acc.user_id),
                    phone: formattedPhone,
                    udf1: "enable"
                },
                merchant_key_id: "9970",
                order: {
                    amount: String(summaryTotal || s.price || 0),
                    currency: "INR",
                    merchant_id: "meesho",
                    payment_channel: "ANDROID",
                    udf1: "enable",
                    udf3: "applicable",
                    udf4: "not_applicable",
                    udf5: "not_applicable",
                    udf6: "not_applicable",
                    udf7: "variant_1",
                    udf8: "not_applicable",
                    udf9: "not_applicable",
                    udf10: String(s.productId || "")
                },
                payment_method_info: [
                    {
                        payment_channel: "ANDROID",
                        payment_method: "UPI",
                        payment_method_reference: "com.helper.upibridge",
                        payment_method_type: "UPI",
                        txn_type: "UPI_PAY",
                        upi_app: "com.helper.upibridge",
                        upi_vpa: null,
                        card_token: null,
                        card_number: null,
                        card_alias: null,
                        card_bin: null,
                        card_fingerprint: null,
                        issuing_card_bank: null,
                        card_network: null,
                        card_type: null,
                        bank_code: null,
                        nb_bank: null,
                        wallet_provider: null,
                        payment_method_fingerprint: null,
                        payment_provider: "JUSPAY_S2S",
                        payment_aggregator: "MPS"
                    },
                    {
                        payment_channel: "ANDROID",
                        payment_method: "MOBIKWIK",
                        payment_method_reference: "MOBIKWIK",
                        payment_method_type: "WALLET",
                        txn_type: null,
                        upi_app: null,
                        upi_vpa: null,
                        card_token: null,
                        card_number: null,
                        card_alias: null,
                        card_bin: null,
                        card_fingerprint: null,
                        issuing_card_bank: null,
                        card_network: null,
                        card_type: null,
                        bank_code: null,
                        nb_bank: null,
                        wallet_provider: "MOBIKWIK",
                        payment_method_fingerprint: null,
                        payment_provider: "JUSPAY",
                        payment_aggregator: "JUSPAY"
                    },
                    ...["NB_SBI", "NB_HDFC", "NB_ICICI", "NB_AXIS"].map(nb => ({
                        payment_channel: "ANDROID",
                        payment_method: nb,
                        payment_method_reference: nb,
                        payment_method_type: "NB",
                        txn_type: null,
                        upi_app: null,
                        upi_vpa: null,
                        card_token: null,
                        card_number: null,
                        card_alias: null,
                        card_bin: null,
                        card_fingerprint: null,
                        issuing_card_bank: null,
                        card_network: null,
                        card_type: null,
                        bank_code: null,
                        nb_bank: nb,
                        wallet_provider: null,
                        payment_method_fingerprint: null,
                        payment_provider: "JUSPAY",
                        payment_aggregator: "JUSPAY"
                    }))
                ],
                context: "PAYMENT",
                include_all_offers: true,
                user_id: Number(acc.user_id)
            };
            await axios.post('https://prod.meeshoapi.com/api/v3/offers/list', offersPayload, {
                headers: { ...headers, 'line-of-business': 'MEESHO_MARKETPLACE' },
                timeout: 8000
            });
        } catch (offerErr: any) {
            console.log('Offers list notice:', offerErr.response?.status, offerErr.response?.data || offerErr.message);
        }

        // 4e. BNPL Eligibility (/api/v1/bnpl/eligibility, matches curls/eligible.txt)
        try {
            await axios.post('https://prod.meeshoapi.com/api/v1/bnpl/eligibility', {
                amount: Number(summaryTotal || s.price || 0),
                ip_address: acc.identity?.xff || '192.168.1.68',
                carrier_name: acc.identity?.carrier || '',
                device_manufacturer: acc.identity?.make || 'Oppo',
                device_model: acc.identity?.model || 'Oppo A37',
                user_id: Number(acc.user_id)
            }, { headers, timeout: 6000 });
        } catch (bnplErr: any) {
            console.log('BNPL eligibility notice:', bnplErr.response?.status, bnplErr.response?.data || bnplErr.message);
        }

        await humanDelay(1400, 2400);

        // 5. Payment Info (UPI QR mode — exact match to curls/payqr.txt)
        currentStepName = 'POST /api/1.0/cart/paymentinfo';
        const paymentInfoPayload = {
            context: "payment_summary",
            identifier: "buy_now",
            cart_session: cartSession,
            dest_pin: null,
            address_id: null,
            customerAmount: null,
            payment_modes: ["upi_qr"],
            replaceable: null,
            item: null,
            payment_instrument: null,
            bank_offers: null,
            filter_products: null,
            is_self_pickup: null,
            self_pickup_address: null,
            is_emi: null,
            user_id: Number(acc.user_id)
        };
        const payRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/paymentinfo', paymentInfoPayload, { headers });
        if (payRes.data?.success === false) {
            const err = payRes.data?.error || {};
            throw new Error(`Payment Info Error: ${err.message || err.title || JSON.stringify(err)}`);
        }
        if (payRes.data?.cart_session) cartSession = payRes.data.cart_session;

        // Calculate amount accurately from Meesho paymentinfo result (Online UPI only)
        const payResult = payRes.data?.result || {};
        const resPpd = payResult.effective_total_with_ppd || payResult.effective_total || payResult.total;
        let customerAmount = Number(resPpd || summaryTotal || s.prepaidPrice || s.price || 0);

        const bannerDiscount = payResult.price_detail_banner_info?.display_text || '';
        const discountDetails = (payResult.price_break_up || [])
            .flatMap((b: any) => b.details || [])
            .filter((d: any) => Number(d.value) < 0)
            .map((d: any) => `${d.display_name}: ₹${Math.abs(Number(d.value))}`)
            .join(' | ');

        await updateProgress(
            `💰 Online UPI Amount: ₹${customerAmount}` +
            (discountDetails ? `\n🏷️ Discounts: ${H(discountDetails)}` : (bannerDiscount ? `\n🏷️ ${H(bannerDiscount)}` : ''))
        );

        // 6. Preorder Submission (UPI QR via Juspay HyperAPI — exact match to curls/payqrpre.txt)
        let activeShieldId = acc.shield_session_id || acc.shieldSessionId || headers['shield-session-id'] || '';
        if (!activeShieldId) {
            activeShieldId = await generateShieldSession(acc.identity);
            if (activeShieldId) {
                acc.shield_session_id = activeShieldId;
                acc.shieldSessionId = activeShieldId;
                headers['shield-session-id'] = activeShieldId;
            }
        }
        if (activeShieldId) {
            await sendShieldAttributes(activeShieldId, 'PLACE_ORDER', acc.user_id, acc.identity);
        }

        currentStepName = 'POST /api/4.0/preorders';
        const preorderHeaders = { ...headers };
        const preorderPayload = {
            payment_method_type: "UPI",
            identifier: "buy_now",
            payment_aggregator: "JUSPAY",
            is_selling_to_customer: false,
            cart_session: cartSession,
            address_id: Number(s.addressId),
            customer_amount: Number(customerAmount),
            payment_flow_type: "qr",
            sender_id: -1,
            payment_meta_data: {
                expiry_time: 15
            },
            payment_provider: "JUSPAY",
            processor_id: "in.juspay.hyperapi",
            payment_method: "UPI",
            enable_price_unbundling: true,
            user_id: Number(acc.user_id)
        };

        // Human pause: simulating user verifying final billing & tapping Pay/Submit
        await humanDelay(2200, 3800);

        // Collect distinct amount candidates from a cart/paymentinfo result (first-order accounts
        // get a prepaid discount, so the payable amount can differ between these fields).
        const collectAmountCandidates = (result: any, ...fallbacks: any[]): number[] => {
            const raw = [
                result?.effective_total_with_ppd,
                result?.effective_total,
                result?.effective_amount_all_payment,
                result?.total,
                ...fallbacks
            ];
            return [...new Set(raw.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
        };

        // Re-sync cart after Meesho reports "Your cart has been updated" — fetch fresh
        // payment summary + paymentinfo (upi_qr) to get the latest cart_session and amount.
        const resyncCartForPreorder = async (): Promise<number[]> => {
            let freshResult: any = null;
            try {
                const sumRes = await axios.post('https://prod.meeshoapi.com/api/9.0/cart', {
                    context: "payment_summary",
                    identifier: "buy_now",
                    cart_session: cartSession,
                    dest_pin: null,
                    address_id: null,
                    customerAmount: null,
                    payment_modes: [],
                    replaceable: false,
                    item: null,
                    payment_instrument: null,
                    bank_offers: null,
                    filter_products: null,
                    is_self_pickup: null,
                    self_pickup_address: null,
                    is_emi: null,
                    user_id: Number(acc.user_id)
                }, { headers, timeout: 8000 });
                if (sumRes.data?.cart_session) cartSession = sumRes.data.cart_session;
                freshResult = sumRes.data?.result || freshResult;
            } catch (e: any) {
                console.log('[Preorder resync] payment_summary notice:', e.response?.status, e.response?.data || e.message);
            }

            try {
                const freshPayRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/paymentinfo', {
                    ...paymentInfoPayload,
                    cart_session: cartSession
                }, { headers, timeout: 8000 });
                if (freshPayRes.data?.cart_session) cartSession = freshPayRes.data.cart_session;
                if (freshPayRes.data?.result) freshResult = freshPayRes.data.result;
            } catch (e: any) {
                console.log('[Preorder resync] paymentinfo notice:', e.response?.status, e.response?.data || e.message);
            }

            return collectAmountCandidates(freshResult, customerAmount);
        };

        const isCartUpdatedError = (err: any) => {
            const text = `${err?.code || ''} ${err?.title || ''} ${err?.message || ''}`.toLowerCase();
            return text.includes('review cart') || text.includes('cart has been updated') || text.includes('cart_updated');
        };

        const MAX_PREORDER_ATTEMPTS = 4;
        let amountQueue: number[] = collectAmountCandidates(payResult, customerAmount)
            .sort((a, b) => (a === customerAmount ? -1 : b === customerAmount ? 1 : 0));
        let orderRes: any = null;
        let lastPreorderErr: any = null;

        for (let attempt = 1; attempt <= MAX_PREORDER_ATTEMPTS; attempt++) {
            const tryAmount = amountQueue.shift() ?? customerAmount;
            preorderPayload.cart_session = cartSession;
            preorderPayload.customer_amount = Number(tryAmount);

            try {
                orderRes = await axios.post('https://prod.meeshoapi.com/api/4.0/preorders', preorderPayload, { headers: preorderHeaders });
            } catch (preErr: any) {
                const body = preErr.response?.data;
                console.log(`Preorder error (attempt ${attempt}):`, JSON.stringify(body || preErr.message));
                const httpErr = body?.error || body;
                if (!isCartUpdatedError(httpErr) || attempt === MAX_PREORDER_ATTEMPTS) throw preErr;
                lastPreorderErr = httpErr;
                orderRes = null;
            }

            if (orderRes && orderRes.data?.success !== false) {
                customerAmount = Number(tryAmount);
                break;
            }

            const err = orderRes?.data?.error || lastPreorderErr || {};
            if (orderRes) console.log(`Preorder rejected (attempt ${attempt}, amount ₹${tryAmount}):`, JSON.stringify(orderRes.data).slice(0, 1500));

            if (!isCartUpdatedError(err) || attempt === MAX_PREORDER_ATTEMPTS) {
                throw new Error(`Meesho Preorder Error: ${err?.title || ''} - ${err?.message || JSON.stringify(err)}`);
            }

            // Cart changed on Meesho side (e.g. first-order prepaid discount) — re-sync and retry
            if (attempt === 1) await updateProgress('🔄 Cart updated by Meesho, re-syncing...');
            await humanDelay(1200, 2000);
            const fresh = await resyncCartForPreorder();
            // Fresh amounts first, then any untried old candidates
            amountQueue = [...new Set([...fresh, ...amountQueue])];
            orderRes = null;
            lastPreorderErr = null;
        }

        if (!orderRes || orderRes.data?.success === false) {
            throw new Error('Meesho Preorder Error: Review Cart - Your cart has been updated. Please try again.');
        }

        const preOrderId = orderRes.data?.pre_order_id ||
            orderRes.data?.data?.pre_order_id ||
            orderRes.data?.preorder_id ||
            orderRes.data?.data?.preorder_id ||
            orderRes.data?.id ||
            orderRes.data?.result?.id ||
            -1;
        const orderNum = orderRes.data?.order_num || orderRes.data?.data?.order_num || orderRes.data?.order_id || 'OK';

        const { transactionId, intentUrl } = extractUpiPaymentParams(orderRes.data);
        if (!intentUrl) {
            console.error('❌ [Preorder] Missing UPI QR / intent URL in /api/4.0/preorders response:', JSON.stringify(orderRes.data).slice(0, 1500));
            throw new Error(`Meesho did not return a valid UPI QR / intent URL for Order #${orderNum}. Please check logs and try again.`);
        }

        await updateProgress('🧾 Order placed');

        // Record order
        saveOrder({
            orderNum,
            subOrderNum: `${orderNum}_1`,
            juspayOrderId: transactionId || '',
            amount: customerAmount,
            productId: s.productId,
            productTitle: s.productTitle || '',
            addressId: s.addressId,
            recipientName: s.addrName || '',
            phone: s.addrPhone || acc.phone || '',
            date: new Date().toISOString(),
            telegramUserId: ctx.from?.id,
            status: 'PENDING_ONLINE_PAYMENT',
            accountPhone: acc.phone || acc.mobile || '',
            accountUserId: acc.user_id,
            cartSession: cartSession || '',
            preOrderId: preOrderId
        });

        // Online UPI QR Flow:
        await updateProgress(`📟 Payment ready — pay ₹${customerAmount}.00 via UPI`);

        const finalUpiLink = intentUrl;

        await ctx.reply(
            `🎉 <b>Order Created on Meesho!</b>\n\n` +
            `🧾 <b>Meesho Order Number:</b> <code>${H(orderNum)}</code>\n` +
            (transactionId ? `💳 <b>Transaction ID:</b> <code>${H(transactionId)}</code>\n` : '') +
            `💰 <b>Amount to Pay:</b> ₹${customerAmount}\n` +
            `📦 <b>Product:</b> ${H(s.productTitle || String(s.productId))}\n` +
            `🏷️ <b>Variant:</b> ${H(s.variationName || 'Free Size')}\n` +
            `📍 <b>Delivery Address ID:</b> <code>${s.addressId}</code>\n\n` +
            `📲 <b>Scan the QR code below or tap the link to pay with any UPI App:</b>`,
            HTML
        );

        let qrBuffer: Buffer | null = null;
        try {
            qrBuffer = await QRCode.toBuffer(finalUpiLink, {
                type: 'png',
                width: 500,
                margin: 2,
                errorCorrectionLevel: 'M'
            });
        } catch (qrErr) {
            console.error('QRCode generation error:', qrErr);
        }

        const captionText = `📲 <b>Scan & Pay ₹${customerAmount}</b>\nOrder #${orderNum}\n\n🔗 <a href="${finalUpiLink}">Tap here to Open in UPI App (PhonePe / GPay / Paytm)</a>`;

        const qrKeyboard = {
            inline_keyboard: [
                [
                    { text: '🔄 Check Payment Status', callback_data: `check_payment:${orderNum}` },
                    { text: '❌ Cancel Order', callback_data: `cancel_order:${orderNum}` }
                ],
                [
                    { text: '📤 Export Meesho Auth Session', callback_data: `export_order_session:${orderNum}` }
                ]
            ]
        };

        if (qrBuffer) {
            await ctx.replyWithPhoto({ source: qrBuffer }, {
                caption: captionText,
                parse_mode: 'HTML',
                reply_markup: qrKeyboard
            });
        } else {
            await ctx.replyWithPhoto(
                `https://api.qrserver.com/v1/create-qr-code/?size=450x450&data=${encodeURIComponent(finalUpiLink)}`,
                {
                    caption: captionText,
                    parse_mode: 'HTML',
                    reply_markup: qrKeyboard
                }
            );
        }

        const sessInfo: ActivePaymentSession = {
            orderNum: String(orderNum),
            transactionId: String(transactionId || ''),
            cartSession,
            userId: Number(acc.user_id),
            headers: preorderHeaders,
            chatId: ctx.chat?.id,
            customerAmount,
            preOrderId: preOrderId,
            statusMsgId: statusMsg?.message_id,
            progressLines
        };
        activePayments.set(String(orderNum), sessInfo);

        // Live Background Payment Status Checker (matching Meesho App polling)
        if (transactionId) {
            const pollHeaders = { ...headers };
            let pollCount = 0;
            const maxPolls = 36; // 36 * 5s = 3 minutes
            const pollInterval = setInterval(async () => {
                pollCount++;
                if (pollCount > maxPolls || !activePayments.has(String(orderNum))) {
                    clearInterval(pollInterval);
                    return;
                }
                try {
                    const statusRes = await axios.get(`https://prod.meeshoapi.com/api/v3/payments/${transactionId}/status?sync=true`, { headers: pollHeaders });
                    const pStatus = statusRes.data?.status || statusRes.data?.payment_status || statusRes.data?.result?.status;
                    if (pStatus === 'SUCCESS' || pStatus === 'COMPLETED' || pStatus === 'CHARGED') {
                        await handlePaymentSuccess(String(orderNum), sessInfo, ctx);
                    } else if (pStatus === 'FAILED') {
                        clearInterval(pollInterval);
                        activePayments.delete(String(orderNum));
                        updateOrderStatus(String(orderNum), 'PAYMENT_FAILED');
                        await ctx.reply(`❌ <b>Payment Failed on Meesho</b> for Order #${orderNum}.`, HTML);
                    }
                } catch { }
            }, 5000);
            sessInfo.pollInterval = pollInterval;
        }

    } catch (err: any) {
        const errData = err.response?.data || err.message;
        console.error(`Pipeline error at [${currentStepName}]:`, errData);
        const isCleanMessage = typeof errData === 'string' && !err.response;
        await ctx.reply(
            `❌ <b>Checkout Step Failed at <code>${H(currentStepName)}</code>:</b>\n` +
            (isCleanMessage ? `\n${errData}` : `<pre>${H(typeof errData === 'object' ? JSON.stringify(errData, null, 2).slice(0, 1500) : String(errData))}</pre>`),
            HTML
        );
    }

    return ctx.scene.leave();
}

// ─── Direct In-Bot Phone Login & Signup Wizard Scene ─────────────────────────
const phoneLoginWizard = new Scenes.WizardScene<BotCtx>(
    'PHONE_LOGIN_WIZARD',

    // Step 0: Prompt user for 10-digit mobile number
    async (ctx) => {
        await ctx.reply(
            '📱 <b>Meesho Direct Phone Login & Signup</b>\n\n' +
            'Please enter your <b>10-digit Indian mobile number</b> (e.g. <code>9876543210</code>):\n\n' +
            '<i>• Works for both new numbers (auto-sign up + First Order Discount) and existing accounts.\n' +
            '• Type /cancel anytime to return to main menu.</i>',
            HTML
        );
        return ctx.wizard.next();
    },

    // Step 1: Receive phone number, request OTP via Meesho RSA SMS Auth
    withCancelCheck(async (ctx) => {
        const rawText = ctx.message && 'text' in ctx.message ? ctx.message.text : '';
        const phone = rawText.replace(/\D/g, '').slice(-10);

        if (phone.length !== 10) {
            await ctx.reply(
                '❌ <b>Invalid Phone Number!</b>\n\n' +
                'Please enter a valid 10-digit mobile number (e.g. <code>9876543210</code>), or type /cancel:',
                HTML
            );
            return;
        }

        const waitMsg = await ctx.reply(`⏳ <i>Requesting OTP for +91 ${phone} via OTPLess...</i>`, HTML);

        const res = await requestLoginOtp(phone);
        if (!res.success || (!res.otplessSession && !res.requestId)) {
            try { await ctx.telegram.deleteMessage(ctx.chat!.id, waitMsg.message_id); } catch { }
            await ctx.reply(
                `❌ <b>OTP Request Failed:</b>\n${H(res.error || 'Could not send OTP')}\n\n` +
                'Please check the number and try again, or type /cancel:',
                HTML
            );
            return;
        }

        ctx.scene.session.loginPhone = phone;
        // Store OTPLess session or native requestId in loginRequestId field
        if (res.otplessSession) {
            const { state, tsId, inId, uid, asId, token, phone: otplessPhone } = res.otplessSession;
            ctx.scene.session.loginRequestId = `otpless:${state}|${tsId}|${inId}|${uid}|${asId}|${token}|${otplessPhone}`;
        } else {
            ctx.scene.session.loginRequestId = res.requestId ?? '';
        }
        ctx.scene.session.loginDevice = res.device;

        try { await ctx.telegram.deleteMessage(ctx.chat!.id, waitMsg.message_id); } catch { }

        await ctx.reply(
            `📩 <b>OTP Sent Successfully!</b>\n\n` +
            `Meesho has sent a 6-digit SMS OTP to <code>+91 ${phone}</code>.\n\n` +
            `Please reply with the <b>6-digit OTP</b>:\n\n` +
            `<i>(Type /cancel to cancel)</i>`,
            HTML
        );
        return ctx.wizard.next();
    }),

    // Step 2: Receive 6-digit OTP, verify and complete login & ₹190 FOD priming
    withCancelCheck(async (ctx) => {
        const rawText = ctx.message && 'text' in ctx.message ? ctx.message.text : '';
        const otp = rawText.replace(/\D/g, '').trim();

        if (otp.length !== 6) {
            await ctx.reply(
                '❌ <b>Invalid OTP!</b>\n\nPlease enter the 6-digit code received via SMS (e.g. <code>123456</code>), or type /cancel:',
                HTML
            );
            return;
        }

        const requestId = ctx.scene.session.loginRequestId;
        const device = ctx.scene.session.loginDevice;

        if (!requestId || !device) {
            await ctx.reply('⚠️ Session expired. Please start again with /login.');
            return ctx.scene.leave();
        }

        const waitMsg = await ctx.reply('⏳ <i>Verifying OTP & activating First Order Discount on Meesho...</i>', HTML);

        const telegramUserId = ctx.from?.id;
        const verifyRes = await verifyLoginOtp(requestId, otp, device, telegramUserId);

        try { await ctx.telegram.deleteMessage(ctx.chat!.id, waitMsg.message_id); } catch { }

        if (!verifyRes.success || !verifyRes.user) {
            await ctx.reply(
                `❌ <b>Login Failed:</b>\n${H(verifyRes.error || 'Invalid OTP code')}\n\n` +
                'Please enter the 6-digit OTP again, or type /cancel to start over:',
                HTML
            );
            return;
        }

        const isNew = verifyRes.user.isNew;
        const maskedPhone = verifyRes.user.phone;
        const uid = verifyRes.user.userId;

        await ctx.reply(
            `🎉 <b>Meesho Account Authenticated & Activated!</b>\n\n` +
            `📱 <b>Phone:</b> <code>${H(maskedPhone)}</code>\n` +
            `🆔 <b>User ID:</b> <code>${uid}</code>\n` +
            `🏷️ <b>Type:</b> ${isNew ? '✨ Fresh New Account (FOD Ready)' : '👤 Existing Active Account'}\n` +
            `🎁 <b>Discount:</b> <b>${H(verifyRes.account?.bucketText || 'First Order Discount Active')}</b>\n\n` +
            `✅ <i>Account saved & set as Active. You can now tap <b>🛒 Order</b> below to place orders instantly, or tap below to export session for Meesho Auth:</i>`,
            {
                ...HTML,
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '📤 Export Meesho Auth Session', callback_data: `export_acc:${uid}` }]
                    ]
                }
            }
        );

        return ctx.scene.leave();
    })
);

// ─── Telegraf Stage & Launch ──────────────────────────────────────────────────
const stage = new Scenes.Stage<BotCtx>([orderWizard, phoneLoginWizard]);
const telegramIpv4Agent = new https.Agent({ family: 4, keepAlive: true });
const bot = new Telegraf<BotCtx>(BOT_TOKEN, {
    telegram: { agent: telegramIpv4Agent }
});
bot.use(session());
bot.use(stage.middleware());

const MAIN_KEYBOARD = Markup.keyboard([
    ['🛒 Order', '📱 Phone Login'],
    ['➕ Add JSON', '👤 Accounts'],
    ['📦 My Orders', '📤 Export Session']
]).resize();

async function sendExportedSession(ctx: any, acc: any, label = 'Active Account'): Promise<void> {
    if (!acc || !acc.xo) {
        await ctx.reply('❌ No valid session credentials found to export.');
        return;
    }
    const exportData = formatSessionForExport(acc);
    const jsonStr = JSON.stringify(exportData, null, 2);
    const phone = exportData.phone || exportData.mobile;
    const uid = exportData.user_id;

    const fileBuffer = Buffer.from(jsonStr, 'utf-8');
    const filename = `meesho_session_${exportData.mobile || uid}.json`;

    const caption = `📤 <b>Meesho Auth Session Export</b>\n\n` +
        `📱 <b>Account:</b> <code>${H(phone)}</code>\n` +
        `🆔 <b>User ID:</b> <code>${uid}</code>\n` +
        `🏷️ <b>Label:</b> ${H(label)}\n\n` +
        `📋 <i>Tap code to copy, or import the attached .json directly into Meesho Auth:</i>\n\n` +
        `<code>${H(jsonStr)}</code>`;

    try {
        if (caption.length <= 1024) {
            await ctx.replyWithDocument(
                { source: fileBuffer, filename },
                { caption, parse_mode: 'HTML' }
            );
        } else {
            await ctx.reply(
                `📤 <b>Meesho Auth Session Export</b>\n\n` +
                `📱 <b>Account:</b> <code>${H(phone)}</code>\n` +
                `🆔 <b>User ID:</b> <code>${uid}</code>\n` +
                `🏷️ <b>Label:</b> ${H(label)}\n\n` +
                `<code>${H(jsonStr)}</code>`,
                HTML
            );
            await ctx.replyWithDocument({ source: fileBuffer, filename });
        }
    } catch {
        await ctx.reply(
            `📤 <b>Meesho Auth Session Export</b>\n\n` +
            `📱 <b>Account:</b> <code>${H(phone)}</code>\n` +
            `🆔 <b>User ID:</b> <code>${uid}</code>\n\n` +
            `<code>${H(jsonStr)}</code>`,
            HTML
        );
    }
}

async function showMyOrders(ctx: any): Promise<void> {
    const telegramUserId = ctx.from?.id;
    const active = await getActiveAccount(telegramUserId);

    let liveMsg = '';
    const inlineButtons: any[] = [];

    if (active?.xo && active?.userId) {
        try {
            const h = buildHeaders(active);
            const liveRes = await axios.get('https://prod.meeshoapi.com/api/3.0/orders?offset=0&limit=5', {
                headers: h,
                timeout: 8000
            });
            const meeshoOrders = liveRes.data?.orders || liveRes.data?.result?.orders || [];
            if (meeshoOrders.length > 0) {
                liveMsg += `📦 <b>My Orders — +${H(active.phone || active.userId)}:</b>\n\n`;
                meeshoOrders.forEach((mo: any) => {
                    const oNum = String(mo.order_num || mo.order_id || 'N/A');
                    const pTitle = mo.items?.[0]?.product_title || mo.product_title || 'Item';
                    const st = mo.order_status_message || mo.order_status || mo.status || 'Active';
                    const amt = mo.total_amount || mo.customer_amount || mo.amount || '';
                    liveMsg += `🛒 <b>${H(pTitle)}</b>\n` +
                        `Order: <code>#${H(oNum)}</code>\n` +
                        (amt ? `💰 Amount: ₹${amt} | ` : '') +
                        `Status: <b>${H(st)}</b>\n\n`;

                    const stLower = String(st).toLowerCase();
                    const row: any[] = [
                        { text: `📤 Session #${oNum}`, callback_data: `export_order_session:${oNum}` }
                    ];
                    if (oNum !== 'N/A' && !stLower.includes('cancel') && !stLower.includes('deliver')) {
                        row.push({ text: `❌ Cancel #${oNum}`, callback_data: `cancel_order:${oNum}` });
                    }
                    inlineButtons.push(row);
                });
            }
        } catch (meErr: any) {
            console.log('Live Meesho orders lookup notice:', meErr.response?.data || meErr.message);
        }
    }

    if (liveMsg) {
        const extra: any = { parse_mode: 'HTML' };
        if (inlineButtons.length > 0) {
            extra.reply_markup = { inline_keyboard: inlineButtons };
        }
        await ctx.reply(liveMsg, extra);
        return;
    }

    // Fallback to locally stored bot checkout history
    try {
        if (!fs.existsSync('orders.json')) {
            await ctx.reply('No orders placed yet.');
            return;
        }
        const orders = JSON.parse(fs.readFileSync('orders.json', 'utf8'));
        if (!orders.length) {
            await ctx.reply('No orders placed yet.');
            return;
        }
        let msg = '📦 <b>Recent Bot Orders History:</b>\n\n';
        const localButtons: any[] = [];
        orders.slice(0, 5).forEach((o: any) => {
            msg += `🛒 <b>${H(o.productTitle || o.productId)}</b>\n` +
                `Order: <code>#${H(o.orderNum)}</code>\n` +
                `💰 Amount: ₹${o.amount} | Status: <b>${H(o.status)}</b>\n\n`;
            const st = String(o.status || '').toUpperCase();
            const row: any[] = [
                { text: `📤 Session #${o.orderNum}`, callback_data: `export_order_session:${o.orderNum}` }
            ];
            if (o.orderNum && !st.includes('CANCEL')) {
                row.push({ text: `❌ Cancel #${o.orderNum}`, callback_data: `cancel_order:${o.orderNum}` });
            }
            localButtons.push(row);
        });
        const extra: any = { parse_mode: 'HTML' };
        if (localButtons.length > 0) {
            extra.reply_markup = { inline_keyboard: localButtons };
        }
        await ctx.reply(msg, extra);
    } catch (e: any) {
        await ctx.reply(`Error reading orders: ${e.message}`);
    }
}

async function sendAccountSelector(ctx: any, page = 1, edit = false): Promise<void> {
    const telegramUserId = ctx.from?.id;
    const accounts = await getAllAccounts(telegramUserId);

    if (!accounts.length) {
        const text = '📂 <b>No Meesho Accounts Saved Yet!</b>\n\n' +
            'Tap <b>➕ Add JSON</b> below or paste your session JSON / cURL command here:';
        if (edit && ctx.callbackQuery) {
            try { await ctx.editMessageText(text, HTML); } catch { await ctx.reply(text, HTML); }
        } else {
            await ctx.reply(text, HTML);
        }
        return;
    }

    const pageSize = 6;
    const totalPages = Math.ceil(accounts.length / pageSize) || 1;
    const currentPage = Math.max(1, Math.min(page, totalPages));
    const startIdx = (currentPage - 1) * pageSize;
    const pageAccounts = accounts.slice(startIdx, startIdx + pageSize);

    let text = `👤 <b>Select Account</b> · ${accounts.length} total\n` +
        `⭐ <i>last used</i> · 🟢 <i>used</i> · ⚪ <i>unused (FOD Ready)</i>\n`;

    const inlineKeyboard: any[][] = [];

    // 2 columns per row
    for (let i = 0; i < pageAccounts.length; i += 2) {
        const row: any[] = [];
        const acc1 = pageAccounts[i];
        if (acc1) {
            const globalIdx1 = startIdx + i + 1;
            const masked1 = acc1.phone ? acc1.phone.replace(/^\+91|^91|\+/, '').slice(-6) : String(acc1.userId).slice(-6);
            const orderCnt1 = acc1.orderCount || 0;
            const status1 = orderCnt1 === 0 ? '⚪' : '🟢';
            const star1 = acc1.isActive ? ' ⭐' : '';
            row.push({
                text: `${globalIdx1} -> ${masked1} ${status1} ${orderCnt1}x${star1}`,
                callback_data: `sel_acc:${acc1.userId}`
            });
        }

        if (i + 1 < pageAccounts.length) {
            const acc2 = pageAccounts[i + 1];
            if (acc2) {
                const globalIdx2 = startIdx + i + 2;
                const masked2 = acc2.phone ? acc2.phone.replace(/^\+91|^91|\+/, '').slice(-6) : String(acc2.userId).slice(-6);
                const orderCnt2 = acc2.orderCount || 0;
                const status2 = orderCnt2 === 0 ? '⚪' : '🟢';
                const star2 = acc2.isActive ? ' ⭐' : '';
                row.push({
                    text: `${globalIdx2} -> ${masked2} ${status2} ${orderCnt2}x${star2}`,
                    callback_data: `sel_acc:${acc2.userId}`
                });
            }
        }
        if (row.length > 0) {
            inlineKeyboard.push(row);
        }
    }

    // Pagination row
    const navRow: any[] = [];
    if (currentPage > 1) {
        navRow.push({ text: '◀️ Prev', callback_data: `acc_page:${currentPage - 1}` });
    }
    navRow.push({ text: `${currentPage}/${totalPages}`, callback_data: 'noop' });
    if (currentPage < totalPages) {
        navRow.push({ text: 'Next ▶️', callback_data: `acc_page:${currentPage + 1}` });
    }
    inlineKeyboard.push(navRow);

    // Action row
    inlineKeyboard.push([
        { text: '📱 Phone Login', callback_data: 'prompt_phone_login' },
        { text: '➕ Add JSON', callback_data: 'prompt_add_json' }
    ]);
    inlineKeyboard.push([
        { text: '📤 Export Active', callback_data: 'export_active_acc' },
        { text: '❌ Cancel', callback_data: 'cancel_acc_select' }
    ]);

    const opts = { ...HTML, reply_markup: { inline_keyboard: inlineKeyboard } };
    if (edit && ctx.callbackQuery) {
        try {
            await ctx.editMessageText(text, opts);
        } catch {
            await ctx.reply(text, opts);
        }
    } else {
        await ctx.reply(text, opts);
    }
}

bot.start(async (ctx) => {
    const mongoStatus = isMongoConnected() ? '🟢 MongoDB Connected' : '🟡 Local Storage Sync';
    await ctx.reply(
        '🤖 <b>KEHAR-STYLE MEESHO ORDER BOT 2.0</b>\n\n' +
        `📦 <b>Database Status:</b> ${mongoStatus}\n\n` +
        '• <b>🛒 Order</b> — Interactive account selector & instant checkout\n' +
        '• <b>📱 Phone Login</b> — Sign up or login with OTP (Auto First Order Discount)\n' +
        '• <b>➕ Add JSON</b> — Save & activate a new Meesho account session\n' +
        '• <b>📦 My Orders</b> — View orders history & live tracking\n' +
        '• <b>📤 Export Session</b> — Export session JSON for Meesho Auth app\n' +
        '• <b>👤 Accounts</b> — View and manage all your accounts',
        {
            ...HTML,
            ...MAIN_KEYBOARD
        }
    );
});

bot.command('login', async (ctx) => {
    await ctx.scene.enter('PHONE_LOGIN_WIZARD');
});

bot.command('signup', async (ctx) => {
    await ctx.scene.enter('PHONE_LOGIN_WIZARD');
});

bot.hears(['📱 Phone Login', 'Phone Login'], async (ctx) => {
    await ctx.scene.enter('PHONE_LOGIN_WIZARD');
});

bot.action('prompt_phone_login', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.scene.enter('PHONE_LOGIN_WIZARD');
});

bot.command('order', async (ctx) => {
    await sendAccountSelector(ctx, 1);
});

bot.command('accounts', async (ctx) => {
    await sendAccountSelector(ctx, 1);
});

bot.command('orders', async (ctx) => {
    await showMyOrders(ctx);
});

bot.command('cancel', async (ctx) => {
    const rawText = (ctx.message?.text || '').trim();
    const parts = rawText.split(/\s+/);
    if (parts.length > 1 && parts[1]) {
        const orderNum = parts[1].replace(/^#/, '');
        await cancelMeeshoOrder(ctx, orderNum);
        return;
    }
    await ctx.scene.leave();
    await ctx.reply('❌ <b>Order process cancelled.</b>\nTap 🛒 Order to restart.', { parse_mode: 'HTML', ...MAIN_KEYBOARD });
});

bot.command('cancel_order', async (ctx) => {
    const rawText = (ctx.message?.text || '').trim();
    const parts = rawText.split(/\s+/);
    if (parts.length > 1 && parts[1]) {
        const orderNum = parts[1].replace(/^#/, '');
        await cancelMeeshoOrder(ctx, orderNum);
    } else {
        await ctx.reply('⚠️ Please provide an Order Number to cancel, e.g.:\n<code>/cancel_order 355653189243880896</code>', HTML);
    }
});

bot.hears('🛒 Order', async (ctx) => {
    await sendAccountSelector(ctx, 1);
});

bot.hears('➕ Add JSON', async (ctx) => {
    await ctx.reply('📋 <b>Paste Session JSON or cURL:</b>\n\nPaste the exported session JSON or cURL command of the new Meesho account here:', HTML);
});

bot.hears('📦 My Orders', async (ctx) => {
    await showMyOrders(ctx);
});

bot.hears('👤 Accounts', async (ctx) => {
    await sendAccountSelector(ctx, 1);
});

bot.action(/^sel_acc:(\d+)$/, async (ctx) => {
    const userId = Number(ctx.match[1]);
    const telegramUserId = ctx.from?.id;
    await ctx.answerCbQuery('Activating account...');
    const switched = await switchActiveAccount(userId, telegramUserId);

    if (!switched) {
        await ctx.reply('❌ Could not activate this account.');
        return;
    }

    try {
        await ctx.deleteMessage();
    } catch { }

    const phone = switched.phone || switched.mobile || switched.userId;
    const isUnused = (switched.orderCount || 0) === 0;
    const offerText = switched.bucketText || (switched.boundOffer?.text ? `${switched.boundOffer.text} on 1st order` : '');
    const badge = isUnused ? '⚪ 0x (Unused - First Order Discount Ready)' : `🟢 ${switched.orderCount}x Used`;

    await ctx.reply(
        `✅ <b>Selected Account:</b> <code>+${H(phone)}</code>\n` +
        `🏷️ <b>Status:</b> ${badge}\n` +
        (offerText ? `🎁 <b>Offer:</b> <b>${H(offerText)}</b>\n\n` : '\n') +
        `📦 <b>Step 2 — Product Link</b>\n\n` +
        `Send a Meesho product URL or numeric Product ID to order:`,
        HTML
    );

    await ctx.scene.enter('ORDER_WIZARD');
});

bot.action(/^acc_page:(\d+)$/, async (ctx) => {
    const page = Number(ctx.match[1]);
    await ctx.answerCbQuery();
    await sendAccountSelector(ctx, page, true);
});

bot.action('prompt_add_json', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply('📋 <b>Paste Session JSON or cURL:</b>\n\nPaste the exported session JSON or cURL command of the new Meesho account here:', HTML);
});

bot.action('cancel_acc_select', async (ctx) => {
    await ctx.answerCbQuery('Cancelled');
    try {
        await ctx.deleteMessage();
    } catch {
        await ctx.editMessageText('❌ Selection cancelled.');
    }
});

bot.action('noop', (ctx) => ctx.answerCbQuery());

bot.command(['export', 'session'], async (ctx) => {
    const rawText = (ctx.message?.text || '').trim();
    const parts = rawText.split(/\s+/);
    const target = parts[1];
    const telegramUserId = ctx.from?.id;

    let acc: any = null;
    if (target) {
        acc = await findAccount(target, telegramUserId);
        if (!acc) {
            await ctx.reply(`❌ Account matching "${H(target)}" not found.`, HTML);
            return;
        }
    } else {
        acc = await getActiveAccount(telegramUserId);
        if (!acc) {
            await ctx.reply('❌ No active account found. Use /accounts to select or add an account.', HTML);
            return;
        }
    }
    await sendExportedSession(ctx, acc, target ? `Account ${target}` : 'Currently Active');
});

bot.hears(['📤 Export Session', 'Export Session'], async (ctx) => {
    const telegramUserId = ctx.from?.id;
    const acc = await getActiveAccount(telegramUserId);
    if (!acc) {
        await ctx.reply('❌ No active account found. Use /accounts to select or add an account.', HTML);
        return;
    }
    await sendExportedSession(ctx, acc, 'Currently Active');
});

bot.action('export_active_acc', async (ctx) => {
    await ctx.answerCbQuery('Exporting active session...');
    const acc = await getActiveAccount(ctx.from?.id);
    if (acc) {
        await sendExportedSession(ctx, acc, 'Currently Active');
    } else {
        await ctx.reply('❌ No active account found.', HTML);
    }
});

bot.action(/^export_acc:(\d+)$/, async (ctx) => {
    const uid = Number(ctx.match[1]);
    await ctx.answerCbQuery('Exporting session...');
    const acc = await findAccount(uid, ctx.from?.id);
    if (acc) {
        await sendExportedSession(ctx, acc, `Account +${acc.phone || acc.userId}`);
    } else {
        await ctx.reply('❌ Account not found.', HTML);
    }
});

bot.action(/^export_order_session:([a-zA-Z0-9_-]+)$/, async (ctx) => {
    const oNum = ctx.match[1];
    await ctx.answerCbQuery('Preparing session...');
    let targetAcc: any = null;
    try {
        if (fs.existsSync('orders.json')) {
            const orders = JSON.parse(fs.readFileSync('orders.json', 'utf8'));
            const found = orders.find((o: any) => String(o.orderNum) === oNum);
            if (found) {
                targetAcc = await findAccount(found.accountUserId || found.accountPhone, ctx.from?.id);
            }
        }
    } catch { }
    if (!targetAcc) {
        targetAcc = await getActiveAccount(ctx.from?.id);
    }
    if (targetAcc) {
        await sendExportedSession(ctx, targetAcc, `Order #${oNum}`);
    } else {
        await ctx.reply('❌ Could not locate the session used for this order.', HTML);
    }
});

// Global session listener (allows pasting session JSON anytime without /order)
bot.on('text', async (ctx, next) => {
    const rawText = ctx.message.text || '';
    const text = rawText
        .replace(/[\u00A0\u1680\u2000-\u200B\u2028\u2029\u202F\u205F\u3000\uFEFF]/g, ' ')
        .replace(/[“”]/g, '"')
        .trim();

    if (!text.startsWith('/') && (text.startsWith('{') || text.includes('curl') || text.includes('-H \'xo:') || text.includes('"xo"') || text.includes('"user_id"'))) {
        const parsed = parseSessionInput(text);
        if (parsed?.xo || parsed?.ox || parsed?.user_id) {
            await ctx.reply('⏳ <i>Saving and activating account session...</i>', HTML);
            if (parsed.ox) {
                await refreshXo(parsed);
            }
            const telegramUserId = ctx.from?.id;
            const saved = await saveAccount(parsed, telegramUserId);
            const phone = saved.phone || saved.mobile || saved.userId;
            const offerText = saved.bucketText || (saved.boundOffer?.text ? `${saved.boundOffer.text} on 1st order` : '');
            await ctx.reply(
                `🎉 <b>New Account Saved & Activated!</b>\n\n` +
                `📱 <b>Phone:</b> <code>+${H(phone)}</code>\n` +
                `🆔 <b>User ID:</b> <code>${saved.userId}</code>\n` +
                `🏷️ <b>Status:</b> ⚪ 0x (Unused - First Order Discount Ready)\n` +
                (offerText ? `🎁 <b>First Order Offer:</b> <b>${H(offerText)}</b>\n\n` : '\n') +
                `Tap <b>🛒 Order</b> below to place an order now!`,
                {
                    ...HTML,
                    ...MAIN_KEYBOARD
                }
            );
            return;
        } else {
            await ctx.reply('❌ <b>Invalid Session Format:</b> Could not parse account credentials. Please ensure it contains `xo` or `user_id`.', HTML);
            return;
        }
    }
    return next();
});

bot.action(/^check_payment:(.+)$/, async (ctx) => {
    const orderNum = String((ctx.match as RegExpMatchArray)?.[1] || '');
    if (!orderNum) return;

    const sess = activePayments.get(orderNum);
    if (!sess) {
        await ctx.answerCbQuery('Session expired or order already confirmed.');
        return;
    }

    await ctx.answerCbQuery('Checking payment status with Meesho...');
    try {
        const statusRes = await axios.get(`https://prod.meeshoapi.com/api/v3/payments/${sess.transactionId}/status?sync=true`, { headers: sess.headers });
        const pStatus = statusRes.data?.status || statusRes.data?.payment_status || statusRes.data?.result?.status;

        if (pStatus === 'SUCCESS' || pStatus === 'COMPLETED' || pStatus === 'CHARGED') {
            await handlePaymentSuccess(orderNum, sess, ctx);
        } else if (pStatus === 'FAILED') {
            if (sess.pollInterval) clearInterval(sess.pollInterval);
            activePayments.delete(orderNum);
            updateOrderStatus(orderNum, 'PAYMENT_FAILED');
            await ctx.reply(`❌ <b>Payment Failed on Meesho</b> for Order #${orderNum}.`, HTML);
        } else {
            await ctx.reply(
                `⏳ <b>Payment Status: Pending (${pStatus || 'Awaiting Payment'})</b>\n\n` +
                `Please complete the payment in your UPI app (PhonePe / GPay / Paytm), then tap <b>🔄 Check Payment Status</b> again.`,
                HTML
            );
        }
    } catch (err: any) {
        await ctx.reply(`⚠️ Could not verify payment with Meesho right now: ${err.message}`, HTML);
    }
});

bot.action(/^cancel_order:(.+)$/, async (ctx) => {
    const orderNum = String((ctx.match as RegExpMatchArray)?.[1] || '');
    if (!orderNum) return;
    await cancelMeeshoOrder(ctx, orderNum);
});

bot.launch().then(() => console.log('🤖 Meesho Bot is up and running!'));
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));