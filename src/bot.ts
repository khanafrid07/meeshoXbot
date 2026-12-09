import { Telegraf, Scenes, session, Markup } from 'telegraf';
import { randomUUID, createHash } from 'crypto';
import axios from 'axios';
import * as dotenv from 'dotenv';
import * as path from 'path';
import * as fs from 'fs';
import mongoose from 'mongoose';

import QRCode from 'qrcode';
import { resolveProduct, findCheapestPincodes, type PincodeHub } from './product-helper.js';
import { generateShieldSession, sendShieldAttributes } from './shield.js';
import { sendMeeshoEvents, simulateJuspaySDK, simulateAppsFlyer } from './analytics.js';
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
    generateDeviceSession,
    type DeviceSession
} from './meesho-auth.js';
import HttpsProxyAgentPkg from 'https-proxy-agent';
const HttpsProxyAgent = (HttpsProxyAgentPkg as any).HttpsProxyAgent || HttpsProxyAgentPkg;
import dns from "node:dns";
import http from "node:http";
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
    mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 8000 })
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
    // 1. Try JSON (supports direct object, array, or nested { session/data/account/headers })
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            const root = Array.isArray(parsed) ? parsed[0] : parsed;
            const raw = root?.session || root?.data || root?.account || root;
            if (raw && typeof raw === 'object') {
                const h = raw.headers && typeof raw.headers === 'object' ? raw.headers : {};
                const merged: any = { ...raw };
                if (!merged.xo && (merged.xo_token || h.xo || h.XO)) merged.xo = merged.xo_token || h.xo || h.XO;
                if (!merged.ox && (merged.ox_token || h.ox || h.OX)) merged.ox = merged.ox_token || h.ox || h.OX;
                if (!merged.authorization && h.authorization) merged.authorization = h.authorization;
                if (!merged.user_id && !merged.userId && h['app-user-id']) merged.user_id = Number(h['app-user-id']);
                if (!merged.instance_id && !merged.instanceId && (merged.instance || h['instance-id'])) merged.instance_id = merged.instance || h['instance-id'];
                if (!merged.app_session_id && !merged.appSessionId && h['app-session-id']) merged.app_session_id = h['app-session-id'];
                if (!merged.gaid && (h['app-gaid'] || h['x-gaid'])) merged.gaid = h['app-gaid'] || h['x-gaid'];
                if (!merged.shield_session_id && !merged.shieldSessionId && h['shield-session-id']) {
                    merged.shield_session_id = h['shield-session-id'];
                    merged.shieldSessionId = h['shield-session-id'];
                }
                const uTok = merged.u_token || merged.uToken || h['u-token'];
                if (uTok) {
                    merged.u_token = uTok;
                    if (!merged.phone && !merged.mobile) {
                        try {
                            const dec = Buffer.from(uTok, 'base64').toString('utf8');
                            if (/\d{10}/.test(dec)) {
                                merged.phone = dec;
                                merged.mobile = dec.replace(/^\+?91/, '');
                            }
                        } catch { }
                    }
                }
                if (merged.xo || merged.ox || merged.user_id || merged.userId) return merged;
            }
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

function getApproxCoordsForPincode(pincode: string): { lat: number; long: number } {
    const pin = String(pincode || '').trim();
    if (!pin || pin === '272175' || pin.startsWith('272')) return { lat: 26.7120, long: 82.9793 };
    const p2 = Number(pin.slice(0, 2));
    if (p2 === 11) return { lat: 28.6139, long: 77.2090 };
    if (p2 >= 12 && p2 <= 13) return { lat: 28.4595, long: 77.0266 };
    if (p2 >= 14 && p2 <= 16) return { lat: 30.7333, long: 76.7794 };
    if (p2 === 17) return { lat: 31.1048, long: 77.1734 };
    if (p2 >= 18 && p2 <= 19) return { lat: 32.7266, long: 74.8570 };
    if (p2 >= 20 && p2 <= 28) return { lat: 26.8467, long: 80.9462 };
    if (p2 >= 30 && p2 <= 34) return { lat: 26.9124, long: 75.7873 };
    if (p2 >= 36 && p2 <= 39) return { lat: 23.0225, long: 72.5714 };
    if (p2 >= 40 && p2 <= 44) return { lat: 19.0760, long: 72.8777 };
    if (p2 >= 45 && p2 <= 48) return { lat: 23.2599, long: 77.4126 };
    if (p2 === 49) return { lat: 21.2514, long: 81.6296 };
    if (p2 >= 50 && p2 <= 53) return { lat: 17.3850, long: 78.4867 };
    if (p2 >= 56 && p2 <= 59) return { lat: 12.9716, long: 77.5946 };
    if (p2 >= 60 && p2 <= 66) return { lat: 13.0827, long: 80.2707 };
    if (p2 >= 67 && p2 <= 69) return { lat: 9.9312, long: 76.2673 };
    if (p2 >= 70 && p2 <= 74) return { lat: 22.5726, long: 88.3639 };
    if (p2 >= 75 && p2 <= 77) return { lat: 20.2961, long: 85.8245 };
    if (p2 === 78) return { lat: 26.1445, long: 91.7362 };
    if (p2 === 79) return { lat: 25.5788, long: 91.8933 };
    if (p2 >= 80 && p2 <= 85) return { lat: 25.5941, long: 85.1376 };
    return { lat: 26.7120, long: 82.9793 };
}

export function buildHeaders(acc: any, pincode = '272175', city = 'khalilabad', addressId: number | null = null): Record<string, string> {
    const unpacked = acc.xo ? unpackXo(acc.xo) : null;
    const rawPhone = String(acc.phone || acc.mobile || '').replace(/^\++/, '+');
    const userId = String(acc.user_id || acc.userId || unpacked?.userId || '');

    // Derive deterministic unique device identifiers per account if not present
    const seed = `meesho_dev_${userId || rawPhone || 'default'}`;
    const defaultInstanceId = createHash('md5').update(seed).digest('hex');
    const hash = createHash('sha256').update(seed).digest('hex');
    const defaultGaid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;

    const defaultAppSessionId = `${hash.slice(8, 16)}-${hash.slice(16, 20)}-4${hash.slice(21, 24)}-a${hash.slice(25, 28)}-${hash.slice(28, 32)}${hash.slice(0, 8)}`;

    const instanceId = unpacked?.instanceId || acc.instance_id || acc.instanceId || acc.identity?.instance_id || defaultInstanceId;
    const gaid = acc.gaid || acc.identity?.gaid || defaultGaid;
    const appSessionId = acc.app_session_id || acc.appSessionId || acc.identity?.app_session_id || defaultAppSessionId;
    const raw10 = rawPhone.replace(/\D/g, '').slice(-10);
    // Real Meesho app: u-token = base64("+91" + 10digits)
    const uToken = raw10 ? Buffer.from('+91' + raw10).toString('base64') : (acc.u_token || acc.uToken || '');

    const effectiveAuth = acc.authorization || '32c4d8137cn9eb493a1921f203173080';
    const shieldSession = acc.shield_session_id || acc.shieldSessionId || process.env.SHIELD_SESSION_ID || '';

    const uNum = Number(userId || 1);
    const latJitter = ((uNum % 70) - 35) * 0.0002;
    const lngJitter = ((uNum % 90) - 45) * 0.0002;
    const baseCoords = getApproxCoordsForPincode(pincode);
    const appUserLocation = Buffer.from(JSON.stringify({
        lat: (baseCoords.lat + latJitter).toFixed(4),
        long: (baseCoords.long + lngJitter).toFixed(4),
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
    // Note: app-fcm-token is NOT sent on every request (only used in fcm/refresh body)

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
                saveAccount(acc, acc.telegramUserId).catch(() => { });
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
    deferFod?: boolean;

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
            if (text === '📍 Cheapest Pin' || /^\/(cheapest|pin)\b/i.test(text)) {
                await ctx.scene.leave();
                return ctx.scene.enter('CHEAPEST_PIN_WIZARD');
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

        await hydrateImportedSession(acc);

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
                await hydrateImportedSession(newAcc);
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
    productId?: number | string;
    statusMsgId?: number;
    progressLines?: string[];
}
const activePayments = new Map<string, ActivePaymentSession>();

const PENDING_PAYMENTS_FILE = 'pending_payments.json';

interface PendingPaymentRecord {
    orderNum: string;
    transactionId: string;
    cartSession: string;
    userId: number;
    pin?: string;
    city?: string;
    addressId?: number | null;
    chatId?: number;
    customerAmount: number;
    preOrderId?: number | string;
    productId?: number | string;
    statusMsgId?: number;
    createdAt: string;
}

function loadPendingPayments(): PendingPaymentRecord[] {
    try {
        if (fs.existsSync(PENDING_PAYMENTS_FILE)) {
            const raw = fs.readFileSync(PENDING_PAYMENTS_FILE, 'utf8');
            const data = JSON.parse(raw);
            return Array.isArray(data) ? data : [];
        }
    } catch (e: any) {
        console.error('Failed to load pending_payments.json:', e.message);
    }
    return [];
}

function savePendingPayment(rec: PendingPaymentRecord) {
    try {
        const list = loadPendingPayments().filter(p => String(p.orderNum) !== String(rec.orderNum));
        list.push(rec);
        fs.writeFileSync(PENDING_PAYMENTS_FILE, JSON.stringify(list, null, 2));
    } catch (e: any) {
        console.error('Failed to save pending_payments.json:', e.message);
    }
}

function removePendingPayment(orderNum: string) {
    try {
        if (!fs.existsSync(PENDING_PAYMENTS_FILE)) return;
        const list = loadPendingPayments().filter(p => String(p.orderNum) !== String(orderNum));
        fs.writeFileSync(PENDING_PAYMENTS_FILE, JSON.stringify(list, null, 2));
    } catch (e: any) {
        console.error('Failed to remove from pending_payments.json:', e.message);
    }
}

const confirmingOrders = new Set<string>();

async function handlePaymentSuccess(
    orderNum: string,
    sess: ActivePaymentSession,
    ctxOrTelegram: { reply: (msg: string, extra?: any) => Promise<any>; telegram?: any; chat?: any }
) {
    if (confirmingOrders.has(orderNum)) return;
    confirmingOrders.add(orderNum);
    try {
    if (sess.pollInterval) {
        clearInterval(sess.pollInterval);
    }
    activePayments.delete(orderNum);
    removePendingPayment(orderNum);

    let estDelivery = "";
    let orderStatusMsg = "We have received your order";

    console.log(`[PaymentSuccess] Payment confirmed for order ${orderNum}. Running real app post-order sequence...`);

    // ── Real app post-order sequence (from Screenshot 15:27:34-15:27:51) ──
    // Order: api/1.0/preorders/payments/status → api/3.0/order → cart/minview →
    //        widget-groups/fetch → AppsFlyer(×5) → 3.0/user/orders → 3.0/user/order-details
    const cronetHeaders = { ...sess.headers, 'user-agent': 'Cronet', 'priority': 'u=1, i' };

    // 1. POST api/1.0/preorders/payments/status FIRST (matching 15:27:34 63b, curls/status.tsx)
    try {
        const statusHeaders = { ...sess.headers, 'user-agent': 'okhttp/4.9.0' };
        await axios.post('https://prod.meeshoapi.com/api/1.0/preorders/payments/status', {
            pre_order_id: sess.preOrderId ?? -1,
            is_selling_to_customer: false,
            order_num: orderNum,
            retry_in_sec: 5,
            cart_session: sess.cartSession || '',
            user_id: Number(sess.userId)
        }, { headers: statusHeaders, timeout: 8000 });
    } catch { }

    // 2. POST api/3.0/order SECOND as PRIMARY — OMS confirmation (matching 15:27:34 1.4k & 30.2 order3.0.curl)
    try {
        const orderConfirmRes = await axios.post('https://prod.meeshoapi.com/api/3.0/order', {
            pre_order_id: sess.preOrderId ?? -1,
            is_selling_to_customer: false,
            order_num: orderNum,
            retry_in_sec: 0,
            cart_session: sess.cartSession || '',
            user_id: Number(sess.userId)
        }, { headers: cronetHeaders, timeout: 10000 });
        estDelivery = orderConfirmRes.data?.orders?.[0]?.delivery_details?.estimated_delivery_date ||
            orderConfirmRes.data?.delivery_details?.estimated_delivery_date || estDelivery;
        orderStatusMsg = orderConfirmRes.data?.order_status_message || orderConfirmRes.data?.message || orderStatusMsg;
        console.log('[PaymentSuccess] ✅ api/3.0/order confirmed:', orderConfirmRes.data?.order_status_message || 'ok');
    } catch (e: any) {
        console.log('[PaymentSuccess] api/3.0/order notice:', e.response?.status, e.response?.data || e.message);
        // Fallback: try 1.0/order
        try {
            const fb = await axios.post('https://prod.meeshoapi.com/api/1.0/order', {
                pre_order_id: sess.preOrderId ?? -1,
                is_selling_to_customer: false,
                order_num: orderNum,
                cart_session: sess.cartSession || '',
                user_id: Number(sess.userId)
            }, { headers: cronetHeaders, timeout: 8000 });
            estDelivery = fb.data?.orders?.[0]?.delivery_details?.estimated_delivery_date || estDelivery;
            orderStatusMsg = fb.data?.order_status_message || fb.data?.message || orderStatusMsg;
        } catch { }
    }

    // 3. Fire post-order background calls (non-blocking, real app does these in parallel)
    //    Real app (Screenshot 6 at 15:27:35-15:27:49):
    //    cart/minview, configs/application, configs/user, widget-groups/fetch,
    //    suborders/ratings/pending, 3.0/user/orders, AppsFlyer ×5
    let fullAcc: any = { user_id: sess.userId };
    try {
        const accounts = await getAllAccounts();
        const matched = accounts.find((a: any) => Number(a.user_id || a.userId) === Number(sess.userId));
        if (matched) fullAcc = matched;
    } catch { }

    Promise.allSettled([
        // api/1.0/events — order placed event
        sendMeeshoEvents([{
            eventName: 'order_placed',
            properties: { order_num: orderNum, payment_method: 'UPI', order_amount: sess.customerAmount }
        }], cronetHeaders, fullAcc, 'IMMEDIATE'),
        // GET api/1.0/cart/minview — clears cart UI (30.2 capture: GET returning {"total_quantity":...})
        axios.get('https://prod.meeshoapi.com/api/1.0/cart/minview', { headers: cronetHeaders, timeout: 5000 }),
        // api/2.0/configs/application + api/2.0/configs/user — app reload
        axios.get('https://prod.meeshoapi.com/api/2.0/configs/application', { headers: cronetHeaders, timeout: 5000 }),
        axios.get('https://prod.meeshoapi.com/api/2.0/configs/user', { headers: cronetHeaders, timeout: 5000 }),
        // api/1.0/widget-groups/fetch — post-order widget reload (30.2 capture: place_order)
        axios.post('https://prod.meeshoapi.com/api/1.0/widget-groups/fetch',
            {
                metadata: {
                    product_ids: sess.productId ? [Number(sess.productId)] : [],
                    order_num: orderNum,
                    coins_earned: 0,
                    coins_burned: 0
                },
                screen_name: 'place_order',
                user_id: Number(sess.userId)
            },
            { headers: cronetHeaders, timeout: 5000 }
        ),
        // api/1.0/suborders/ratings/pending — real app calls this at 15:27:49
        axios.get(`https://prod.meeshoapi.com/api/1.0/suborders/ratings/pending`,
            { headers: cronetHeaders, timeout: 5000 }
        ),
        // api/3.0/user/orders — user order list refresh (matching curls/userorder.txt)
        axios.post('https://prod.meeshoapi.com/api/3.0/user/orders',
            { limit: 10, cursor: null, query: null, filters: { sub_order_status: [0], sub_order_created: null }, user_id: Number(sess.userId) },
            { headers: cronetHeaders, timeout: 5000 }
        ),
        // AppsFlyer: af_purchase event (real app fires ×3-5 AF events post-order)
        simulateAppsFlyer('af_purchase', {
            af_revenue: sess.customerAmount, af_currency: 'INR',
            af_order_id: orderNum, af_content_type: 'product'
        }, { ...fullAcc, user_id: sess.userId, gaid: fullAcc?.gaid || sess.headers?.['app-gaid'] }, cronetHeaders),
        simulateAppsFlyer('Order Placed', {
            order_id: orderNum, order_amount: sess.customerAmount,
            payment_method: 'UPI', is_first_order: true
        }, { ...fullAcc, user_id: sess.userId }, cronetHeaders),
    ]).catch(() => { });

    // 4. api/3.0/user/order-details — fetch delivery date (real app: 1.6k, at 15:27:51, curls/orderdetail.txt)
    try {
        await new Promise(r => setTimeout(r, 1500)); // small delay like real app
        const detRes = await axios.post('https://prod.meeshoapi.com/api/3.0/user/order-details', {
            order_num: orderNum,
            sub_order_num: `${orderNum}_1`,
            user_id: Number(sess.userId)
        }, { headers: cronetHeaders, timeout: 8000 });
        estDelivery = detRes.data?.order?.delivery_details?.estimated_delivery_date ||
            detRes.data?.delivery_details?.estimated_delivery_date || estDelivery;
        orderStatusMsg = detRes.data?.order?.order_status_message || detRes.data?.order_status_message || orderStatusMsg;
    } catch (e: any) {
        console.log('[PaymentSuccess] order-details notice:', e.response?.status, e.response?.data || e.message);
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
    } finally {
        confirmingOrders.delete(orderNum);
    }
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
    removePendingPayment(orderNum);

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
        const preOrderId = savedOrder?.preOrderId ?? sess.preOrderId ?? -1;
        const isAlreadyConfirmed = savedOrder?.status === 'CONFIRMED_COD' || savedOrder?.status === 'CONFIRMED_ONLINE_PAID';

        if (!isAlreadyConfirmed) {
            // Check payment status first so we don't send failure signals for an already-paid order
            try {
                const statusRes = await axios.post('https://prod.meeshoapi.com/api/1.0/preorders/payments/status', {
                    pre_order_id: preOrderId,
                    is_selling_to_customer: false,
                    order_num: orderNum,
                    retry_in_sec: 5,
                    cart_session: cartSession,
                    user_id: sess.userId
                }, { headers: { ...sess.headers, 'user-agent': 'okhttp/4.9.0' }, timeout: 8000 });
                const pStatus = String(
                    statusRes.data?.payment_status ||
                    statusRes.data?.status ||
                    statusRes.data?.result?.status || ''
                ).toUpperCase();
                if (pStatus === 'ORDERED' || pStatus === 'SUCCESS' || pStatus === 'COMPLETED' || pStatus === 'CHARGED' || pStatus === 'PAID') {
                    await handlePaymentSuccess(orderNum, sess, ctx);
                    return;
                }
            } catch { }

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
        }

        // C. If order was confirmed (COD or paid), attempt OMS cancel endpoint
        if (isAlreadyConfirmed) {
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
        if (!acc.identity || typeof acc.identity !== 'object' || !acc.identity.android_id || !acc.identity.app_session_id || !acc.identity.model) {
            await ensureDeviceEnvironment(acc);
            try { await saveAccount(acc, ctx.from?.id); } catch { }
        }
    }
    let headers = buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', null);
    let currentStepName = 'Cart Add';

    // Ensure Shield session exists before ANY request so shield-session-id is populated throughout
    let activeShieldId = acc.shield_session_id || acc.shieldSessionId || headers['shield-session-id'] || '';
    if (!activeShieldId) {
        try {
            activeShieldId = await generateShieldSession(acc.identity);
            if (activeShieldId) {
                acc.shield_session_id = activeShieldId;
                acc.shieldSessionId = activeShieldId;
                if (acc.identity && typeof acc.identity === 'object') acc.identity.shield_session_id = activeShieldId;
                headers['shield-session-id'] = activeShieldId;
                if (acc.user_id) {
                    await sendShieldAttributes(activeShieldId, 'Login', acc.user_id, acc.identity).catch(() => false);
                }
                // Persist so subsequent orders reuse it
                try { await saveAccount(acc); } catch { }
            }
        } catch { }
    } else {
        headers['shield-session-id'] = activeShieldId;
    }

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
            const accFcmToken = acc.fcm_token || acc.fcmToken || acc.identity?.fcm_token || '';
            if (accFcmToken) {
                await axios.post('https://prod.meeshoapi.com/api/1.0/user/fcm/refresh', {
                    token: accFcmToken,
                    user_id: Number(acc.user_id)
                }, { headers, timeout: 5000 }).catch(() => { });
            }
            await axios.get('https://prod.meeshoapi.com/api/1.0/configs/user', { headers, timeout: 5000 });
            await axios.post('https://prod.meeshoapi.com/api/1.0/fod-personalisation', {
                offer_bucket: '',
                from_language_modal: false,
                installer_package: 'com.android.vending',
                user_id: Number(acc.user_id)
            }, { headers: { ...headers, 'user-agent': 'okhttp/4.9.0' }, timeout: 6000 });
            await axios.post('https://prod.meeshoapi.com/api/1.0/home-page/fetch', {}, { headers, timeout: 5000 });
        } catch { }

        // Step 0b: Auto-NCO Warmup — if account has 0 orders, automatically place 1st COD order via
        //          app-client-id: 'web' (zero FOD) so Order #2 (FOD UPI) doesn't trigger verification cancel.
        try {
            let ordRes: any;
            try {
                ordRes = await axios.post(
                    'https://prod.meeshoapi.com/api/3.0/user/orders',
                    { limit: 10, cursor: null, query: null, filters: { sub_order_status: [0], sub_order_created: null }, user_id: Number(acc.user_id) },
                    { headers, timeout: 8000 }
                );
            } catch (ordErr: any) {
                if (ordErr.response?.status === 401 && acc.ox) {
                    const refreshed = await refreshXo(acc);
                    if (refreshed) {
                        headers = buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', null);
                        if (activeShieldId) headers['shield-session-id'] = activeShieldId;
                        ordRes = await axios.post(
                            'https://prod.meeshoapi.com/api/3.0/user/orders',
                            { limit: 10, cursor: null, query: null, filters: { sub_order_status: [0], sub_order_created: null }, user_id: Number(acc.user_id) },
                            { headers, timeout: 8000 }
                        );
                    }
                }
            }
            const existingOrders = Array.isArray(ordRes?.data?.sub_order_list) ? ordRes.data.sub_order_list : null;
            if (existingOrders && existingOrders.length === 0) {
                await updateProgress('🔥 0-order account: placing Auto-NCO Order #1 (Web COD, No FOD)...');
                const warmupRes = await placeWebCodWarmupOrder(acc, headers, activeShieldId, {
                    telegramUserId: ctx.from?.id,
                    forceCod: false
                });
                if (!warmupRes.placed) {
                    throw new Error(
                        `Auto-NCO Warmup stopped by FOD Guard (${warmupRes.detectedFod?.label || 'FOD'} -₹${warmupRes.detectedFod?.amount || 0}).`
                    );
                }
                const fodNote = warmupRes.liveFod.active ? ` · 🎁 FOD -₹${warmupRes.liveFod.amount} preserved` : '';
                await updateProgress(`✅ NCO Order #1 placed (#${warmupRes.orderNum}, ₹${warmupRes.codTotal} COD${fodNote})`);
                await humanDelay(1200, 1800);
            }
        } catch (autoWarmupErr: any) {
            if (String(autoWarmupErr?.message || '').includes('FOD Guard')) throw autoWarmupErr;
            console.log('Auto-NCO pre-check notice:', autoWarmupErr?.message);
        }

        // Natural human delay before adding to cart
        await humanDelay(1500, 2500);

        const prodIdNum = Number(s.productId) || 0;
        const catIdNum = Number(s.catalogId || s.productId) || 0;
        const supIdNum = Number(s.supplierId) > 0 ? Number(s.supplierId) : 2806087;
        const varIdNum = Number(s.variantId) > 0 ? Number(s.variantId) : 167;

        // Analytics Stage 1: PDP view, dwell time & Buy Now tap
        await sendMeeshoEvents([
            {
                eventName: 'pdp_rating_pill_viewed',
                properties: {
                    product_id: prodIdNum,
                    catalog_id: catIdNum,
                    number_of_ratings: 12450,
                    average_ratings: 4.3,
                    rating_type: 'Supplier Rating'
                }
            },
            {
                eventName: 'pdp_viewed',
                properties: {
                    product_id: prodIdNum,
                    catalog_id: catIdNum,
                    origin: 'main',
                    previous_screen: 'main',
                    is_mall_verified: true,
                    is_high_asp_verified: false
                }
            },
            {
                eventName: 'pdp_load_metrics',
                properties: {
                    oncreate_duration: 340,
                    super_oncreate_duration: 42,
                    layout_inflation_duration: 255,
                    onresume_duration: 6,
                    oncreate_to_onresume_duration: 410,
                    vm_creation_duration: 12,
                    ttfd_fetch: 1180,
                    ttfd_display: 1490,
                    media_type: 'Image',
                    media_count: 4,
                    media_load_time: 420,
                    media_load_failed: false
                }
            },
            {
                eventName: 'pdp_time_spend',
                properties: {
                    return_type_available: 'basic_return_price',
                    origin: 'main',
                    pdp_open_initial_screen: 'main',
                    catalog_id: catIdNum,
                    product_id: prodIdNum,
                    pdp_viewed_id: randomUUID(),
                    dwell_time: 3500 + Math.floor(Math.random() * 2500),
                    is_mall_verified: true,
                    is_high_asp_verified: false,
                    is_ad: false,
                    previous_screen: 'main'
                }
            },
            {
                eventName: 'buy_now_clicked',
                properties: {
                    screen: 'single_product',
                    previous_screen: 'main',
                    primary_real_estate: 'main',
                    is_product_result: false,
                    origin: 'main',
                    feed_type: 'non csf',
                    is_mall_verified: true,
                    is_high_asp_verified: false,
                    is_size_selected: true,
                    size_variant_selected: s.variationName || 'Free Size',
                    catalog_id: catIdNum,
                    product_id: prodIdNum,
                    supplier_id: supIdNum,
                    product_supplier_id: supIdNum,
                    variation_id: varIdNum,
                    express_delivery: false,
                    buy_now_bottom_sheet_visible: false
                }
            }
        ], headers, acc, 'IMMEDIATE');

        // AppsFlyer: af_content_view + af_add_to_cart (real app sends these at PDP → Buy Now)
        simulateAppsFlyer('af_content_view', {
            af_content_id: String(prodIdNum),
            af_content_type: 'product',
            af_currency: 'INR',
            af_price: Number(s.prepaidPrice || s.price || 0)
        }, acc, headers).catch(() => { });
        simulateAppsFlyer('Buy Now Clicked', {
            product_id: prodIdNum,
            catalog_id: catIdNum,
            checkout_type: 'Buy Now'
        }, acc, headers).catch(() => { });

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
                        headers = buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', null);
                        if (activeShieldId) headers['shield-session-id'] = activeShieldId;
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
        headers = buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', null);
        if (activeShieldId) headers['shield-session-id'] = activeShieldId;

        // Analytics Stage 2: Product added to cart
        await sendMeeshoEvents([
            {
                eventName: 'product_added_to_cart',
                properties: {
                    product_id: prodIdNum,
                    catalog_id: catIdNum,
                    origin: 'buy_now',
                    supplier_id: supIdNum,
                    variation_id: -1,
                    uxcam_session_url: null,
                    new_deal_offer_shown: null
                }
            }
        ], headers, acc, 'IMMEDIATE');

        const extractCartSession = (d: any): string =>
            d?.cart_session || d?.result?.cart_session || d?.data?.cart_session || '';

        // 1b. Initial Cart Review (/api/9.0/cart) — MUST send cart_session: "" (empty string), not the cart/add session.
        //     Real Meesho app always sends "" here (confirmed in curls/cart2.txt).
        //     The backend uses the user_id to find the active buy_now cart and returns a fresh cart_session.
        try {
            const initRevRes = await axios.post('https://prod.meeshoapi.com/api/9.0/cart', {
                context: "review",
                identifier: "buy_now",
                cart_session: "",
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
            const nextCs = extractCartSession(initRevRes.data);
            if (nextCs) cartSession = nextCs;
            console.log('9.0/cart (review) cart_session received:', cartSession ? 'yes' : 'none');
        } catch (revInitErr: any) {
            console.log('Initial /api/9.0/cart (review) notice:', revInitErr.response?.status, revInitErr.response?.data || revInitErr.message);
        }

        // Real app (15:26:43, curls/ftch.txt): widget-groups/fetch after 9.0/cart (review)
        try {
            await axios.post('https://prod.meeshoapi.com/api/1.0/widget-groups/fetch', {
                screen_name: 'review',
                user_id: Number(acc.user_id)
            }, { headers, timeout: 5000 });
        } catch { }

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

        // 3a. Cart Location — Step 1: address_bottom_sheet_summary with cart_session: "" (matches curls/cartLoca.txt).
        //     Real app opens the address sheet BEFORE binding — sends empty session and address_id.
        currentStepName = 'POST /api/1.0/cart/location (address_bottom_sheet_summary)';
        try {
            const locSheetRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/location', {
                context: "address_bottom_sheet_summary",
                identifier: "buy_now",
                cart_session: "",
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
            }, { headers, timeout: 8000 });
            console.log('cart/location (sheet) status:', locSheetRes.data?.success);
        } catch (e: any) {
            console.log('Cart location (sheet) notice:', e.response?.status, e.response?.data || e.message);
        }

        await humanDelay(800, 1500);

        // 3b. Cart Location — Step 2: context=review with real cart_session (matches curls/cartloca2.txt).
        //     This is the actual address binding that locks the address into the checkout session.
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
        const locCs = extractCartSession(locRes.data);
        if (locCs) cartSession = locCs;

        // Now that address is bound, update headers to include real addressId in app-user-location
        headers = buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', s.addressId || null);
        if (activeShieldId) headers['shield-session-id'] = activeShieldId;

        await updateProgress('📍 Address applied');

        // Analytics Stage 3: Address form/selection confirmation
        await sendMeeshoEvents([
            {
                eventName: 'user_edits_address_field',
                properties: {
                    platform: 'Webview',
                    page: 'Address Form',
                    checkout_type: 'Buy Now',
                    webview_userid: String(acc.user_id),
                    form_mode: 'select',
                    is_v2: false,
                    address_field: 'Address Line 1',
                    fill_type: 'Saved',
                    is_validation_passed: true
                }
            }
        ], headers, acc, 'BATCH');

        // Human pause: simulating checkout summary -> payment screen transition
        await humanDelay(1600, 2800);

        // NOTE: 9.0/cart (payment_summary) is NOT in the real UPI intent flow — skipped intentionally.
        // Real app goes directly from cart/location → payments/user-details → bnpl → paymentinfo.
        let summaryTotal = Number(s.prepaidPrice || s.price || 0);

        // Analytics Stage 4: Review screen viewed
        const estPrice = Number(summaryTotal || s.prepaidPrice || s.price || 0);
        await sendMeeshoEvents([
            {
                eventName: 'review_screen_viewed',
                properties: {
                    total_product_price: estPrice,
                    delivery_fee: 0,
                    total_additional_fee: 0,
                    final_price: estPrice,
                    screen: 'review_order',
                    is_bmsm_combo_product: [false],
                    order_amount: estPrice,
                    self_pickup_module_shown: false,
                    review_variant: 'fomo_variant_1',
                    self_pickup_enabled: false,
                    product_ids: [prodIdNum],
                    selected_price_type_id: ['basic_return_price'],
                    default_address: `${s.addrCity || 'khalilabad'}, ${s.pin || '272175'}`,
                    variation_id: [varIdNum],
                    estimated_delivery_days: '12',
                    catalog_id: [catIdNum],
                    product_id: [prodIdNum],
                    supplier_id: [supIdNum],
                    total_suppliers_in_cart: 1,
                    cart_total_amount: estPrice,
                    total_products: 1,
                    cart_effective_total: estPrice
                }
            }
        ], headers, acc, 'BATCH');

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
            const udCs = extractCartSession(udRes.data);
            if (udCs) cartSession = udCs;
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
                timeout: 5000
            });
        } catch (offerErr: any) {
            // Timeout is normal — offers/list is best-effort, never blocks checkout
            if (!offerErr.code?.includes('TIMEOUT') && !offerErr.message?.includes('timeout')) {
                console.log('Offers list notice:', offerErr.response?.status, offerErr.response?.data || offerErr.message);
            }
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

        // 5a. Payment Info — FIRST call (matches real capture: payment_modes=["juspay"], no instrument)
        //     This tells Meesho's backend to open the Juspay payment block.
        currentStepName = 'POST /api/1.0/cart/paymentinfo';
        const paymentInfoPayload = {
            context: "payment_summary",
            identifier: "buy_now",
            cart_session: cartSession,
            dest_pin: null,
            address_id: null,
            customerAmount: null,
            payment_modes: ["juspay"],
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
        const payCs = extractCartSession(payRes.data);
        if (payCs) cartSession = payCs;

        // Calculate amount from first paymentinfo response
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

        // 5b. Payment Info — SECOND call (matches real capture: payment_modes=["online_v2"] + payment_instrument)
        //     Sent after Juspay SDK loads (~8-10s). Locks in UPI/MPS/JUSPAY_S2S as the payment method.
        //     The cart_session from THIS response is what goes into preorders.
        currentStepName = 'POST /api/1.0/cart/paymentinfo (confirm UPI)';
        // Run Juspay SDK asset simulation IN PARALLEL with the delay (matches real app traffic pattern)
        await Promise.all([
            humanDelay(7000, 10000),          // wait 7-10s like real Juspay SDK load
            simulateJuspaySDK(headers, acc),   // fire CDN GETs + godel/analytics ping concurrently
        ]);
        try {
            const payRes2 = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/paymentinfo', {
                context: "payment_summary",
                identifier: "buy_now",
                cart_session: cartSession,
                dest_pin: null,
                address_id: null,
                customerAmount: null,
                payment_modes: ["online_v2"],
                replaceable: false,
                item: null,
                payment_instrument: {
                    payment_method_type: "UPI",
                    payment_method: "UPI",
                    payment_aggregator: "MPS",
                    payment_provider: "JUSPAY_S2S",
                    processor_id: "internal_native",
                    payment_card_type: "",
                    payment_card_issuer: "",
                    txn_type: "UPI_PAY",
                    upi_app: "com.helper.upibridge",
                    card_type: null,
                    bank_code: null,
                    card_bin: null,
                    card_fingerprint: null,
                    payment_method_fingerprint: null,
                    issuing_card_bank: null
                },
                bank_offers: null,
                filter_products: null,
                is_self_pickup: null,
                self_pickup_address: null,
                is_emi: null,
                user_id: Number(acc.user_id)
            }, { headers: { ...headers, 'user-agent': 'okhttp/4.9.0' }, timeout: 10000 });
            const payCs2 = extractCartSession(payRes2.data);
            if (payCs2) cartSession = payCs2;
            // Update amount if the second paymentinfo refines it
            const pay2Result = payRes2.data?.result || {};
            const pay2Total = pay2Result.effective_total_with_ppd || pay2Result.effective_total || pay2Result.total;
            if (pay2Total) customerAmount = Number(pay2Total);
            console.log('✅ Second paymentinfo done. cart_session updated:', !!payCs2, 'amount:', customerAmount);
        } catch (pi2Err: any) {
            console.log('Second paymentinfo notice (non-fatal):', pi2Err.response?.status, pi2Err.response?.data || pi2Err.message);
        }

        // Analytics Stage 5: payment_method_selected (real app sends after Juspay SDK selects UPI)
        await sendMeeshoEvents([{
            eventName: 'payment_method_selected',
            properties: {
                payment_method: 'UPI',
                payment_aggregator: 'MPS',
                payment_provider: 'JUSPAY_S2S',
                upi_app: 'com.helper.upibridge',
                screen: 'payment_screen',
                checkout_type: 'Buy Now',
                product_ids: [prodIdNum],
                catalog_id: catIdNum,
                order_amount: customerAmount
            }
        }], headers, acc, 'IMMEDIATE');

        // 6. Preorder Submission — UPI intent via JUSPAY_S2S/MPS (exact match to real capture preorderreq.txt)
        // Shield session already ensured at the top of runCheckoutPipeline; just send PLACE_ORDER attributes
        if (activeShieldId) {
            await sendShieldAttributes(activeShieldId, 'PLACE_ORDER', acc.user_id, acc.identity);
        }

        // Analytics Stage 6: place_order_clicked (real app sends just before hitting preorders)
        await sendMeeshoEvents([{
            eventName: 'place_order_clicked',
            properties: {
                payment_method: 'UPI',
                payment_aggregator: 'MPS',
                order_amount: customerAmount,
                product_ids: [prodIdNum],
                catalog_id: catIdNum,
                variation_id: varIdNum,
                checkout_type: 'Buy Now',
                is_first_order: true
            }
        }], headers, acc, 'IMMEDIATE');

        currentStepName = 'POST /api/4.0/preorders';
        // Real capture (curls/gotpreorder.txt): okhttp/4.9.0 user-agent and non-null address_id in app-user-location.
        const preorderHeaders: Record<string, string> = {
            ...buildHeaders(acc, s.pin || '272175', s.addrCity || 'khalilabad', s.addressId || null),
            'user-agent': 'okhttp/4.9.0'
        };
        // Always carry the active shield-session-id into preorders (required: c5c4b64c... in real capture)
        if (activeShieldId) preorderHeaders['shield-session-id'] = activeShieldId;
        const preorderPayload = {
            payment_method_type: "UPI",
            identifier: "buy_now",
            payment_aggregator: "MPS",          // was "JUSPAY" — real capture uses "MPS"
            is_selling_to_customer: false,
            cart_session: cartSession,           // from second paymentinfo response
            vpa: null,
            address_id: Number(s.addressId),
            direct_wallet_token: null,
            customer_amount: Number(customerAmount),
            upi_package_name: "com.helper.upibridge",
            payment_flow_type: "intent",         // was "qr" — real capture uses "intent"
            sender_id: -1,
            card_token: null,
            payment_provider: "JUSPAY_S2S",      // was "JUSPAY" — real capture uses "JUSPAY_S2S"
            processor_id: "internal_native",     // was "in.juspay.hyperapi" — real capture uses "internal_native"
            payment_method: "UPI",
            enable_price_unbundling: true,
            user_id: Number(acc.user_id)
            // NOTE: payment_meta_data removed — NOT present in real capture
        };

        // Human pause: simulating user verifying final billing & tapping Pay/Submit
        await humanDelay(2200, 3800);

        const refreshCartForPreorder = async (): Promise<{ freshSession: string; freshAmount: number }> => {
            let freshSession = '';
            let freshAmount = customerAmount;
            try {
                console.log('🔄 Refreshing cart — 9.0/cart (review, cart_session: "")...');
                // Must use "" like initial call — backend finds active buy_now cart by user_id
                const revRes = await axios.post('https://prod.meeshoapi.com/api/9.0/cart', {
                    context: 'review',
                    identifier: 'buy_now',
                    cart_session: '',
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
                const revCs = extractCartSession(revRes.data);
                if (revCs) freshSession = revCs;
            } catch (e: any) {
                console.log('Cart refresh notice:', e.response?.status, e.response?.data || e.message);
                freshSession = cartSession; // fallback
            }
            // Re-bind address with fresh session (context=review)
            try {
                const locRefRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/location', {
                    context: 'review',
                    identifier: 'buy_now',
                    cart_session: freshSession,
                    dest_pin: s.pin || '272175',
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
                }, { headers, timeout: 8000 });
                const locCs = extractCartSession(locRefRes.data);
                if (locCs) freshSession = locCs;
            } catch (e: any) {
                console.log('Cart location (refresh) notice:', e.response?.status, e.response?.data || e.message);
            }
            try {
                const piRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/paymentinfo', {
                    context: 'payment_summary',
                    identifier: 'buy_now',
                    cart_session: freshSession,
                    dest_pin: null,
                    address_id: null,
                    customerAmount: null,
                    payment_modes: ['juspay'],
                    replaceable: null,
                    item: null,
                    payment_instrument: null,
                    bank_offers: null,
                    filter_products: null,
                    is_self_pickup: null,
                    self_pickup_address: null,
                    is_emi: null,
                    user_id: Number(acc.user_id)
                }, { headers, timeout: 8000 });
                const piCs = extractCartSession(piRes.data);
                if (piCs) freshSession = piCs;
                const piResult = piRes.data?.result || {};
                const piTotal = piResult.effective_total_with_ppd || piResult.effective_total || piResult.total;
                if (piTotal) freshAmount = Number(piTotal);
            } catch (e: any) {
                console.log('Paymentinfo refresh notice:', e.response?.status, e.response?.data || e.message);
            }
            return { freshSession, freshAmount };
        };

        const isReviewCartError = (data: any) => {
            const title = String(data?.error?.title || data?.title || '').toLowerCase();
            const msg = String(data?.error?.message || data?.message || '').toLowerCase();
            return title.includes('review') || msg.includes('review') || msg.includes('updated');
        };

        let orderRes: any = null;
        try {
            orderRes = await axios.post('https://prod.meeshoapi.com/api/4.0/preorders', preorderPayload, { headers: preorderHeaders });
            if (orderRes.data?.success === false) {
                console.log('⚠️ Preorder returned success:false. Full response:', JSON.stringify(orderRes.data).slice(0, 2000));
            }
        } catch (preErr: any) {
            const errMsg = JSON.stringify(preErr.response?.data || preErr.message);
            console.log('Preorder error:', errMsg);
            throw preErr;
        }

        if (orderRes.data?.success === false && isReviewCartError(orderRes.data)) {
            console.log('⚠️ Cart stale on preorders — refreshing cart_session and retrying...');
            await updateProgress('🔄 Cart updated by Meesho — retrying...');
            const { freshSession, freshAmount } = await refreshCartForPreorder();
            cartSession = freshSession;
            const retryPayload = {
                ...preorderPayload,
                cart_session: freshSession,
                customer_amount: freshAmount
            };
            await humanDelay(1500, 2500);
            try {
                orderRes = await axios.post('https://prod.meeshoapi.com/api/4.0/preorders', retryPayload, { headers: preorderHeaders });
                if (orderRes.data?.success === false) {
                    console.log('⚠️ Preorder RETRY success:false. Full response:', JSON.stringify(orderRes.data).slice(0, 2000));
                }
            } catch (retryErr: any) {
                const errMsg = JSON.stringify(retryErr.response?.data || retryErr.message);
                console.log('Preorder retry error:', errMsg);
                throw retryErr;
            }
        }

        if (orderRes.data?.success === false) {
            const err = orderRes.data?.error || {};
            throw new Error(`Meesho Preorder Error: ${err?.title || ''} - ${err?.message || JSON.stringify(err)}`);
        }

        // Real preorder response: { order_num, transaction_params: "{...}" }
        // pre_order_id lives inside transaction_params.payload.order_id (confirmed from preorderres.txt)
        const txParamsRaw = orderRes.data?.transaction_params || orderRes.data?.qr_transaction_params || '';
        let txParamsParsed: any = {};
        try { txParamsParsed = typeof txParamsRaw === 'string' ? JSON.parse(txParamsRaw) : (txParamsRaw || {}); } catch { }

        const preOrderId = orderRes.data?.pre_order_id ||
            orderRes.data?.data?.pre_order_id ||
            orderRes.data?.preorder_id ||
            orderRes.data?.data?.preorder_id ||
            orderRes.data?.id ||
            orderRes.data?.result?.id ||
            txParamsParsed?.payload?.order_id ||   // ← real capture: "358910464137478592"
            orderRes.data?.order_num ||             // ← final fallback to order_num
            -1;
        const orderNum = orderRes.data?.order_num || orderRes.data?.data?.order_num || orderRes.data?.order_id || 'OK';

        const { transactionId, intentUrl } = extractUpiPaymentParams(orderRes.data);
        if (!intentUrl) {
            console.error('❌ [Preorder] Missing UPI QR / intent URL in /api/4.0/preorders response:', JSON.stringify(orderRes.data).slice(0, 1500));
            throw new Error(`Meesho did not return a valid UPI QR / intent URL for Order #${orderNum}. Please check logs and try again.`);
        }

        await updateProgress('🧾 Order placed');

        // Post-preorder Shield telemetry (matching 15:27:07 in Screenshot 9: /device/v2/mobile first, then /device/v2/api/attributes)
        if (activeShieldId) {
            await generateShieldSession(acc.identity, activeShieldId, 'PLACE_ORDER');
            await sendShieldAttributes(activeShieldId, 'PLACE_ORDER', acc.user_id, acc.identity);
        }

        // AppsFlyer: af_initiated_checkout + Meesho events (fires immediately after preorder success)
        simulateAppsFlyer('af_initiated_checkout', {
            af_revenue: customerAmount,
            af_currency: 'INR',
            af_content_id: String(prodIdNum),
            af_content_type: 'product',
            order_id: String(orderNum),
            af_order_id: String(orderNum)
        }, acc, preorderHeaders).catch(() => { });
        sendMeeshoEvents([{
            eventName: 'checkout_initiated',
            properties: {
                order_num: String(orderNum),
                order_amount: customerAmount,
                payment_method: 'UPI',
                product_ids: [prodIdNum],
                catalog_id: catIdNum
            }
        }], preorderHeaders, acc, 'IMMEDIATE').catch(() => { });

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
            productId: s.productId,
            statusMsgId: statusMsg?.message_id,
            progressLines
        };
        activePayments.set(String(orderNum), sessInfo);
        savePendingPayment({
            orderNum: String(orderNum),
            transactionId: String(transactionId || ''),
            cartSession,
            userId: Number(acc.user_id),
            pin: s.pin || '272175',
            city: s.addrCity || 'khalilabad',
            addressId: s.addressId || null,
            chatId: ctx.chat?.id,
            customerAmount,
            preOrderId: preOrderId,
            productId: s.productId,
            statusMsgId: statusMsg?.message_id,
            createdAt: new Date().toISOString()
        });

        // Live Background Payment Status Checker — polls Meesho's preorder status endpoint
        // Real app uses: POST /api/1.0/preorders/payments/status (confirmed from screenshot 3)
        // Fallback: also try GET /api/v3/payments/{id}/status (Juspay direct)
        if (preOrderId && preOrderId !== -1) {
            const pollHeaders = { ...preorderHeaders, 'user-agent': 'okhttp/4.9.0' };
            let pollCount = 0;
            const maxPolls = 180; // 180 × 5s = 15 minutes
            const pollInterval = setInterval(async () => {
                pollCount++;
                if (pollCount > maxPolls || !activePayments.has(String(orderNum))) {
                    clearInterval(pollInterval);
                    if (pollCount > maxPolls) removePendingPayment(String(orderNum));
                    return;
                }
                try {
                    // Primary: Meesho's own preorder payment status endpoint (real app flow)
                    // NOTE: real capture (curls/status.tsx) does NOT send a 'status' field in the body
                    const statusRes = await axios.post(
                        'https://prod.meeshoapi.com/api/1.0/preorders/payments/status',
                        {
                            pre_order_id: preOrderId,
                            is_selling_to_customer: false,
                            order_num: orderNum,
                            retry_in_sec: 5,
                            cart_session: cartSession || '',
                            user_id: Number(acc.user_id)
                        },
                        { headers: pollHeaders, timeout: 8000 }
                    );
                    const pStatus = String(
                        statusRes.data?.payment_status ||
                        statusRes.data?.status ||
                        statusRes.data?.result?.status || ''
                    ).toUpperCase();
                    if (pStatus === 'SUCCESS' || pStatus === 'COMPLETED' || pStatus === 'CHARGED' || pStatus === 'PAID' || pStatus === 'ORDERED') {
                        clearInterval(pollInterval);
                        await handlePaymentSuccess(String(orderNum), sessInfo, ctx);
                    } else if (pStatus === 'FAILED' || pStatus === 'FAILURE') {
                        clearInterval(pollInterval);
                        activePayments.delete(String(orderNum));
                        removePendingPayment(String(orderNum));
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

        const deferFod = Boolean((ctx.scene.state as any)?.deferFod || ctx.scene.session.deferFod);
        ctx.scene.session.deferFod = deferFod;
        const waitMsg = await ctx.reply(`⏳ <i>Requesting OTP for +91 ${phone} via OTPLess${deferFod ? ' (FOD Deferred)' : ''}...</i>`, HTML);

        const res = await requestLoginOtp(phone, undefined, deferFod);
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

        const deferFod = Boolean((ctx.scene.state as any)?.deferFod || ctx.scene.session.deferFod);
        const waitMsg = await ctx.reply(deferFod ? '⏳ <i>Verifying OTP (preserving FOD for Order #2)...</i>' : '⏳ <i>Verifying OTP & activating First Order Discount on Meesho...</i>', HTML);

        const telegramUserId = ctx.from?.id;
        const verifyRes = await verifyLoginOtp(requestId, otp, device, telegramUserId, deferFod);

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

const cheapestPinWizard = new Scenes.WizardScene<BotCtx>(
    'CHEAPEST_PIN_WIZARD',
    async (ctx) => {
        await ctx.reply(
            '📍 <b>Cheapest Pincode Finder</b>\n\n' +
            'Send any Meesho product link or Product ID (and optionally extra pincodes after a space, e.g. <code>https://www.meesho.com/s/p/... 272175</code>).\n\n' +
            '<i>(Send /cancel anytime to go back)</i>',
            HTML
        );
        return ctx.wizard.next();
    },
    withCancelCheck(async (ctx) => {
        if (!ctx.message || !('text' in ctx.message)) return;
        const parts = ctx.message.text.trim().split(/\s+/);
        const productInput = parts[0] || '';
        const extraPins = parts.slice(1).filter(p => /^\d{6}$/.test(p));
        await ctx.scene.leave();
        await runCheapestPincodeLookup(ctx, productInput, extraPins);
    })
);

// ─── Telegraf Stage & Launch ──────────────────────────────────────────────────
const stage = new Scenes.Stage<BotCtx>([orderWizard, phoneLoginWizard, cheapestPinWizard]);
const telegramIpv4Agent = new https.Agent({ family: 4, keepAlive: true });
const bot = new Telegraf<BotCtx>(BOT_TOKEN, {
    telegram: { agent: telegramIpv4Agent }
});
bot.use(session());
bot.use(stage.middleware());

const MAIN_KEYBOARD = Markup.keyboard([
    ['🛒 Order', '📱 Phone Login'],
    ['➕ Add JSON', '🔥 Warmup COD'],
    ['👤 Accounts', '📦 My Orders'],
    ['📍 Cheapest Pin', '📤 Export Session']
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
        '• <b>➕ Add JSON</b> — Save & hydrate a Meesho session (preserves FOD for Order #2)\n' +
        '• <b>🔥 Warmup COD</b> — Place 1st dummy COD order (no FOD) so 2nd FOD order ships\n' +
        '• <b>📍 Cheapest Pin</b> — Find the cheapest delivery pincode across India for any product\n' +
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

bot.command('warmup_signup', async (ctx) => {
    await ctx.scene.enter('PHONE_LOGIN_WIZARD', { deferFod: true });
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
    await ctx.reply('📋 <b>Paste Session JSON or cURL:</b>\n\nPaste or upload the `.json` session file here (device + Shield attached automatically; FOD preserved for Order #2):', HTML);
});

async function runCheapestPincodeLookup(ctx: any, productInput: string, extraPins: string[] = []): Promise<void> {
    const isXoUnexpired = (xo?: string): boolean => {
        const jwt = unpackXo(xo || '')?.jwt;
        if (!jwt) return false;
        try {
            const payload = JSON.parse(Buffer.from(jwt.split('.')[1] || '', 'base64').toString('utf8'));
            return !payload.exp || (payload.exp * 1000 > Date.now() + 60_000);
        } catch {
            return false;
        }
    };

    const allUserAccs = await getAllAccounts(ctx.from?.id);
    const allGlobalAccs = allUserAccs.length > 0 ? allUserAccs : await getAllAccounts();
    let acc = await getActiveAccount(ctx.from?.id) || allGlobalAccs[0] || null;
    if (!acc || (!acc.xo && !acc.ox)) {
        await ctx.reply('❌ No account found in bot. Import a JSON (<b>➕ Add JSON</b>) or <code>/login</code> first to check live Meesho prices.', HTML);
        return;
    }

    const extraHubs: PincodeHub[] = extraPins.map(pin => ({
        city: `PIN ${pin}`,
        state: 'Custom',
        pin,
        lat: '26.8467',
        long: '80.9462'
    }));

    const statusMsg = await ctx.reply(
        `🔍 <b>Scanning 135+ Indian pincodes &amp; local sub-hubs...</b>\n📦 Input: <code>${H(productInput)}</code>`,
        HTML
    );
    const editStatus = async (html: string, extra?: any) => {
        try {
            await ctx.telegram.editMessageText(ctx.chat!.id, statusMsg.message_id, undefined, html, { ...HTML, ...(extra || {}) });
        } catch {
            await ctx.reply(html, { ...HTML, ...(extra || {}) });
        }
    };

    try {
        await ensureDeviceEnvironment(acc);
        const livePool = allGlobalAccs.filter((a: any) => a.xo && isXoUnexpired(a.xo)).slice(0, 8);
        if (livePool.length === 0) livePool.push(acc);

        const buildPool = () => livePool.map((a: any) => (pin: string, city: string) => buildHeaders(a, pin, city, null));

        let report;
        try {
            report = await findCheapestPincodes(productInput, buildPool(), extraHubs);
        } catch (err: any) {
            if (err?.response?.status === 401 && acc.ox) {
                const refreshed = await refreshXo(acc);
                if (refreshed) {
                    report = await findCheapestPincodes(
                        productInput,
                        (pin, city) => buildHeaders(acc, pin, city, null),
                        extraHubs
                    );
                } else {
                    throw err;
                }
            } else {
                throw err;
            }
        }

        if (!report.cheapest.length) {
            await editStatus(`⚠️ No serviceable pincode prices returned for <code>${H(productInput)}</code>.`);
            return;
        }

        const top = report.cheapest.slice(0, 10);
        const best = top[0]!;
        const maxQ = report.mostExpensive;
        const maxSavings = maxQ && maxQ.prepaidPrice > best.prepaidPrice
            ? maxQ.prepaidPrice - best.prepaidPrice
            : 0;
        const hasAnyFod = report.cheapest.some(q => q.fodDiscount > 0);
        const fodNote = hasAnyFod
            ? `\n🎁 <i>Prices shown are base regional prices (before FOD — extra First Order Discount applies on eligible accounts).</i>`
            : '';

        const lines = top.map((q, idx) => {
            const rank = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `${idx + 1}.`;
            const shipTag = q.shipping > 0 ? ` · 🚚 ₹${q.shipping} ship` : '';
            const zonalTag = q.zonalDiscount > 0 ? ` · Zonal -₹${q.zonalDiscount}` : '';
            const etaTag = q.deliveryDate ? ` · 📅 ${H(q.deliveryDate)}` : '';
            return (
                `${rank} <b>${H(q.city)}</b> (${H(q.state)}) — <code>${q.pin}</code>\n` +
                `    💳 UPI: <b>₹${q.prepaidPrice}</b> | 💵 COD: <b>₹${q.codPrice}</b>${shipTag}${zonalTag}${etaTag}`
            );
        }).join('\n');

        const msg =
            `📍 <b>Cheapest Pincodes Found!</b>\n\n` +
            `📦 <b>${H(report.productTitle)}</b> (ID: <code>${report.productId}</code>)` +
            (report.mrp ? ` · MRP <s>₹${report.mrp}</s>` : '') + `\n` +
            `🔎 Scanned ${report.totalChecked} Indian hubs (${report.serviceableCount} serviceable)\n\n` +
            `${lines}` +
            (maxSavings > 0 && maxQ
                ? `\n\n💰 <b>Max Savings:</b> ₹${maxSavings} cheaper in <b>${H(best.city)} (${best.pin})</b> than ${H(maxQ.city)} (${maxQ.pin}: ₹${maxQ.prepaidPrice})`
                : '') +
            fodNote;

        await editStatus(msg, {
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🔄 Scan Another Product', callback_data: 'start_cheapest_pin' }]
                ]
            }
        });
    } catch (e: any) {
        await editStatus(`❌ <b>Cheapest Pin Scan Failed:</b> ${H(e.message || 'Unknown error')}`);
    }
}

bot.command(['cheapest', 'pin'], async (ctx) => {
    const parts = (ctx.message?.text || '').trim().split(/\s+/).slice(1);
    const productInput = parts[0];
    if (!productInput) {
        await ctx.scene.enter('CHEAPEST_PIN_WIZARD');
        return;
    }
    const extraPins = parts.slice(1).filter(p => /^\d{6}$/.test(p));
    await runCheapestPincodeLookup(ctx, productInput, extraPins);
});

bot.hears(['📍 Cheapest Pin', 'Cheapest Pin'], async (ctx) => {
    await ctx.scene.enter('CHEAPEST_PIN_WIZARD');
});

bot.action('start_cheapest_pin', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.scene.enter('CHEAPEST_PIN_WIZARD');
});

bot.command('warmup', async (ctx) => {
    const rawText = (ctx.message?.text || '').trim();
    const parts = rawText.split(/\s+/).slice(1);
    const forceCod = parts[0]?.toLowerCase() === 'force';
    const customProduct = (forceCod ? parts[1] : parts[0]) || undefined;
    const acc = await getActiveAccount(ctx.from?.id);
    if (!acc) {
        await ctx.reply('❌ No active account selected. Import a JSON or use /accounts first.', HTML);
        return;
    }
    await runCodWarmupOrder(ctx, acc, customProduct, forceCod);
});

bot.hears(['🔥 Warmup COD', 'Warmup COD'], async (ctx) => {
    const acc = await getActiveAccount(ctx.from?.id);
    if (!acc) {
        await ctx.reply('❌ No active account selected. Import a JSON or use /accounts first.', HTML);
        return;
    }
    await runCodWarmupOrder(ctx, acc);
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

bot.action(/^warmup_cod:(\d+)$/, async (ctx) => {
    const uid = Number(ctx.match[1]);
    await ctx.answerCbQuery('Starting non-FOD COD warmup...');
    const acc = await findAccount(uid, ctx.from?.id);
    if (!acc) {
        await ctx.reply('❌ Account not found.', HTML);
        return;
    }
    await switchActiveAccount(uid, ctx.from?.id);
    await runCodWarmupOrder(ctx, acc);
});

bot.action(/^warmup_force:(\d+):([a-zA-Z0-9_-]+)$/, async (ctx) => {
    const uid = Number(ctx.match[1]);
    const prodId = String(ctx.match[2] || '539322581');
    await ctx.answerCbQuery('Placing forced COD warmup...');
    const acc = await findAccount(uid, ctx.from?.id);
    if (!acc) {
        await ctx.reply('❌ Account not found.', HTML);
        return;
    }
    await runCodWarmupOrder(ctx, acc, prodId, true);
});

bot.action(/^check_warmup:(\d+):([a-zA-Z0-9_-]+)$/, async (ctx) => {
    const uid = Number(ctx.match[1]);
    const orderNum = String(ctx.match[2] || '');
    await ctx.answerCbQuery('Checking warmup order on Meesho...');
    const acc = await findAccount(uid, ctx.from?.id);
    if (!acc) {
        await ctx.reply('❌ Account not found.', HTML);
        return;
    }
    try {
        let h = buildHeaders(acc);
        let res: any;
        try {
            res = await axios.post(
                'https://prod.meeshoapi.com/api/3.0/user/orders',
                { limit: 10, cursor: null, query: null, filters: { sub_order_status: [0], sub_order_created: null }, user_id: Number(acc.user_id || acc.userId) },
                { headers: h, timeout: 8000 }
            );
        } catch (err: any) {
            if (err.response?.status === 401 && acc.ox) {
                const refreshed = await refreshXo(acc);
                if (refreshed) {
                    h = buildHeaders(acc);
                    res = await axios.post(
                        'https://prod.meeshoapi.com/api/3.0/user/orders',
                        { limit: 10, cursor: null, query: null, filters: { sub_order_status: [0], sub_order_created: null }, user_id: Number(acc.user_id || acc.userId) },
                        { headers: h, timeout: 8000 }
                    );
                } else {
                    throw err;
                }
            } else {
                throw err;
            }
        }
        const list = Array.isArray(res.data?.sub_order_list) ? res.data.sub_order_list : [];
        const match = list.find((o: any) => String(o.order_num) === orderNum) || list[0];
        const statusTitle = match?.status?.title?.text || match?.sub_order_status || 'Unknown';
        const subText = match?.status?.sub_title?.text || '';
        const isCancelled = /cancel/i.test(String(statusTitle)) || /cancel/i.test(String(match?.sub_order_status || ''));
        const liveFod = await checkLiveFodPromo(h);

        if (isCancelled || liveFod.active) {
            if (isCancelled) updateOrderStatus(orderNum, 'WARMUP_CANCELLED_READY');
            const fodLine = liveFod.active
                ? `🎁 <b>Live FOD:</b> ✅ Active (${H(liveFod.text)}) — ready for Order #2 immediately!`
                : `🎉 Account is now ready for Order #2 with First Order Discount!`;
            await ctx.reply(
                `${isCancelled ? '✅' : '🎁'} <b>Warmup Order #${H(orderNum)}</b>\n` +
                `📊 <b>Status:</b> ${H(statusTitle)}${subText ? ` (${H(subText)})` : ''}\n` +
                `${fodLine}`,
                {
                    ...HTML,
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '🎁 Activate FOD & Export JSON', callback_data: `activate_fod_export:${uid}` }],
                            [{ text: '🛒 Place Order #2 (FOD UPI)', callback_data: `sel_acc:${uid}` }]
                        ]
                    }
                }
            );
        } else {
            await ctx.reply(
                `⏳ <b>Warmup Order #${H(orderNum)} Status:</b> ${H(statusTitle)}${subText ? ` — ${H(subText)}` : ''}\n\n` +
                `FOD was not detected on probe product yet. Wait or try <b>🎁 Activate FOD &amp; Export JSON</b>.`,
                HTML
            );
        }
    } catch (e: any) {
        await ctx.reply(`⚠️ Could not check warmup order: ${H(e.message || 'Unknown error')}`, HTML);
    }
});

bot.action(/^activate_fod_export:(\d+)$/, async (ctx) => {
    const uid = Number(ctx.match[1]);
    await ctx.answerCbQuery('Activating FOD & exporting session...');
    const acc = await findAccount(uid, ctx.from?.id);
    if (!acc) {
        await ctx.reply('❌ Account not found.', HTML);
        return;
    }
    await ensureDeviceEnvironment(acc);
    const { offerText, maxVal } = await activateFodForAccount(acc);
    await saveAccount(acc, ctx.from?.id);
    const phoneClean = String(acc.phone || acc.mobile || acc.userId).replace(/^\++/, '');
    const label = offerText ? `Warmup Ready · ${offerText} (Max ₹${maxVal})` : `Warmup Ready · Account +${phoneClean}`;
    await sendExportedSession(ctx, acc, label);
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

/**
 * Ensures any account object has a complete, consistent Android device identity and
 * registered Shield session, preserving any fields already present.
 */
async function ensureDeviceEnvironment(acc: any): Promise<any> {
    const unpacked = acc.xo ? unpackXo(acc.xo) : null;
    const uid = Number(acc.user_id || acc.userId || unpacked?.userId || 0);
    if (uid) {
        acc.user_id = uid;
        acc.userId = uid;
    }

    const existingId = (acc.identity && typeof acc.identity === 'object') ? acc.identity : {};
    const dev = generateDeviceSession();
    // Preserve any existing fields (gaid, model, etc.) while filling ALL missing device fields,
    // and keep instance_id strictly anchored to the xo JWT claim when present.
    const instId = unpacked?.instanceId || existingId.instance_id || acc.instance_id || acc.instanceId || dev.instanceId;
    const gaid = existingId.gaid || acc.gaid || dev.gaid;
    const appSessId = existingId.app_session_id || acc.app_session_id || acc.appSessionId || dev.appSessionId;

    acc.identity = {
        ...dev.identity,
        ...existingId,
        instance_id: instId,
        gaid,
        app_session_id: appSessId
    };
    acc.instance_id = instId;
    acc.instanceId = instId;
    acc.gaid = gaid;
    acc.app_session_id = appSessId;
    acc.appSessionId = appSessId;

    let shieldId = acc.shield_session_id || acc.shieldSessionId || acc.identity?.shield_session_id || '';
    if (!shieldId) {
        shieldId = await generateShieldSession(acc.identity);
        if (shieldId && uid) {
            await sendShieldAttributes(shieldId, 'Login', uid, acc.identity).catch(() => false);
        }
    }
    if (shieldId) {
        acc.shield_session_id = shieldId;
        acc.shieldSessionId = shieldId;
        acc.identity.shield_session_id = shieldId;
    }

    return acc;
}

/**
 * Calls POST /api/1.0/fod-personalisation (okhttp/4.9.0) to activate/fetch FOD for an account.
 */
async function activateFodForAccount(acc: any): Promise<{ offerText?: string; maxVal?: number }> {
    const uid = Number(acc.user_id || acc.userId || 0);
    if (!acc?.xo || !uid) return {};
    try {
        const h = buildHeaders(acc);
        const fodRes = await axios.post('https://prod.meeshoapi.com/api/1.0/fod-personalisation', {
            offer_bucket: '',
            from_language_modal: false,
            installer_package: 'com.android.vending',
            user_id: uid
        }, { headers: { ...h, 'user-agent': 'okhttp/4.9.0' }, timeout: 6000 });
        const offer = fodRes.data?.surgical_first_order_discount_v3?.offer;
        if (offer?.offer_text) {
            const maxVal = Number(offer.max_offer_value || 75);
            acc.bound_offer = { text: offer.offer_text, max_value: maxVal };
            acc.bucket_text = `${offer.offer_text} (Max ₹${maxVal} OFF)`;
            return { offerText: offer.offer_text, maxVal };
        }
    } catch { }
    return {};
}

/**
 * Checks a Meesho cart/paymentinfo/preorder payload for First Order Discount (CART_DISCOUNT).
 */
function extractFirstOrderDiscount(data: any): { hasFod: boolean; amount: number; label: string } {
    const breakups = [
        ...(Array.isArray(data?.price_break_up) ? data.price_break_up : []),
        ...(Array.isArray(data?.result?.price_break_up) ? data.result.price_break_up : [])
    ];
    for (const block of breakups) {
        const details = Array.isArray(block?.details) ? block.details : [block];
        for (const item of details) {
            const t = String(item?.type || '').toUpperCase();
            const dn = String(item?.display_name || '');
            if (t === 'CART_DISCOUNT' || /first\s*order/i.test(dn)) {
                return {
                    hasFod: true,
                    amount: Math.abs(Number(item?.value || 0)),
                    label: dn || 'First Order Discount'
                };
            }
        }
    }
    return { hasFod: false, amount: 0, label: '' };
}

const WARMUP_DUMMY_ADDRESSES = [
    { city: 'Mumbai', state: 'Maharashtra', pin: '400074', line1: 'Sector 4, Kurla East', line2: 'Near Station Road' },
    { city: 'Pune', state: 'Maharashtra', pin: '411014', line1: 'Flat 12, Viman Nagar', line2: 'Near Datta Mandir' },
    { city: 'Ahmedabad', state: 'Gujarat', pin: '380015', line1: 'B-24, Satellite Road', line2: 'Near Jodhpur Cross' },
    { city: 'Jaipur', state: 'Rajasthan', pin: '302019', line1: 'Plot 18, Shyam Nagar', line2: 'Near Metro Pillar 42' },
    { city: 'Surat', state: 'Gujarat', pin: '395007', line1: '204, Vesu Canal Road', line2: 'Near Someshwar Enclave' }
];

function buildDummyWarmupAddress(): { name: string; mobile: string; city: string; state: string; pin: string; line1: string; line2: string } {
    const tpl = WARMUP_DUMMY_ADDRESSES[Math.floor(Math.random() * WARMUP_DUMMY_ADDRESSES.length)] ?? WARMUP_DUMMY_ADDRESSES[0]!;
    const firstNames = ['Rahul', 'Suresh', 'Amit', 'Vikas', 'Rohan', 'Deepak', 'Karan', 'Manish'];
    const lastNames = ['Sharma', 'Patel', 'Verma', 'Gupta', 'Yadav', 'Joshi', 'Mehta', 'Nair'];
    const name = `${firstNames[Math.floor(Math.random() * firstNames.length)]} ${lastNames[Math.floor(Math.random() * lastNames.length)]}`;
    const mobile = `${['6', '7', '8', '9'][Math.floor(Math.random() * 4)]}${Math.floor(100000000 + Math.random() * 899999999)}`;
    return { name, mobile, ...tpl };
}

/**
 * Checks whether First Order Discount is currently active on an account via 3.0/product/dynamic (android).
 */
async function checkLiveFodPromo(headers: Record<string, string>): Promise<{ active: boolean; amount: number; text: string }> {
    try {
        const res = await axios.get(
            'https://prod.meeshoapi.com/api/3.0/product/dynamic?id=359489349&context=main&origin=main',
            {
                headers: { ...headers, 'app-client-id': 'android', 'x-wishlist-aggregation-required': 'false' },
                timeout: 7000
            }
        );
        const offers = res.data?.product?.suppliers?.[0]?.promo_offers;
        if (Array.isArray(offers)) {
            const fod = offers.find((o: any) => o.type === 'CART_VALUE' || /first order/i.test(String(o.name || o.discount_text || '')));
            if (fod) {
                return {
                    active: true,
                    amount: Number(fod.amount || 0),
                    text: String(fod.discount_text || fod.name || `₹${fod.amount || ''} OFF`)
                };
            }
        }
    } catch { }
    return { active: false, amount: 0, text: '' };
}

/**
 * Places dummy Order #1 via app-client-id: 'web' starting after 1.0/cart/add (which requires 'android'),
 * suppressing First Order Discount even on already-FOD-primed accounts so Order #2 keeps full FOD.
 */
async function placeWebCodWarmupOrder(
    acc: any,
    headers: Record<string, string>,
    activeShieldId: string,
    opts: {
        customProductInput?: string | undefined;
        forceCod?: boolean;
        telegramUserId?: number | undefined;
        onStatus?: (msg: string) => Promise<void>;
    } = {}
): Promise<{
    placed: boolean;
    blockedByFod?: boolean;
    orderNum?: string;
    codTotal: number;
    prodDetails: any;
    dummyAddr: { name: string; mobile: string; city: string; state: string; pin: string; line1: string; line2: string };
    addrId?: number;
    detectedFod: { hasFod: boolean; label: string; amount: number };
    liveFod: { active: boolean; amount: number; text: string };
}> {
    const dummyAddr = buildDummyWarmupAddress();
    const prodCandidates = opts.customProductInput ? [opts.customProductInput] : ['203299328', '359489349', '539322581', '498232781', '457088730'];
    let prodDetails: any = null;
    for (const cand of prodCandidates) {
        try {
            const det = await resolveProduct(cand, headers);
            if (det?.productId && det?.supplierId) {
                prodDetails = det;
                break;
            }
        } catch { }
    }
    if (!prodDetails) {
        throw new Error('Could not resolve a valid product for COD warmup.');
    }

    if (opts.onStatus) {
        await opts.onStatus(`📦 Product: ${H(prodDetails.productTitle)}\n📍 Adding dummy COD address...`);
    }

    // Create dummy COD address (android headers)
    const addrRes = await axios.post(
        'https://prod.meeshoapi.com/api/2.0/addresses?context=cart&cart_identifier=buy_now',
        {
            alternative_mobile: null,
            pin: dummyAddr.pin,
            address_type: 'Home',
            city: dummyAddr.city,
            name: dummyAddr.name,
            address_line_1: dummyAddr.line1,
            address_line_2: dummyAddr.line2,
            mobile: dummyAddr.mobile,
            state: dummyAddr.state,
            id: 0,
            landmark: '',
            country_id: 1,
            user_id: Number(acc.user_id)
        },
        { headers, timeout: 8000 }
    );
    const addrId = addrRes.data?.id || addrRes.data?.address?.id || addrRes.data?.data?.id;
    if (!addrId) throw new Error('Dummy COD address creation returned no ID');

    // Add to cart MUST use app-client-id: 'android' (sending 'web' to cart/add causes 401)
    let cartSession = '';
    for (const pType of ['basic_return_price', 'premium_return_price', 'all_return_price', null]) {
        const cartPayload: any = {
            context: 'pdp',
            identifier: 'buy_now',
            cart_session: null,
            replaceable: false,
            items: [{
                identifier: 'buy_now',
                product_id: Number(prodDetails.productId),
                supplier_id: Number(prodDetails.supplierId),
                variation_id: Number(prodDetails.variationId || 167),
                variation: prodDetails.variation || 'Free Size',
                quantity: 1,
                selected_price_type_id: pType,
                client_metadata: null
            }],
            address_id: null,
            user_id: Number(acc.user_id)
        };
        if (!pType) delete cartPayload.items[0].selected_price_type_id;
        try {
            const cRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/add', cartPayload, { headers, timeout: 8000 });
            const cs = cRes.data?.cart_session || cRes.data?.data?.cart_session;
            if (cRes.data?.success !== false && cs) {
                cartSession = cs;
                break;
            }
        } catch { }
    }
    if (!cartSession) throw new Error('Warmup cart/add failed for product ' + prodDetails.productId);

    await humanDelay(1000, 1600);

    // Switch to 'app-client-id': 'web' for review, location, paymentinfo, preorders & order to bypass FOD
    const webHeaders: Record<string, string> = { ...headers, 'app-client-id': 'web' };

    const revRes = await axios.post('https://prod.meeshoapi.com/api/9.0/cart', {
        context: 'review',
        identifier: 'buy_now',
        cart_session: '',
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
    }, { headers: webHeaders, timeout: 8000 });
    if (revRes.data?.cart_session || revRes.data?.result?.cart_session) {
        cartSession = revRes.data.cart_session || revRes.data.result.cart_session;
    }
    const revFod = extractFirstOrderDiscount(revRes.data);

    await axios.post('https://prod.meeshoapi.com/api/1.0/cart/location', {
        context: 'address_bottom_sheet_summary',
        identifier: 'buy_now',
        cart_session: '',
        dest_pin: dummyAddr.pin,
        address_id: Number(addrId),
        customerAmount: null, payment_modes: null, replaceable: null, item: null,
        payment_instrument: null, bank_offers: null, filter_products: null,
        is_self_pickup: null, self_pickup_address: null, is_emi: null,
        user_id: Number(acc.user_id)
    }, { headers: webHeaders, timeout: 8000 }).catch(() => { });

    await humanDelay(500, 900);

    const locRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/location', {
        context: 'review',
        identifier: 'buy_now',
        cart_session: cartSession,
        dest_pin: dummyAddr.pin,
        address_id: Number(addrId),
        customerAmount: null, payment_modes: null, replaceable: null, item: null,
        payment_instrument: null, bank_offers: null, filter_products: null,
        is_self_pickup: null, self_pickup_address: null, is_emi: null,
        user_id: Number(acc.user_id)
    }, { headers: webHeaders, timeout: 8000 });
    if (locRes.data?.cart_session || locRes.data?.result?.cart_session) {
        cartSession = locRes.data.cart_session || locRes.data.result.cart_session;
    }

    const codHeaders: Record<string, string> = {
        ...buildHeaders(acc, dummyAddr.pin, dummyAddr.city, Number(addrId)),
        ...(activeShieldId ? { 'shield-session-id': activeShieldId } : {}),
        'app-client-id': 'web'
    };

    const codPiRes = await axios.post('https://prod.meeshoapi.com/api/1.0/cart/paymentinfo', {
        context: 'payment_summary',
        identifier: 'buy_now',
        cart_session: cartSession,
        dest_pin: null,
        address_id: null,
        customerAmount: null,
        payment_modes: ['cod'],
        replaceable: false,
        item: null,
        payment_instrument: null,
        bank_offers: null,
        filter_products: null,
        is_self_pickup: null,
        self_pickup_address: null,
        is_emi: null,
        user_id: Number(acc.user_id)
    }, { headers: codHeaders, timeout: 8000 });
    if (codPiRes.data?.cart_session || codPiRes.data?.result?.cart_session) {
        cartSession = codPiRes.data.cart_session || codPiRes.data.result.cart_session;
    }

    const piFod = extractFirstOrderDiscount(codPiRes.data);
    const codTotal = Number(
        codPiRes.data?.result?.effective_total ||
        codPiRes.data?.result?.total ||
        revRes.data?.result?.effective_total ||
        prodDetails.price || 150
    );
    const detectedFod = piFod.hasFod ? piFod : revFod;

    if (detectedFod.hasFod && !opts.forceCod) {
        return {
            placed: false,
            blockedByFod: true,
            codTotal,
            prodDetails,
            dummyAddr,
            addrId: Number(addrId),
            detectedFod,
            liveFod: { active: true, amount: detectedFod.amount, text: detectedFod.label }
        };
    }

    if (activeShieldId) {
        await sendShieldAttributes(activeShieldId, 'PLACE_ORDER', acc.user_id, acc.identity);
    }
    await humanDelay(1000, 1800);

    const codPreRes = await axios.post('https://prod.meeshoapi.com/api/4.0/preorders', {
        payment_method_type: 'COD',
        identifier: 'buy_now',
        payment_aggregator: null,
        is_selling_to_customer: false,
        cart_session: cartSession,
        vpa: null,
        address_id: Number(addrId),
        direct_wallet_token: null,
        customer_amount: codTotal,
        upi_package_name: null,
        payment_flow_type: null,
        sender_id: -1,
        card_token: null,
        payment_provider: null,
        processor_id: null,
        payment_method: 'COD',
        enable_price_unbundling: true,
        user_id: Number(acc.user_id)
    }, { headers: codHeaders, timeout: 10000 });

    if (codPreRes.data?.success === false) {
        const err = codPreRes.data?.error || {};
        throw new Error(`COD Preorder Error: ${err.title || ''} ${err.message || JSON.stringify(err)}`);
    }

    const orderNum = String(codPreRes.data?.order_num || codPreRes.data?.data?.order_num || '');
    if (!orderNum) throw new Error('No order_num returned from COD preorders');

    if (activeShieldId) {
        await generateShieldSession(acc.identity, activeShieldId, 'PLACE_ORDER');
        await sendShieldAttributes(activeShieldId, 'PLACE_ORDER', acc.user_id, acc.identity);
    }

    const cronetHeaders = { ...codHeaders, 'user-agent': 'Cronet', 'priority': 'u=1, i' };
    await axios.post('https://prod.meeshoapi.com/api/3.0/order', {
        pre_order_id: -1,
        is_selling_to_customer: false,
        order_num: orderNum,
        retry_in_sec: 0,
        cart_session: cartSession,
        user_id: Number(acc.user_id)
    }, { headers: cronetHeaders, timeout: 10000 }).catch(() => { });

    Promise.allSettled([
        axios.get('https://prod.meeshoapi.com/api/1.0/cart/minview', { headers: cronetHeaders, timeout: 5000 }),
        axios.post('https://prod.meeshoapi.com/api/3.0/user/orders',
            { limit: 10, cursor: null, query: null, filters: { sub_order_status: [0], sub_order_created: null }, user_id: Number(acc.user_id) },
            { headers: cronetHeaders, timeout: 5000 }
        )
    ]).catch(() => { });

    saveOrder({
        orderNum,
        subOrderNum: `${orderNum}_1`,
        juspayOrderId: '',
        amount: codTotal,
        productId: prodDetails.productId,
        productTitle: prodDetails.productTitle,
        addressId: addrId,
        recipientName: dummyAddr.name,
        phone: dummyAddr.mobile,
        date: new Date().toISOString(),
        telegramUserId: opts.telegramUserId,
        status: 'WARMUP_COD_PLACED',
        accountPhone: acc.phone || acc.mobile || '',
        accountUserId: acc.user_id,
        cartSession,
        preOrderId: -1
    });

    const liveFod = await checkLiveFodPromo(headers);
    return {
        placed: true,
        orderNum,
        codTotal,
        prodDetails,
        dummyAddr,
        addrId: Number(addrId),
        detectedFod,
        liveFod
    };
}

/**
 * Places a 1st dummy COD order WITHOUT First Order Discount via Web Client bypass,
 * preserving FOD immediately for Order #2 without waiting for cancellation.
 */
async function runCodWarmupOrder(
    ctx: any,
    acc: any,
    customProductInput?: string,
    forceCod = false
): Promise<void> {
    if (!acc || (!acc.xo && !acc.ox)) {
        await ctx.reply('❌ Account has no valid session token.', HTML);
        return;
    }

    acc.user_id = Number(acc.user_id || acc.userId);
    acc.userId = acc.user_id;
    const accMasked = String(acc.phone || acc.mobile || acc.user_id).replace(/^\++/, '').slice(-6);

    const statusMsg = await ctx.reply(
        `🔥 <b>Starting Warmup COD Order #1 (No FOD)</b>\n👤 Account · ${H(accMasked)}\n⏳ Preparing device & checking existing orders...`,
        HTML
    );

    const updateWarmup = async (line: string) => {
        try {
            await ctx.telegram.editMessageText(ctx.chat!.id, statusMsg.message_id, undefined, line, HTML);
        } catch { }
    };

    try {
        await ensureDeviceEnvironment(acc);
        try { await saveAccount(acc, ctx.from?.id); } catch { }

        let headers = buildHeaders(acc, '302019', 'Jaipur', null);
        const activeShieldId = acc.shield_session_id || acc.shieldSessionId || headers['shield-session-id'] || '';
        if (activeShieldId) headers['shield-session-id'] = activeShieldId;

        // 1. Check existing orders first via 3.0/user/orders
        try {
            const ordCheck = await axios.post(
                'https://prod.meeshoapi.com/api/3.0/user/orders',
                { limit: 10, cursor: null, query: null, filters: { sub_order_status: [0], sub_order_created: null }, user_id: Number(acc.user_id) },
                { headers, timeout: 8000 }
            );
            const existing = Array.isArray(ordCheck.data?.sub_order_list) ? ordCheck.data.sub_order_list : [];
            if (existing.length > 0 && !forceCod) {
                const first = existing[0];
                const existingOrderNum = String(first?.order_num || '');
                const stText = String(first?.status?.title?.text || first?.sub_order_status || 'Unknown');
                const isAlreadyCancelled = /cancel/i.test(stText) || /cancel/i.test(String(first?.sub_order_status || ''));
                const liveFod = await checkLiveFodPromo(headers);
                await updateWarmup(
                    `ℹ️ <b>Account · ${H(accMasked)} already has ${existing.length} order(s)</b>\n\n` +
                    `• Latest: #<code>${H(existingOrderNum)}</code> — <b>${H(stText)}</b>\n` +
                    (liveFod.active
                        ? `🎁 <b>Live FOD:</b> ✅ Active (${H(liveFod.text)}) — ready for Order #2 right now!`
                        : isAlreadyCancelled
                            ? `✅ Order #1 is cancelled — tap <b>🎁 Activate FOD &amp; Export JSON</b> or <b>🛒 Place Order #2</b>!`
                            : `⚠️ FOD was not detected on probe product yet. Tap <b>🔄 Check Warmup Status</b> or force a new COD warmup.`)
                );
                const actionRows = (isAlreadyCancelled || liveFod.active)
                    ? [
                        [{ text: '🛒 Place Order #2 (FOD UPI)', callback_data: `sel_acc:${acc.user_id}` }],
                        [{ text: '🎁 Activate FOD & Export JSON', callback_data: `activate_fod_export:${acc.user_id}` }],
                        [{ text: '⚡ Force New COD Warmup Anyway', callback_data: `warmup_force:${acc.user_id}:203299328` }]
                    ]
                    : [
                        [{ text: '🔄 Check Warmup Status', callback_data: `check_warmup:${acc.user_id}:${existingOrderNum}` }],
                        [{ text: '🎁 Activate FOD & Export JSON', callback_data: `activate_fod_export:${acc.user_id}` }],
                        [{ text: '⚡ Force New COD Warmup Anyway', callback_data: `warmup_force:${acc.user_id}:203299328` }]
                    ];
                await ctx.reply('Choose next action:', {
                    ...HTML,
                    reply_markup: { inline_keyboard: actionRows }
                });
                return;
            }
        } catch (ordErr: any) {
            if (ordErr.response?.status === 401 && acc.ox) {
                const refreshed = await refreshXo(acc);
                if (refreshed) {
                    headers = buildHeaders(acc, '302019', 'Jaipur', null);
                    if (activeShieldId) headers['shield-session-id'] = activeShieldId;
                }
            }
        }

        const result = await placeWebCodWarmupOrder(acc, headers, activeShieldId, {
            customProductInput,
            forceCod,
            telegramUserId: ctx.from?.id,
            onStatus: async (msg) => updateWarmup(`🔥 <b>Warmup COD Order #1</b>\n👤 Account · ${H(accMasked)}\n${msg}`)
        });

        if (!result.placed) {
            await updateWarmup(
                `⚠️ <b>FOD Guard Triggered — Warmup Stopped Before Order!</b>\n\n` +
                `Meesho still applied <b>${H(result.detectedFod.label)} (-₹${result.detectedFod.amount})</b> to this product (<code>${result.prodDetails.productId}</code>).\n\n` +
                `• Send <code>/warmup &lt;product_url&gt;</code> to try another product, OR tap below to place COD anyway:`
            );
            await ctx.reply('Choose an option:', {
                ...HTML,
                reply_markup: {
                    inline_keyboard: [
                        [{ text: `⚡ Place COD Anyway (₹${result.codTotal})`, callback_data: `warmup_force:${acc.user_id}:${result.prodDetails.productId}` }],
                        [{ text: '❌ Cancel', callback_data: 'cancel_acc_select' }]
                    ]
                }
            });
            return;
        }

        const fodSummary = result.detectedFod.hasFod
            ? `⚠️ Forced (${H(result.detectedFod.label)}: -₹${result.detectedFod.amount})`
            : '✅ Not Applied (Web Client Bypass)';
        const liveFodSummary = result.liveFod.active
            ? `✅ Active (${H(result.liveFod.text)}) — Ready Now!`
            : 'ℹ️ Check with 🎁 Activate FOD or 🔄 Check Status';

        await updateWarmup(
            `🔥 <b>Warmup COD Order #1 Placed!</b>\n\n` +
            `🧾 <b>Order:</b> <code>${H(result.orderNum || '')}</code>\n` +
            `📦 <b>Product:</b> ${H(result.prodDetails.productTitle)}\n` +
            `💵 <b>Cash COD:</b> ₹${result.codTotal}\n` +
            `📍 <b>Dummy Addr:</b> ${H(result.dummyAddr.name)}, ${H(result.dummyAddr.city)} ${result.dummyAddr.pin}\n` +
            `🎁 <b>FOD on Order #1:</b> ${fodSummary}\n` +
            `🚀 <b>Order #2 FOD Status:</b> ${liveFodSummary}\n\n` +
            `✅ Tap <b>🛒 Place Order #2 (FOD UPI)</b> immediately — no cancellation wait required!`
        );

        await ctx.reply('Warmup actions:', {
            ...HTML,
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🛒 Place Order #2 (FOD UPI)', callback_data: `sel_acc:${acc.user_id}` }],
                    [{ text: '🎁 Activate FOD & Export JSON', callback_data: `activate_fod_export:${acc.user_id}` }],
                    [{ text: '🔄 Check Warmup Status', callback_data: `check_warmup:${acc.user_id}:${result.orderNum}` }]
                ]
            }
        });
    } catch (err: any) {
        const msg = err.response?.data ? JSON.stringify(err.response.data).slice(0, 600) : err.message;
        await updateWarmup(`❌ <b>Warmup COD Failed:</b>\n<pre>${H(msg)}</pre>`);
    }
}

/**
 * Hydrates an imported JSON/cURL session (ox refresh + device identity + Shield).
 * Intentionally defers fod-personalisation so FOD stays un-activated if user runs COD Warmup first.
 */
async function hydrateImportedSession(parsed: any): Promise<any> {
    if (parsed.ox) {
        await refreshXo(parsed);
    }

    await ensureDeviceEnvironment(parsed);
    return parsed;
}

async function handleSessionImport(ctx: any, rawInput: string): Promise<boolean> {
    const parsed = parseSessionInput(rawInput);
    if (!parsed || (!parsed.xo && !parsed.ox && !parsed.user_id && !parsed.userId)) {
        await ctx.reply('❌ <b>Invalid Session Format:</b> Could not parse account credentials. Please ensure it contains `xo` or `user_id`.', HTML);
        return false;
    }

    await ctx.reply('⏳ <i>Hydrating device environment, Shield session & preserving FOD for Order #2...</i>', HTML);
    await hydrateImportedSession(parsed);
    const telegramUserId = ctx.from?.id;
    const saved = await saveAccount(parsed, telegramUserId);
    const phoneClean = String(saved.phone || saved.mobile || saved.userId).replace(/^\++/, '');
    const offerText = saved.bucketText || (saved.boundOffer?.text ? `${saved.boundOffer.text} on 1st order` : '');
    const devLabel = saved.identity?.make && saved.identity?.model ? `${saved.identity.make} ${saved.identity.model}` : 'Android';
    await ctx.reply(
        `🎉 <b>Account Imported & Environment Attached!</b>\n\n` +
        `📱 <b>Phone:</b> <code>+${H(phoneClean)}</code>\n` +
        `🆔 <b>User ID:</b> <code>${saved.userId}</code>\n` +
        `📲 <b>Device:</b> ${H(devLabel)}\n` +
        `🛡️ <b>Shield:</b> ${saved.shieldSessionId ? `<code>${H(String(saved.shieldSessionId).slice(0, 12))}...</code>` : 'Ready'}\n` +
        `🏷️ <b>Status:</b> ⚪ 0x (FOD Unprimed / Ready)\n` +
        (offerText ? `🎁 <b>Offer:</b> <b>${H(offerText)}</b>\n\n` : '\n') +
        `• Tap <b>🔥 Warmup (1st COD No-FOD)</b> to place dummy Order #1 without FOD\n` +
        `• Or tap <b>🛒 Order Now (FOD)</b> directly`,
        {
            ...HTML,
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🔥 Warmup (1st COD No-FOD)', callback_data: `warmup_cod:${saved.userId}` }],
                    [
                        { text: '🛒 Order Now (FOD)', callback_data: `sel_acc:${saved.userId}` },
                        { text: '📤 Export Session', callback_data: `export_acc:${saved.userId}` }
                    ]
                ]
            }
        }
    );
    return true;
}

// Global .json / .txt document session importer
bot.on('document', async (ctx, next) => {
    const doc = ctx.message?.document;
    const fileName = (doc?.file_name || '').toLowerCase();
    if (!doc || (!fileName.endsWith('.json') && !fileName.endsWith('.txt') && doc.mime_type !== 'application/json')) {
        return next();
    }
    if (doc.file_size && doc.file_size > 512 * 1024) {
        await ctx.reply('❌ Session file is too large (max 512 KB).', HTML);
        return;
    }
    try {
        const link = await ctx.telegram.getFileLink(doc.file_id);
        const res = await axios.get(link.href, { responseType: 'text', transformResponse: [(d) => d], timeout: 10000 });
        await handleSessionImport(ctx, String(res.data || ''));
    } catch (e: any) {
        await ctx.reply(`❌ Could not read session file: ${H(e.message || 'Unknown error')}`, HTML);
    }
});

// Global session listener (allows pasting session JSON anytime without /order)
bot.on('text', async (ctx, next) => {
    const rawText = ctx.message.text || '';
    const text = rawText
        .replace(/[\u00A0\u1680\u2000-\u200B\u2028\u2029\u202F\u205F\u3000\uFEFF]/g, ' ')
        .replace(/[“”]/g, '"')
        .trim();

    if (!text.startsWith('/') && (text.startsWith('{') || text.startsWith('[') || text.includes('curl') || text.includes('-H \'xo:') || text.includes('"xo"') || text.includes('"user_id"'))) {
        await handleSessionImport(ctx, text);
        return;
    }
    return next();
});

bot.action(/^check_payment:(.+)$/, async (ctx) => {
    const orderNum = String((ctx.match as RegExpMatchArray)?.[1] || '');
    if (!orderNum) return;

    // Try in-memory session first; fall back to pending_payments.json + account lookup
    let sess = activePayments.get(orderNum);
    if (!sess) {
        // Try to reconstruct session from pending_payments.json
        const pending = loadPendingPayments();
        const rec = pending.find(p => String(p.orderNum) === orderNum);
        if (rec) {
            const accounts = await getAllAccounts(ctx.from?.id);
            const acc = accounts.find((a: any) => Number(a.user_id || a.userId) === Number(rec.userId));
            if (acc) {
                const recHeaders = buildHeaders(acc, rec.pin || '272175', rec.city || 'khalilabad', rec.addressId || null);
                sess = {
                    orderNum: rec.orderNum,
                    transactionId: rec.transactionId,
                    cartSession: rec.cartSession,
                    userId: Number(rec.userId),
                    headers: recHeaders,
                    customerAmount: rec.customerAmount,
                    ...(rec.chatId !== undefined ? { chatId: rec.chatId } : {}),
                    ...(rec.preOrderId !== undefined ? { preOrderId: rec.preOrderId } : {}),
                    ...(rec.productId !== undefined ? { productId: rec.productId } : {}),
                    ...(rec.statusMsgId !== undefined ? { statusMsgId: rec.statusMsgId } : {})
                };
            }
        }
    }

    if (!sess) {
        await ctx.answerCbQuery('Session expired or order already confirmed.');
        await ctx.reply(`ℹ️ <b>Order #${orderNum}</b>: Session expired or already confirmed. Check your Meesho app for order status.`, HTML);
        return;
    }

    await ctx.answerCbQuery('Checking payment status with Meesho...');
    try {
        // Use Meesho's preorder status endpoint (same as background poller)
        // NOTE: real capture (curls/status.tsx) does NOT include a 'status' field in the request body
        const statusRes = await axios.post(
            'https://prod.meeshoapi.com/api/1.0/preorders/payments/status',
            {
                pre_order_id: sess.preOrderId ?? -1,
                is_selling_to_customer: false,
                order_num: orderNum,
                retry_in_sec: 5,
                cart_session: sess.cartSession || '',
                user_id: Number(sess.userId)
            },
            { headers: { ...sess.headers, 'user-agent': 'okhttp/4.9.0' }, timeout: 8000 }
        );
        const pStatus = String(
            statusRes.data?.payment_status ||
            statusRes.data?.status ||
            statusRes.data?.result?.status || ''
        ).toUpperCase();

        if (pStatus === 'SUCCESS' || pStatus === 'COMPLETED' || pStatus === 'CHARGED' || pStatus === 'PAID' || pStatus === 'ORDERED') {
            await handlePaymentSuccess(orderNum, sess, ctx);
        } else if (pStatus === 'FAILED' || pStatus === 'FAILURE') {
            if (sess.pollInterval) clearInterval(sess.pollInterval);
            activePayments.delete(orderNum);
            removePendingPayment(orderNum);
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

async function recoverPendingPayments() {
    const pending = loadPendingPayments();
    if (!pending.length) return;
    const accounts = await getAllAccounts();
    for (const rec of pending) {
        const ageMs = Date.now() - new Date(rec.createdAt).getTime();
        if (isNaN(ageMs) || ageMs > 30 * 60 * 1000) {
            removePendingPayment(rec.orderNum);
            continue;
        }
        const acc = accounts.find((a: any) => Number(a.user_id || a.userId) === Number(rec.userId));
        if (!acc) continue;
        try {
            const recHeaders = buildHeaders(acc, rec.pin || '272175', rec.city || 'khalilabad', rec.addressId || null);
            const statusRes = await axios.post(
                'https://prod.meeshoapi.com/api/1.0/preorders/payments/status',
                {
                    pre_order_id: rec.preOrderId ?? -1,
                    is_selling_to_customer: false,
                    order_num: rec.orderNum,
                    retry_in_sec: 5,
                    cart_session: rec.cartSession || '',
                    user_id: Number(rec.userId)
                },
                { headers: { ...recHeaders, 'user-agent': 'okhttp/4.9.0' }, timeout: 8000 }
            );
            const pStatus = String(
                statusRes.data?.payment_status ||
                statusRes.data?.status ||
                statusRes.data?.result?.status || ''
            ).toUpperCase();
            if (pStatus === 'ORDERED' || pStatus === 'SUCCESS' || pStatus === 'COMPLETED' || pStatus === 'CHARGED' || pStatus === 'PAID') {
                const sess: ActivePaymentSession = {
                    orderNum: rec.orderNum,
                    transactionId: rec.transactionId,
                    cartSession: rec.cartSession,
                    userId: Number(rec.userId),
                    headers: recHeaders,
                    customerAmount: rec.customerAmount,
                    ...(rec.chatId !== undefined ? { chatId: rec.chatId } : {}),
                    ...(rec.preOrderId !== undefined ? { preOrderId: rec.preOrderId } : {}),
                    ...(rec.productId !== undefined ? { productId: rec.productId } : {}),
                    ...(rec.statusMsgId !== undefined ? { statusMsgId: rec.statusMsgId } : {})
                };
                const ctxOrTelegram = {
                    reply: (msg: string, extra?: any) => rec.chatId
                        ? bot.telegram.sendMessage(rec.chatId, msg, extra)
                        : Promise.resolve(),
                    telegram: bot.telegram,
                    chat: rec.chatId ? { id: rec.chatId } : undefined
                };
                await handlePaymentSuccess(rec.orderNum, sess, ctxOrTelegram);
            } else if (pStatus === 'FAILED' || pStatus === 'FAILURE') {
                removePendingPayment(rec.orderNum);
                updateOrderStatus(rec.orderNum, 'PAYMENT_FAILED');
            }
        } catch (e: any) {
            console.log(`[StartupRecovery] Pending payment ${rec.orderNum} check notice:`, e.message);
        }
    }
}

// Bind HTTP health-check server immediately so Render/Koyeb Web Services detect open PORT
const PORT = Number(process.env.PORT || 5000);
const healthServer = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/health' || req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'afridXmeesho', uptime: Math.round(process.uptime()) }));
        return;
    }
    res.writeHead(404);
    res.end('Not Found');
});
healthServer.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Health server listening on 0.0.0.0:${PORT}`);
});

bot.catch((err: any) => {
    console.error('⚠️ Telegraf runtime error:', err?.message || err);
});

bot.launch()
    .then(() => {
        console.log('🤖 Meesho Bot is up and running!');
        recoverPendingPayments().catch(() => { });
    })
    .catch((err: any) => {
        console.error('❌ Telegram bot launch error:', err?.message || err);
    });

process.once('SIGINT', () => {
    healthServer.close();
    bot.stop('SIGINT');
});
process.once('SIGTERM', () => {
    healthServer.close();
    bot.stop('SIGTERM');
});