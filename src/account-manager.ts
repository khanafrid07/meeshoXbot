import fs from 'fs';
import { createHash, randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { AccountModel } from './models/Account.js';

const FALLBACK_FILE = 'src/accounts_store.json';

export interface StoredAccount {
    _id?: string;
    telegramUserId?: number | undefined;
    phone: string;
    mobile?: string | undefined;
    userId: number;
    user_id: number;
    name?: string | undefined;
    xo: string;
    ox?: string | undefined;
    authorization?: string | undefined;
    instanceId?: string | undefined;
    instance_id?: string | undefined;
    appSessionId?: string | undefined;
    app_session_id?: string | undefined;
    gaid?: string | undefined;
    shieldSessionId?: string | undefined;
    shield_session_id?: string | undefined;
    identity?: any;
    uToken?: string | undefined;
    u_token?: string | undefined;
    boundOffer?: any;
    bucketText?: string | undefined;
    orderCount?: number | undefined;
    isActive: boolean;
    lastUsedAt?: string | Date | undefined;
}

export function isMongoConnected(): boolean {
    return mongoose.connection.readyState === 1;
}

export interface UnpackedXo {
    token: string;
    jwt: string;
    instanceId: string;
    userId: number | null;
}

export function unpackXo(xo: string): UnpackedXo | null {
    if (!xo || typeof xo !== 'string') return null;
    try {
        const parts = xo.split('.');
        if (parts.length >= 2 && parts[1]) {
            const body = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
            let instanceId = '';
            let userId: number | null = null;
            if (body.jwt) {
                const jwtParts = body.jwt.split('.');
                if (jwtParts.length >= 2 && jwtParts[1]) {
                    const jwtPayload = JSON.parse(Buffer.from(jwtParts[1], 'base64').toString('utf8'));
                    instanceId = jwtPayload['https://meesho.com/instance_id'] || '';
                    if (jwtPayload['https://meesho.com/user_id']) {
                        userId = Number(jwtPayload['https://meesho.com/user_id']);
                    }
                }
            }
            return {
                token: body.xo || '',
                jwt: body.jwt || '',
                instanceId,
                userId
            };
        }
    } catch { }
    return null;
}

export function normalizeAccount(d: any): StoredAccount {
    const unpacked = d.xo ? unpackXo(d.xo) : null;
    const uid = Number(d.user_id || d.userId || unpacked?.userId || 0);
    const rawPh = String(d.phone || d.mobile || uid).replace(/^\++/, '+');
    const cleanMob = rawPh.replace(/^\+91|^91|\+/, '');
    const clean10Source = String(d.mobile || d.phone || '').replace(/\D/g, '');
    const clean10 = clean10Source.length >= 10 ? clean10Source.slice(-10) : '';
    const instId = unpacked?.instanceId || d.instance_id || d.instanceId || '';
    const sessId = d.app_session_id || d.appSessionId || '';
    const shieldId = d.shield_session_id || d.shieldSessionId || d.identity?.shield_session_id || '';
    const gaid = d.gaid || d.identity?.gaid || '';
    // Always rebuild u-token as base64("+91" + 10 digits) when phone/mobile is valid, avoiding stale 10-digit tokens
    const uTok = clean10 ? Buffer.from(`+91${clean10}`).toString('base64') : (d.u_token || d.uToken || '');
    const effectiveAuth = d.authorization || '32c4d8137cn9eb493a1921f203173080';
    const boundOffer = d.bound_offer || d.boundOffer || undefined;
    const bucketText = d.bucket_text || d.bucketText || (boundOffer?.text ? `${boundOffer.text} on 1st order` : undefined);

    return {
        ...d,
        _id: d._id ? String(d._id) : undefined,
        phone: rawPh,
        mobile: cleanMob,
        userId: uid,
        user_id: uid,
        authorization: effectiveAuth,
        instanceId: instId,
        instance_id: instId,
        appSessionId: sessId,
        app_session_id: sessId,
        gaid,
        shieldSessionId: shieldId,
        shield_session_id: shieldId,
        identity: d.identity || undefined,
        uToken: uTok,
        u_token: uTok,
        boundOffer,
        bucketText,
        orderCount: Number(d.orderCount || d.order_count || 0),
        name: d.name || rawPh,
        isActive: !!d.isActive,
        lastUsedAt: d.lastUsedAt || new Date()
    };
}

// Local File Helpers (Fallback when Mongo is offline or connecting)
function loadLocalAccounts(): StoredAccount[] {
    let modified = false;
    let list: StoredAccount[] = [];
    try {
        if (fs.existsSync(FALLBACK_FILE)) {
            const raw = fs.readFileSync(FALLBACK_FILE, 'utf8');
            const arr = JSON.parse(raw) || [];
            list = arr.map((item: any) => {
                const norm = normalizeAccount(item);
                if (
                    item.authorization === '32c4d8137cn9eb493a1921f203173080' ||
                    item.instanceId !== norm.instanceId ||
                    item.uToken !== norm.uToken ||
                    item.u_token !== norm.u_token
                ) {
                    modified = true;
                }
                return norm;
            });
            if (modified) {
                saveLocalAccounts(list);
            }
            return list;
        }
    } catch { }
    // If active session exists, import it as first account
    try {
        if (fs.existsSync('src/session_active.json')) {
            const act = JSON.parse(fs.readFileSync('src/session_active.json', 'utf8'));
            if (act?.xo && (act?.user_id || act?.userId)) {
                const acc = normalizeAccount({
                    phone: act.phone || act.mobile || String(act.user_id || act.userId),
                    mobile: act.mobile || act.phone || '',
                    userId: Number(act.user_id || act.userId),
                    user_id: Number(act.user_id || act.userId),
                    name: `+${String(act.phone || act.mobile || act.user_id || act.userId).replace(/^\++/, '')}`,
                    xo: act.xo,
                    ox: act.ox || '',
                    authorization: act.authorization,
                    instanceId: act.instance_id || act.instanceId || '',
                    appSessionId: act.app_session_id || act.appSessionId || '',
                    gaid: act.gaid || '',
                    uToken: act.u_token || act.uToken || '',
                    identity: act.identity || undefined,
                    isActive: true,
                    lastUsedAt: new Date()
                });
                saveLocalAccounts([acc]);
                return [acc];
            }
        }
    } catch { }
    return [];
}

function saveLocalAccounts(accounts: StoredAccount[]) {
    try {
        fs.writeFileSync(FALLBACK_FILE, JSON.stringify(accounts, null, 2));
    } catch (e: any) {
        console.error('Failed to write local accounts:', e.message);
    }
}

/**
 * Get all accounts for a specific Telegram user (or all if not filtered).
 */
export async function getAllAccounts(telegramUserId?: number): Promise<StoredAccount[]> {
    if (isMongoConnected()) {
        try {
            const query: any = {};
            if (telegramUserId) {
                query.$or = [
                    { telegramUserId },
                    { telegramUserId: null },
                    { telegramUserId: { $exists: false } }
                ];
            }
            const docs = await AccountModel.find(query).sort({ lastUsedAt: -1 }).lean();
            if (docs.length > 0) {
                return docs.map(normalizeAccount);
            }
        } catch (err: any) {
            console.error('Mongo getAllAccounts error, falling back to local file:', err.message);
        }
    }

    const locals = loadLocalAccounts();
    if (telegramUserId) {
        return locals.filter(a => !a.telegramUserId || a.telegramUserId === telegramUserId);
    }
    return locals;
}

/**
 * Get the currently active account.
 */
export async function getActiveAccount(telegramUserId?: number): Promise<StoredAccount | null> {
    const list = await getAllAccounts(telegramUserId);
    if (!list.length) return null;
    return list.find(a => a.isActive) || list[0] || null;
}

/**
 * Save or update an account from parsed session info.
 */
export async function saveAccount(accData: any, telegramUserId?: number): Promise<StoredAccount> {
    const effectiveTelegramUserId = telegramUserId || accData.telegramUserId;
    const unpacked = accData.xo ? unpackXo(accData.xo) : null;
    const userId = Number(accData.user_id || accData.userId || unpacked?.userId || 0);
    const rawPhone = String(accData.phone || accData.mobile || userId).replace(/^\++/, '+');
    const cleanMobile = rawPhone.replace(/^\+91|^91|\+/, '');
    const instId = unpacked?.instanceId || accData.instance_id || accData.instanceId || '';
    const effectiveAuth = accData.authorization || '32c4d8137cn9eb493a1921f203173080';

    const accountObj: StoredAccount = normalizeAccount({
        telegramUserId: effectiveTelegramUserId,
        phone: rawPhone,
        mobile: cleanMobile,
        userId,
        user_id: userId,
        name: accData.name || rawPhone,
        xo: accData.xo,
        ox: accData.ox || '',
        authorization: effectiveAuth,
        instanceId: instId,
        instance_id: instId,
        appSessionId: accData.app_session_id || accData.appSessionId || '',
        app_session_id: accData.app_session_id || accData.appSessionId || '',
        gaid: accData.gaid || accData.identity?.gaid || '',
        shieldSessionId: accData.shield_session_id || accData.shieldSessionId || accData.identity?.shield_session_id || '',
        shield_session_id: accData.shield_session_id || accData.shieldSessionId || accData.identity?.shield_session_id || '',
        identity: accData.identity || undefined,
        uToken: accData.u_token || accData.uToken || '',
        u_token: accData.u_token || accData.uToken || '',
        boundOffer: accData.bound_offer || accData.boundOffer,
        bucketText: accData.bucket_text || accData.bucketText || (accData.bound_offer?.text ? `${accData.bound_offer.text} on 1st order` : undefined),
        isActive: true,
        lastUsedAt: new Date()
    });

    if (isMongoConnected()) {
        try {
            // Deactivate all others for this user first
            if (telegramUserId) {
                await AccountModel.updateMany({ telegramUserId }, { isActive: false });
            }
            const saved = await AccountModel.findOneAndUpdate(
                { userId, ...(telegramUserId ? { telegramUserId } : {}) },
                { $set: accountObj },
                { upsert: true, returnDocument: 'after' }
            ).lean();
            // Also keep local sync
            const locals = loadLocalAccounts().filter(a => a.userId !== userId);
            locals.forEach(a => a.isActive = false);
            locals.unshift(accountObj);
            saveLocalAccounts(locals);
            // Save active to session_active.json for backward compatibility
            try {
                fs.writeFileSync('src/session_active.json', JSON.stringify(accountObj, null, 2));
            } catch { }
            return normalizeAccount(saved);
        } catch (err: any) {
            console.error('Mongo saveAccount error:', err.message);
        }
    }

    // Local file fallback
    const locals = loadLocalAccounts().filter(a => a.userId !== userId);
    locals.forEach(a => a.isActive = false);
    locals.unshift(accountObj);
    saveLocalAccounts(locals);
    try {
        fs.writeFileSync('src/session_active.json', JSON.stringify(accountObj, null, 2));
    } catch { }
    return accountObj;
}

/**
 * Switch active account by userId.
 */
export async function switchActiveAccount(userId: number, telegramUserId?: number): Promise<StoredAccount | null> {
    if (isMongoConnected()) {
        try {
            if (telegramUserId) {
                await AccountModel.updateMany({ telegramUserId }, { isActive: false });
            } else {
                await AccountModel.updateMany({}, { isActive: false });
            }
            const updated = await AccountModel.findOneAndUpdate(
                { userId },
                { isActive: true, lastUsedAt: new Date() },
                { returnDocument: 'after' }
            ).lean();
            if (updated) {
                const norm = normalizeAccount(updated);
                try {
                    fs.writeFileSync('src/session_active.json', JSON.stringify(norm, null, 2));
                } catch { }
                return norm;
            }
        } catch (err: any) {
            console.error('Mongo switchActiveAccount error:', err.message);
        }
    }

    const locals = loadLocalAccounts();
    let found: StoredAccount | null = null;
    for (const a of locals) {
        if (a.userId === userId) {
            a.isActive = true;
            a.lastUsedAt = new Date();
            found = a;
        } else {
            a.isActive = false;
        }
    }
    saveLocalAccounts(locals);
    if (found) {
        const norm = normalizeAccount(found);
        try {
            fs.writeFileSync('src/session_active.json', JSON.stringify(norm, null, 2));
        } catch { }
        return norm;
    }
    return null;
}

/**
 * Delete an account by userId.
 */
export async function deleteAccount(userId: number, telegramUserId?: number): Promise<boolean> {
    if (isMongoConnected()) {
        try {
            await AccountModel.deleteOne({ userId, ...(telegramUserId ? { telegramUserId } : {}) });
        } catch (err: any) {
            console.error('Mongo deleteAccount error:', err.message);
        }
    }
    const locals = loadLocalAccounts().filter(a => a.userId !== userId);
    if (locals.length > 0 && !locals.some(a => a.isActive)) {
        const first = locals[0];
        if (first) first.isActive = true;
    }
    saveLocalAccounts(locals);
    return true;
}

/**
 * Increment the successful order count for an account.
 */
export async function incrementAccountOrderCount(userId: number): Promise<void> {
    if (isMongoConnected()) {
        try {
            await AccountModel.updateOne({ userId }, { $inc: { orderCount: 1 } });
        } catch (err: any) {
            console.error('Mongo incrementAccountOrderCount error:', err.message);
        }
    }
    const locals = loadLocalAccounts();
    for (const a of locals) {
        if (a.userId === userId) {
            a.orderCount = (a.orderCount || 0) + 1;
        }
    }
    saveLocalAccounts(locals);
    try {
        if (fs.existsSync('src/session_active.json')) {
            const raw = fs.readFileSync('src/session_active.json', 'utf8');
            const data = JSON.parse(raw);
            if (Number(data.user_id || data.userId) === userId) {
                data.orderCount = (data.orderCount || 0) + 1;
                fs.writeFileSync('src/session_active.json', JSON.stringify(data, null, 2));
            }
        }
    } catch { }
}

/**
 * Decrement the order count for an account when an order is cancelled.
 */
export async function decrementAccountOrderCount(userId: number): Promise<void> {
    if (isMongoConnected()) {
        try {
            await AccountModel.updateOne({ userId, orderCount: { $gt: 0 } }, { $inc: { orderCount: -1 } });
        } catch (err: any) {
            console.error('Mongo decrementAccountOrderCount error:', err.message);
        }
    }
    const locals = loadLocalAccounts();
    for (const a of locals) {
        if (a.userId === userId && (a.orderCount || 0) > 0) {
            a.orderCount = (a.orderCount || 0) - 1;
        }
    }
    saveLocalAccounts(locals);
    try {
        if (fs.existsSync('src/session_active.json')) {
            const raw = fs.readFileSync('src/session_active.json', 'utf8');
            const data = JSON.parse(raw);
            if (Number(data.user_id || data.userId) === userId && (data.orderCount || 0) > 0) {
                data.orderCount = (data.orderCount || 0) - 1;
                fs.writeFileSync('src/session_active.json', JSON.stringify(data, null, 2));
            }
        }
    } catch { }
}

/**
 * Find an account by user ID, phone, or mobile number.
 */
export async function findAccount(queryKey: string | number, telegramUserId?: number): Promise<StoredAccount | null> {
    const list = await getAllAccounts(telegramUserId);
    const keyStr = String(queryKey).replace(/\D/g, '');
    const numKey = Number(queryKey);
    return list.find(a =>
        (numKey > 0 && (a.userId === numKey || a.user_id === numKey)) ||
        (keyStr && (String(a.phone).replace(/\D/g, '').endsWith(keyStr) || String(a.mobile || '').endsWith(keyStr)))
    ) || null;
}

/**
 * Format account session into the standard Meesho Auth JSON format.
 */
export function formatSessionForExport(acc: StoredAccount | any): any {
    const rawPhone = String(acc.phone || acc.mobile || '').replace(/^\++/, '+');
    const cleanMobile = rawPhone.replace(/\D/g, '').slice(-10);
    const userId = Number(acc.user_id || acc.userId || 0);
    const instId = acc.instance_id || acc.instanceId || acc.identity?.instance_id || '';
    const gaid = acc.gaid || acc.identity?.gaid || '';

    // If identity exists, ensure fields are complete
    let identity = acc.identity;
    if (!identity) {
        identity = {
            instance_id: instId,
            gaid: gaid,
            android_id: acc.identity?.android_id || createHash('md5').update(`android_${userId}`).digest('hex').slice(0, 16),
            media_id: acc.identity?.media_id || createHash('sha256').update(`media_${userId}`).digest('hex'),
            app_session_id: acc.app_session_id || acc.appSessionId || randomUUID(),
            make: "Vivo",
            model: "Y28 5G",
            build: "UP1A.231005.007",
            android: "14",
            dalvik_ua: "Dalvik/2.1.0 (Linux; U; Android 14; Y28 5G Build/UP1A.231005.007) otplesssdk",
            connection_type: "MOBILE",
            carrier: "Airtel",
            screen_width: 1080,
            screen_height: 2388,
            screen_dpi: 400,
            fcm_token: acc.identity?.fcm_token || acc.fcm_token || "",
            xff: acc.identity?.xff || "49.36.16.40",
            anon_xo: acc.identity?.anon_xo || "",
            _referral_done: true,
            gender: "Male",
            age_group: "0-18"
        };
    }

    return {
        mobile: cleanMobile,
        user_id: userId,
        phone: rawPhone.startsWith('+') ? rawPhone : `+91${cleanMobile}`,
        xo: acc.xo || '',
        ox: acc.ox || '',
        instance_id: instId,
        gaid: gaid,
        shield_session_id: acc.shield_session_id || acc.shieldSessionId || '',
        identity
    };
}
