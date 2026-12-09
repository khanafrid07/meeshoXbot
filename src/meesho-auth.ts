import crypto from 'crypto';
import axios from 'axios';
import HttpsProxyAgentPkg from 'https-proxy-agent';
import { saveAccount, type StoredAccount } from './account-manager.js';
import { generateShieldSession, sendShieldAttributes } from './shield.js';

const HttpsProxyAgent = (HttpsProxyAgentPkg as any).HttpsProxyAgent || HttpsProxyAgentPkg;

const PROXY_URL = process.env.PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
if (PROXY_URL) {
    try {
        const masked = PROXY_URL.replace(/:\/\/[^:]+:[^@]+@/, '://***:***@');
        console.log(`🌐 [Auth] Proxy active: Routing Meesho requests via ${masked}`);
        const agent = new HttpsProxyAgent(PROXY_URL);
        axios.defaults.httpsAgent = agent;
        axios.defaults.proxy = false;
    } catch (e: any) {
        console.error('⚠️ [Auth] Failed to configure ProxyAgent:', e.message);
    }
}

export function generateIndianMobileIp(): string {
    const carrier = Math.random();
    if (carrier < 0.45) {
        // Jio Mobile IP range (49.36.0.0/14, 49.37.0.0/16, 49.44.0.0/16)
        const sub = Math.random() < 0.6 ? 36 : 37;
        return `49.${sub}.${Math.floor(Math.random() * 240) + 10}.${Math.floor(Math.random() * 250) + 2}`;
    } else if (carrier < 0.8) {
        // Airtel Mobile IP range (27.63.0.0/16, 106.210.0.0/16)
        const is27 = Math.random() < 0.5;
        return is27
            ? `27.63.${Math.floor(Math.random() * 240) + 10}.${Math.floor(Math.random() * 250) + 2}`
            : `106.210.${Math.floor(Math.random() * 240) + 10}.${Math.floor(Math.random() * 250) + 2}`;
    } else {
        // Vi (Vodafone Idea) Mobile IP range (152.58.0.0/16)
        return `152.58.${Math.floor(Math.random() * 240) + 10}.${Math.floor(Math.random() * 250) + 2}`;
    }
}

// Meesho Embedded Public RSA Key for SMS login OTP encryption
const MEESHO_RSA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAslmrLKGRzVnAtii3o89y
I33FXZoRfBJV89PaCTp9Mxu7FgAaAOtaOnB2xWGG2a6Rz6zRzKPilRdAsm5oBW8m
m8Uzvt7mbf7c7pjfBrjNdnKji/9/zM3fpjh364/GwG3OpyYngD49i09ySljA7Elh
97Pp+QJH2z25Xv2eRSHJPizgQ8TE1bJkP9fd9JcfpGFyeEJX1bUIbgRlfED2TpJK
GeaEfZ9no5+i/rgCaIRO9t86UqgeVJyCyJLnUkrU/ARPj9q/AijJV9kvyPT137UQ
LO+Cl6nZYOglqGcPnRbGiW6WM7imkSxR2XBn6N4ojf49nJOwnN826hkdH5JaPJ1p
AQIDAQAB
-----END PUBLIC KEY-----`;

// Verified master anonymous composite XO token and identifiers pre-qualified for Bucket 120 / 170 (Upto ₹120 - ₹170 OFF)
export const DEFAULT_ANONYMOUS_XO = 'eyJ0eXBlIjoiY29tcG9zaXRlIn0=.eyJqd3QiOiJleUpoYkdjaU9pSklVekkxTmlJc0ltaDBkSEJ6T2k4dmJXVmxjMmh2TG1OdmJTOXBjMjlmWTI5MWJuUnllVjlqYjJSbElqb2lTVTRpTENKb2RIUndjem92TDIxbFpYTm9ieTVqYjIwdmRtVnljMmx2YmlJNklqRWlMQ0owZVhBaU9pSktWMVFpZlEuZXlKbGVIQWlPakU1TlRNek5qZzFPVFlzSW1oMGRIQnpPaTh2YldWbGMyaHZMbU52YlM5aGJtOXVlVzF2ZFhOZmRYTmxjbDlwWkNJNklqTmhNRGxrTURSaUxURmxPRGN0TkRrME1DMWhORFEyTFRFMVpXSTNZVEJtTnpabE1pSXNJbWgwZEhCek9pOHZiV1ZsYzJodkxtTnZiUzlwYm5OMFlXNWpaVjlwWkNJNklqWXlPR0l6TlRJd1pXRXpOVFJrTlRJNVlUUTFZakJqWldSak5XUTFNRFJoSWl3aWFXRjBJam94TnprMU5qZzROVGsyZlEuaTlMT0MwaFVMY2dzaHdVZkZjdGtkeWZ0SWlEZkhsUlMwV0JpQ0ptWTd4RSIsInhvIjoiIn0=';
export const PRIMED_INSTANCE_ID = '628b3520ea354d529a45b0cedc5d504a';
export const PRIMED_GAID = '';

export interface DeviceSession {
    instanceId: string;
    appSessionId: string;
    authorization: string;
    shieldSessionId: string;
    gaid: string;
    countryIso: string;
    appVersion: string;
    appVersionCode: string;
    appSdkVersion: string;
    appClientId: string;
    anonymousXo?: string;
    identity?: any;
}

interface DeviceProfile {
    make: string;
    model: string;
    build: string;
    android: string;
    width: number;
    height: number;
    dpi: number;
}

const DEFAULT_PROFILE: DeviceProfile = { make: "Vivo", model: "Y28 5G", build: "UP1A.231005.007", android: "14", width: 1080, height: 2388, dpi: 400 };

const DEVICE_PROFILES: DeviceProfile[] = [
    DEFAULT_PROFILE,
    { make: "Samsung", model: "SM-M146B", build: "TP1A.220624.014", android: "13", width: 1080, height: 2408, dpi: 450 },
    { make: "Realme", model: "RMX3710", build: "SP1A.210812.016", android: "13", width: 1080, height: 2400, dpi: 392 },
    { make: "Xiaomi", model: "23053RN02I", build: "TQ3A.230901.001", android: "13", width: 1080, height: 2460, dpi: 396 },
    { make: "Oppo", model: "CPH2387", build: "SP1A.210812.016", android: "12", width: 720, height: 1612, dpi: 269 }
];

export function generateDeviceSession(): DeviceSession {
    const profile: DeviceProfile = DEVICE_PROFILES[Math.floor(Math.random() * DEVICE_PROFILES.length)] ?? DEFAULT_PROFILE;
    const instanceId = crypto.randomBytes(16).toString('hex');
    const appSessionId = crypto.randomUUID();
    const gaid = crypto.randomUUID();
    const shieldSessionId = process.env.SHIELD_SESSION_ID || '';
    const androidId = crypto.randomBytes(8).toString('hex');
    const mediaId = crypto.randomBytes(32).toString('hex');
    const fcmPrefix = crypto.randomBytes(11).toString('base64url').slice(0, 14);
    const fcmSuffix = crypto.randomBytes(100).toString('base64url').slice(0, 134);
    const fcmToken = `${fcmPrefix}:APA91b${fcmSuffix}`;

    const xff = generateIndianMobileIp();

    const identity = {
        instance_id: instanceId,
        gaid: gaid,
        android_id: androidId,
        media_id: mediaId,
        app_session_id: appSessionId,
        make: profile.make,
        model: profile.model,
        build: profile.build,
        android: profile.android,
        dalvik_ua: `Dalvik/2.1.0 (Linux; U; Android ${profile.android}; ${profile.model} Build/${profile.build}) otplesssdk`,
        connection_type: "MOBILE",
        carrier: ["Jio", "Airtel", "Vi"][Math.floor(Math.random() * 3)],
        screen_width: profile.width,
        screen_height: profile.height,
        screen_dpi: profile.dpi,
        fcm_token: fcmToken,
        xff: xff,
        gender: "Female",
        age_group: "19-24"
    };

    return {
        instanceId,
        appSessionId,
        authorization: '32c4d8137cn9eb493a1921f203173080',
        shieldSessionId,
        gaid,
        countryIso: 'in',
        appVersion: '30.0',
        appVersionCode: '880',
        appSdkVersion: '32',
        appClientId: 'android',
        identity
    };
}

export function encryptLoginPayload(phoneNumber: string, countryCode: string = '+91'): string {
    const cleanNumber = phoneNumber.replace(/\D/g, '').slice(-10);
    const plain = JSON.stringify({ country_code: countryCode, phone_number: cleanNumber });
    const encrypted = crypto.publicEncrypt(
        {
            key: MEESHO_RSA_PUBLIC_KEY,
            padding: crypto.constants.RSA_PKCS1_PADDING
        },
        Buffer.from(plain, 'utf8')
    );
    return encrypted.toString('base64');
}

export interface RequestOtpResult {
    success: boolean;
    requestId?: string;
    resendWaitTime?: number;
    error?: string;
    device: DeviceSession;
}

export function buildDeviceHeaders(
    device: DeviceSession,
    userContext: 'anonymous' | 'logged_in',
    userId?: number,
    uToken?: string,
    xo?: string,
    ox?: string,
    sessionCount: number = 1
): Record<string, string> {
    const headers: Record<string, string> = {
        'authorization': device.authorization || '32c4d8137cn9eb493a1921f203173080',
        'app-version': device.appVersion || '30.0',
        'app-version-code': device.appVersionCode || '880',
        'app-sdk-version': device.appSdkVersion || '32',
        'app-client-id': device.appClientId || 'android',
        'application-id': 'com.meesho.supply',
        'instance-id': device.instanceId,
        'country-iso': device.countryIso || 'in',
        'app-session-id': device.appSessionId,
        'app-session-count': String(sessionCount),
        'shield-session-id': device.shieldSessionId || '',
        'app-iso-language-code': 'en',
        'meesho-user-context': userContext,
        'content-type': 'application/json; charset=UTF-8',
        'user-agent': 'Cronet',
        'accept-encoding': 'gzip, deflate',
        'priority': 'u=1, i'
    };

    if (device.identity?.fcm_token) {
        headers['app-fcm-token'] = device.identity.fcm_token;
    }
    if (device.gaid) {
        headers['app-gaid'] = device.gaid;
    }
    if (userId) {
        headers['app-user-id'] = String(userId);
    }
    if (uToken) {
        headers['u-token'] = uToken;
    }
    if (xo) {
        headers['xo'] = xo;
    }
    if (ox) {
        headers['ox'] = ox;
    }

    return headers;
}

// OTPLess constants
const OTPLESS_APP_ID = 'XN07RN1IQC548C9YK5I4';

function generateOtplessTsId(): string {
    // Format: {uuid}-{timestamp_ms}  e.g. ee9f6628-c0fa-44a1-b0f2-068c462f06cb-1795427487264
    return `${crypto.randomUUID()}-${Date.now()}`;
}
function generateOtplessInId(): string {
    return `${crypto.randomUUID()}-${Date.now() - Math.floor(Math.random() * 900000)}`;
}

/** Hybrid-encrypt raw JWT idToken using AES-256-GCM ([12-byte IV || ciphertext || 16-byte tag]) + RSA-PKCS1 encrypted AES key */
function encryptOtplessIdToken(rawIdToken: string): { idTokenEncrypted: string; aesKeyEncrypted: string } {
    const aesKey = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const ciphertext = Buffer.concat([cipher.update(rawIdToken, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const combined = Buffer.concat([iv, ciphertext, authTag]);
    const aesKeyEncrypted = crypto.publicEncrypt(
        { key: MEESHO_RSA_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
        aesKey
    ).toString('base64');
    return {
        idTokenEncrypted: combined.toString('base64'),
        aesKeyEncrypted
    };
}

export interface OtplessSession {
    state: string;
    tsId: string;
    inId: string;
    uid: string;    // otpless device uid (hex 32 chars)
    asId: string;   // otpless asId
    token: string;  // otpless auth token from intent response
    phone: string;  // 10-digit phone
}

export interface RequestOtpResult {
    success: boolean;
    requestId?: string;      // used for meesho_sms_auth fallback (unused now)
    otplessSession?: OtplessSession;
    resendWaitTime?: number;
    error?: string;
    device: DeviceSession;
}

async function sendOtplessDeviceEvent(device: DeviceSession, tsId: string, inId: string): Promise<void> {
    const prof = device.identity;
    try {
        await axios.post('https://events.otpless.tech/events/device-event', {
            appPackageName: 'com.meesho.supply',
            appVersion: device.appVersion,
            deviceInfo: {
                platform: 'android',
                vendor: prof?.make || 'Vivo',
                browser: '',
                connection: '',
                language: 'en',
                cookieEnabled: '',
                screenWidth: prof?.screen_width || 1080,
                screenHeight: prof?.screen_height || 2388,
                userAgent: prof?.dalvik_ua || `Dalvik/2.1.0 (Linux; U; Android ${prof?.android || '14'}; ${prof?.model || 'Y28 5G'} Build/${prof?.build || 'UP1A.231005.007'}) otplesssdk`,
                timezoneOffset: 330,
                cpuArchitecture: 'armv8l',
                deviceIds: {
                    nameValuePairs: {
                        androidId: prof?.android_id || crypto.randomBytes(8).toString('hex'),
                        mediaIdError: 'Failed to fetch media drm id',
                        gaid: device.gaid
                    }
                },
                appSignature: 'oBcOM6bXKNcqouiPFcR1ur60Z6myTuVIDNSNWuKOlzU',
                messageApps: { hasTelegram: 'true', hasMiChat: 'false', hasLine: 'false', hasDiscord: 'false', hasSlack: 'false', hasViber: 'false', hasSignal: 'false', hasBotim: 'false', hasTrueCaller: 'false', hasWhatsapp: 'true' },
                isMobileDataActive: true
            },
            eventId: '65',
            inid: inId,
            platform: 'otpless-headless-lite(android)',
            sdkVersion: '1.3.3',
            tsid: tsId
        }, {
            headers: { 'tsid': tsId, 'content-type': 'application/json; charset=UTF-8', 'user-agent': 'okhttp/4.9.0' },
            timeout: 6000
        });
    } catch { }
}

export async function requestLoginOtp(phoneNumber: string, existingDevice?: DeviceSession, deferFod = false): Promise<RequestOtpResult> {
    const device = existingDevice || generateDeviceSession();
    try {
        // Step -1: Generate fresh Shield Fraud SDK session on Indian IP if not already present
        if (!device.shieldSessionId) {
            device.shieldSessionId = await generateShieldSession(device.identity);
        }

        // Step 0: Get anonymous xo token
        if (!device.anonymousXo) {
            try {
                const configHeaders = buildDeviceHeaders(device, 'anonymous', undefined, undefined, undefined, undefined, 1);
                const configRes = await axios.get('https://prod.meeshoapi.com/api/1.0/anonymous/config', {
                    headers: configHeaders,
                    timeout: 8000
                });
                if (configRes.data?.xoox?.xo) {
                    device.anonymousXo = configRes.data.xoox.xo;
                    console.log('✅ Generated genuine dynamic anonymous xo for fresh instance:', device.instanceId);
                }
            } catch (cfgErr: any) {
                console.log('Dynamic anonymous config notice:', cfgErr.response?.data || cfgErr.message);
                device.anonymousXo = DEFAULT_ANONYMOUS_XO;
            }
        }

        const anonBase = buildDeviceHeaders(device, 'anonymous', undefined, undefined, device.anonymousXo, undefined, 1);

        // Step 0b: Startup configs handshake
        try {
            await axios.get('https://prod.meeshoapi.com/api/2.0/configs/application', { headers: anonBase, timeout: 6000 });
            await axios.get('https://prod.meeshoapi.com/api/2.0/configs/user', {
                headers: { ...anonBase, 'send-scaled-conf': 'false', 'calling-source': 'Account Screen', 'user-agent': 'Cronet', 'priority': 'u=1, i' },
                timeout: 6000
            });
        } catch { }

        // Step 1: Prime Anonymous FOD (skipped when deferFod=true so Order #1 COD has no FOD)
        if (!deferFod) {
        try {
            const authenticFodPayload = {
                offer_bucket: "",
                from_language_modal: false,
                brand: device.identity?.make || "Vivo",
                manufacturer: device.identity?.make || "Vivo",
                model: device.identity?.model || "Y28 5G",
                os_version: device.identity?.android || "14",
                os: "Android",
                carrier: device.identity?.carrier || "Jio",
                connection_type: device.identity?.connection_type || "MOBILE",
                screen_dpi: device.identity?.screen_dpi || 400,
                screen_width: device.identity?.screen_width || 1080,
                screen_height: device.identity?.screen_height || 2388,
                apps_installed: [{ id: 19, package_name: "com.meesho.supply" }],
                installer_package: "com.android.vending"
            };
            const resFod = await axios.post('https://prod.meeshoapi.com/api/1.0/anonymous/fod-personalisation', authenticFodPayload, {
                headers: { ...anonBase, 'user-agent': 'okhttp/4.9.0' },
                timeout: 6000
            });
            const offer = resFod.data?.surgical_first_order_discount_v3?.offer;
            if (offer?.offer_text && device.identity) {
                device.identity.anon_fod_text = `${offer.offer_text} (Max ₹${offer.max_offer_value || 75} OFF)`;
            }
            console.log('✅ Dynamic Anonymous FOD primed:', offer?.offer_text || resFod.data?.surgical_first_order_discount_v3?.offer_bucket || null);
        } catch (e: any) {
            console.log('Anonymous FOD prime notice:', e.response?.data || e.message);
        }
        } else {
            console.log('⏭️ Skipping anonymous FOD priming (deferFod=true for COD warmup)');
        }

        // Step 2: OTPLess SDK (v1.3.3) — /v2/state + /v3/lp/user/transaction/intent/{state}
        const cleanPhone = phoneNumber.replace(/\D/g, '').slice(-10);
        const tsId = generateOtplessTsId();
        const inId = generateOtplessInId();
        const uid = crypto.randomBytes(16).toString('hex').toUpperCase();
        const asId = crypto.randomBytes(16).toString('hex').toUpperCase();

        const prof = device.identity;
        const dalvikUa = prof?.dalvik_ua || `Dalvik/2.1.0 (Linux; U; Android ${prof?.android || '14'}; ${prof?.model || 'Y28 5G'} Build/${prof?.build || 'UP1A.231005.007'}) otplesssdk`;
        const deviceInfoObj = {
            platform: 'android',
            vendor: prof?.make || 'Vivo',
            browser: '',
            connection: '',
            language: 'en',
            cookieEnabled: '',
            screenWidth: prof?.screen_width || 1080,
            screenHeight: prof?.screen_height || 2388,
            userAgent: dalvikUa,
            timezoneOffset: 330,
            cpuArchitecture: 'armv8l'
        };
        const commonParams = {
            origin: 'https://otpless.com',
            version: 'V3',
            tsId,
            inId,
            isHeadless: 'true',
            platform: 'android',
            isLoginPage: 'false',
            packageName: 'com.meesho.supply',
            package: 'com.meesho.supply',
            uid,
            appId: OTPLESS_APP_ID,
            loginUri: `otpless.${OTPLESS_APP_ID.toLowerCase()}://otpless`,
            deviceInfo: JSON.stringify(deviceInfoObj)
        };

        // Send device event to OTPLess
        await sendOtplessDeviceEvent(device, tsId, inId);

        // Step 2a: GET /v2/state
        const stateRes = await axios.get('https://user-auth.otpless.app/v2/state', {
            params: commonParams,
            headers: { 'user-agent': 'okhttp/4.9.0' },
            timeout: 10000
        });
        const state: string | undefined = stateRes.data?.state;
        if (!state) {
            throw new Error(`OTPLess /v2/state missing state: ${JSON.stringify(stateRes.data)}`);
        }
        console.log('✅ OTPLess state acquired:', state);

        // Step 2b: POST /v3/lp/user/transaction/intent/{state} (exact match to curls/otptra.txt)
        const deviceInfoStr = JSON.stringify(deviceInfoObj);
        const androidApiMap: Record<string, string> = { '14': '34', '13': '33', '12': '32' };
        const androidApiLevel = androidApiMap[String(prof?.android || '14')] || '32';
        const isMobileConn = String(prof?.connection_type || 'MOBILE').toUpperCase() === 'MOBILE';
        const otplessInitRes = await axios.post(
            `https://user-auth.otpless.app/v3/lp/user/transaction/intent/${state}`,
            {
                selectedCountryCode: '91',
                mobile: `91${cleanPhone}`,
                silentAuthEnabled: false,
                hasWhatsapp: 'true',
                metadata: JSON.stringify({
                    appInfo: JSON.stringify({
                        platform: 'android',
                        manufacturer: prof?.make || 'Vivo',
                        androidVersion: androidApiLevel,
                        packageName: 'com.meesho.supply',
                        model: prof?.model || 'Y28 5G',
                        appSignature: 'oBcOM6bXKNcqouiPFcR1ur60Z6myTuVIDNSNWuKOlzU',
                        hasTelegram: 'true',
                        hasMiChat: 'false',
                        hasLine: 'false',
                        hasDiscord: 'false',
                        hasSlack: 'false',
                        hasViber: 'false',
                        hasSignal: 'false',
                        hasBotim: 'false',
                        hasTrueCaller: 'false',
                        hasWhatsapp: 'true',
                        sdkVersion: '1.3.3',
                        inId,
                        tsId,
                        isSilentAuthSupported: 'true',
                        isWebAuthnSupported: 'true',
                        isCellularDataEnabled: isMobileConn ? 'true' : 'false',
                        secureDetail: { simDetail: { currentTransportType: isMobileConn ? 'Cellular' : 'WiFi', isSimInserted: isMobileConn ? 'true' : 'false' } }
                    }),
                    deviceInfo: deviceInfoStr,
                    deviceIdInfo: JSON.stringify({
                        androidId: prof?.android_id || crypto.randomBytes(8).toString('hex'),
                        mediaIdError: 'Failed to fetch media drm id',
                        gaid: device.gaid
                    })
                }),
                triggerWebauthn: false,
                telephonyInfo: { isMobileDataOn: isMobileConn, hasReadPhoneStatePermission: false, all: [{}] },
                clientMetaData: JSON.stringify({ tid: 'aolplendcndhshdd' }),
                asId: '',
                isViSnaWhitelisted: true,
                isAirtelSnaWhitelisted: true,
                isAutoIntent: true,
                origin: 'https://otpless.com',
                version: 'V4',
                tsId,
                inId,
                deviceInfo: deviceInfoStr,
                loginUri: `otpless.${OTPLESS_APP_ID.toLowerCase()}://otpless`,
                appId: OTPLESS_APP_ID,
                isHeadless: true,
                packageName: 'com.meesho.supply',
                package: 'com.meesho.supply',
                otpHash: 'oBcOM6bXKNc',
                platform: 'HEADLESS'
            },
            {
                headers: {
                    'content-type': 'application/json; charset=utf-8',
                    'user-agent': 'okhttp/4.9.0'
                },
                timeout: 12000
            }
        );

        console.log('OTPLess intent response:', JSON.stringify(otplessInitRes.data).slice(0, 400));

        const intentData = otplessInitRes.data;
        const finalAsId = intentData?.quantumLeap?.asId || intentData?.oneTap?.asId || intentData?.asId || asId;
        const finalUid = intentData?.quantumLeap?.uid || intentData?.oneTap?.uid || uid;
        const finalToken = intentData?.quantumLeap?.channelAuthToken || intentData?.quantumLeap?.token || intentData?.oneTap?.token || intentData?.token || '';
        const otplessSession: OtplessSession = { state, tsId, inId, uid: finalUid, asId: finalAsId, token: finalToken, phone: cleanPhone };

        return {
            success: true,
            otplessSession,
            resendWaitTime: 60,
            device
        };

    } catch (err: any) {
        console.error('OTPLess init error:', err.response?.status, JSON.stringify(err.response?.data || err.message).slice(0, 400));

        // Fallback: try Meesho native SMS OTP
        try {
            console.log('Falling back to Meesho native SMS OTP...');
            const headers = buildDeviceHeaders(device, 'anonymous', undefined, undefined, device.anonymousXo, undefined, 1);
            delete headers['priority'];
            headers['user-agent'] = 'okhttp/4.9.0';
            headers['accept-encoding'] = 'gzip';
            const payload = encryptLoginPayload(phoneNumber);
            const res = await axios.post('https://prod.meeshoapi.com/api/1.0/user/login/request-otp',
                JSON.stringify({ payload }), { headers, timeout: 10000 });
            if (res.data?.request_id) {
                return { success: true, requestId: res.data.request_id, resendWaitTime: res.data.resend_otp_wait_time || 60, device };
            }
            return { success: false, error: res.data?.message || 'OTP request failed', device };
        } catch (fbErr: any) {
            const msg = fbErr.response?.data?.message || fbErr.response?.data?.error || fbErr.message;
            return { success: false, error: msg, device };
        }
    }
}

export interface VerifyOtpResult {
    success: boolean;
    user?: {
        userId: number;
        phone: string;
        isNew: boolean;
        signUpDate?: string;
    };
    xoox?: {
        xo: string;
        ox: string;
    };
    account?: StoredAccount;
    error?: string;
}

export async function activateUserSession(
    device: DeviceSession,
    userId: number,
    xo: string,
    ox: string,
    phone: string,
    deferFod = false
): Promise<string> {
    const rawDigits = phone.replace(/\D/g, '').slice(-10);
    // Real Meesho app sends u-token as base64("+91" + 10digits), e.g. base64("+918174029572") = "KzkxODE3NDAyOTU3Mg=="
    const uToken = Buffer.from('+91' + rawDigits).toString('base64');
    const headers = buildDeviceHeaders(device, 'logged_in', userId, uToken, xo, ox, 2);

    let assignedBucketText = '⚠️ FOD Not Confirmed (Check Indian IP/VPN)';
    let fodConfirmed = false;

    // Step 1: Register FCM Token right after login (Matches exact Android capture)
    if (device.identity?.fcm_token) {
        try {
            await axios.post(
                'https://prod.meeshoapi.com/api/1.0/user/fcm/refresh',
                { token: device.identity.fcm_token, user_id: userId },
                {
                    headers: {
                        ...headers,
                        'user-agent': 'Cronet',
                        'priority': 'u=1, i'
                    },
                    timeout: 5000
                }
            );
        } catch { }
    }

    // Step 1b: Register fresh EC P-256 device-auth public key (Matches 30.2 capture)
    try {
        const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const spkiBase64 = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64');
        const deviceRegHeaders: Record<string, string> = {
            ...headers,
            'user-agent': 'Cronet',
            'priority': 'u=1, i'
        };
        delete deviceRegHeaders['app-fcm-token'];
        delete deviceRegHeaders['app-gaid'];
        await axios.post(
            'https://prod.meeshoapi.com/api/v1/auth/device-auth/register/device',
            { public_key: spkiBase64, user_id: userId },
            { headers: deviceRegHeaders, timeout: 6000 }
        );
        console.log('✅ Device-auth EC P-256 key registered for user:', userId);
    } catch (e: any) {
        console.log('Device-auth register notice:', e.response?.status, e.response?.data || e.message);
    }

    // Step 1b: Bind User_ID to Shield session (matches ju.h.d(userId, "Login"))
    if (device.shieldSessionId) {
        await sendShieldAttributes(device.shieldSessionId, 'Login', userId, device.identity);
    }

    // Step 2: User & App Configs Handshake (Matches exact mitmproxy Android capture)
    try {
        const cfgUser = await axios.get('https://prod.meeshoapi.com/api/2.0/configs/user', {
            headers: {
                ...headers,
                'send-scaled-conf': 'false',
                'calling-source': 'Account Screen',
                'user-agent': 'Cronet',
                'priority': 'u=1, i'
            },
            timeout: 6000
        });
        await axios.get('https://prod.meeshoapi.com/api/1.0/configs/user', { headers, timeout: 6000 });
        await axios.get('https://prod.meeshoapi.com/api/2.0/configs/application', { headers, timeout: 6000 });

        const userData = cfgUser.data;
        const surgicalFod = userData?.surgical_first_order_discount_v3 || userData?.platform?.surgical_first_order_discount_v3;
        if (surgicalFod?.offer?.offer_text) {
            assignedBucketText = `${surgicalFod.offer.offer_text} (Max ₹${surgicalFod.offer.max_offer_value || 75} OFF)`;
            fodConfirmed = true;
        }
    } catch { }

    // Step 3: Bind & Activate Natural First Order Discount (skipped when deferFod=true for COD warmup)
    if (!deferFod) {
    try {
        const fodRes = await axios.post(
            'https://prod.meeshoapi.com/api/1.0/fod-personalisation',
            {
                offer_bucket: "",
                from_language_modal: false,
                installer_package: "com.android.vending",
                user_id: userId
            },
            {
                headers: {
                    ...headers,
                    'user-agent': 'okhttp/4.9.0',
                    'accept-encoding': 'gzip, deflate'
                },
                timeout: 6000
            }
        );
        const fod = fodRes.data?.surgical_first_order_discount_v3;
        if (fod?.offer?.offer_text) {
            assignedBucketText = `${fod.offer.offer_text} (Max ₹${fod.offer.max_offer_value || fod.offer_bucket || 75} OFF)`;
            fodConfirmed = true;
            console.log('✅ User FOD personalisation confirmed:', assignedBucketText);
        } else {
            console.log('⚠️ POST /api/1.0/fod-personalisation returned:', JSON.stringify(fodRes.data));
        }
    } catch (e: any) {
        console.log('User FOD personalisation notice:', e.response?.status, e.response?.data || e.message);
    }

    // Step 4: Live-check product/dynamic to verify FOD actually applies on products
    if (!fodConfirmed) {
        try {
            const dynRes = await axios.get('https://prod.meeshoapi.com/api/3.0/product/dynamic?id=814581414&context=main&origin=main', {
                headers,
                timeout: 6000
            });
            const promos = dynRes.data?.product?.suppliers?.[0]?.promo_offers || [];
            const fodPromo = promos.find((p: any) => p.name?.toLowerCase().includes('first order') || p.type === 'CART_VALUE');
            if (fodPromo) {
                assignedBucketText = `${fodPromo.discount_text || `₹${fodPromo.amount} OFF`} (Verified Active)`;
                fodConfirmed = true;
            }
        } catch { }
    }
    } else {
        assignedBucketText = '⏳ FOD Deferred (Ready for Non-FOD COD Warmup #1)';
        console.log('⏭️ Skipping logged-in FOD personalisation (deferFod=true for COD warmup)');
    }

    // Step 5: Growth Experimentation & Home Page Handshake (Matches exact Android capture)
    try {
        const cronetUpperHeaders: Record<string, string> = {
            ...headers,
            'user-agent': 'CRONET',
            'accept': 'application/json',
            'accept-charset': 'UTF-8',
            'content-type': 'application/json',
            'accept-encoding': 'gzip'
        };
        delete cronetUpperHeaders['priority'];
        await axios.post(
            'https://prod.meeshoapi.com/api/1.0/growth-experimentation/user/plp-config',
            {
                identity: null,
                location: null,
                appography: {
                    installed_packages: [
                        'org.telegram.messenger',
                        'com.myntra.android',
                        'com.android.chrome',
                        'com.whatsapp'
                    ]
                },
                user_id: userId
            },
            { headers: cronetUpperHeaders, timeout: 5000 }
        );
        await axios.post('https://prod.meeshoapi.com/api/1.0/home-page/fetch', {}, { headers, timeout: 5000 });
        await axios.get('https://prod.meeshoapi.com/api/5.0/for-you?l=20&rf=false', {
            headers: { ...headers, 'x-wishlist-aggregation-required': 'true' },
            timeout: 5000
        });
    } catch { }

    return assignedBucketText;
}

export async function verifyLoginOtp(
    requestId: string,
    otp: string,
    device: DeviceSession,
    telegramUserId?: number,
    deferFod = false
): Promise<VerifyOtpResult> {
    try {
        // Determine if we have an otplessSession stored on the device (passed via requestId field)
        // We store: if requestId starts with "otpless:", then it's an OTPLess flow
        // Format: "otpless:{tsId}|{inId}|{uid}|{asId}"
        let loginBody: any;
        const headers = buildDeviceHeaders(device, 'anonymous', undefined, undefined, device.anonymousXo, undefined, 1);

        if (requestId.startsWith('otpless:')) {
            // === OTPLess SDK flow ===
            // Format: "otpless:{state}|{tsId}|{inId}|{uid}|{asId}|{token}|{phone}"
            const parts = requestId.slice('otpless:'.length).split('|');
            const [state, tsId, inId, uid, asId, intentToken, cleanPhone] = parts;

            console.log('🔑 OTPLess flow: verifying OTP via /v3/lp/user/transaction/otp/{state}...');

            const prof = device.identity;
            const dalvikUa = prof?.dalvik_ua || `Dalvik/2.1.0 (Linux; U; Android 14; Y28 5G Build/UP1A.231005.007) otplesssdk`;
            const deviceInfoStr = JSON.stringify({
                platform: 'android',
                vendor: prof?.make || 'Vivo',
                browser: '',
                connection: '',
                language: 'en',
                cookieEnabled: '',
                screenWidth: prof?.screen_width || 1080,
                screenHeight: prof?.screen_height || 2388,
                userAgent: dalvikUa,
                timezoneOffset: 330,
                cpuArchitecture: 'armv8l'
            });

            const commonParams = {
                origin: 'https://otpless.com',
                version: 'V3',
                tsId,
                inId,
                isHeadless: 'true',
                platform: 'android',
                isLoginPage: 'false',
                packageName: 'com.meesho.supply',
                package: 'com.meesho.supply',
                uid,
                asId,
                appId: OTPLESS_APP_ID,
                loginUri: `otpless.${OTPLESS_APP_ID.toLowerCase()}://otpless`,
                deviceInfo: deviceInfoStr
            };

            // POST OTP verification to OTPLess (exact match to curls/usertransactinoot.txt)
            const otpVerifyRes = await axios.post(
                `https://user-auth.otpless.app/v3/lp/user/transaction/otp/${state}`,
                {
                    selectedCountryCode: '91',
                    mobile: cleanPhone,
                    otp: otp.trim(),
                    value: `91${cleanPhone}`,
                    isOTPAutoRead: 'false',
                    uid,
                    token: intentToken || '',
                    asId,
                    origin: 'https://otpless.com',
                    version: 'V4',
                    tsId,
                    inId,
                    deviceInfo: deviceInfoStr,
                    loginUri: `otpless.${OTPLESS_APP_ID.toLowerCase()}://otpless`,
                    appId: OTPLESS_APP_ID,
                    isHeadless: true,
                    packageName: 'com.meesho.supply',
                    package: 'com.meesho.supply',
                    otpHash: 'oBcOM6bXKNc',
                    platform: 'HEADLESS'
                },
                {
                    headers: {
                        'content-type': 'application/json; charset=utf-8',
                        'user-agent': 'okhttp/4.9.0'
                    },
                    timeout: 15000
                }
            );

            console.log('OTPLess verify status:', otpVerifyRes.data?.authDetail?.status, '| oneTap:', otpVerifyRes.data?.oneTap?.status, '| hasIdToken:', Boolean(otpVerifyRes.data?.oneTap?.merchantUserInfo?.idToken || otpVerifyRes.data?.oneTap?.idToken));

            let token: string | undefined;
            let idToken: string | undefined;
            let aesKeyEncrypted: string | undefined;

            const directStatus = statusData_from(otpVerifyRes.data);
            if (directStatus?.status === 'SUCCESS') {
                token = directStatus.token || otpVerifyRes.data?.oneTap?.token;
                const rawIdToken = otpVerifyRes.data?.oneTap?.merchantUserInfo?.idToken || otpVerifyRes.data?.oneTap?.idToken;
                if (rawIdToken) {
                    const enc = encryptOtplessIdToken(rawIdToken);
                    idToken = enc.idTokenEncrypted;
                    aesKeyEncrypted = enc.aesKeyEncrypted;
                }
            }

            // Poll transaction status if not already SUCCESS in verify response
            for (let attempt = 0; !token && attempt < 5; attempt++) {
                await new Promise(r => setTimeout(r, 1200));
                try {
                    const statusRes = await axios.get(
                        `https://user-auth.otpless.app/v3/lp/user/transaction/status/${state}`,
                        {
                            params: commonParams,
                            headers: { 'user-agent': 'okhttp/4.9.0' },
                            timeout: 10000
                        }
                    );

                    const statusData = statusData_from(statusRes.data);
                    console.log(`OTPLess status (attempt ${attempt + 1}):`, statusData?.status || JSON.stringify(statusRes.data).slice(0, 200));

                    if (statusData?.status === 'SUCCESS') {
                        token = statusData.token || statusRes.data?.oneTap?.token;
                        const rawIdToken = statusRes.data?.oneTap?.merchantUserInfo?.idToken || statusRes.data?.oneTap?.idToken;
                        if (rawIdToken) {
                            const enc = encryptOtplessIdToken(rawIdToken);
                            idToken = enc.idTokenEncrypted;
                            aesKeyEncrypted = enc.aesKeyEncrypted;
                        }
                        break;
                    } else if (statusData?.status === 'FAILED' || statusData?.status === 'EXPIRED') {
                        return { success: false, error: `OTPLess verification failed: ${statusData.status}` };
                    }
                } catch (pollErr: any) {
                    console.log(`OTPLess poll attempt ${attempt + 1} error:`, pollErr.response?.status, pollErr.message);
                }
            }

            if (!token) {
                return { success: false, error: 'OTPLess: Could not get verified token. OTP may be wrong or expired.' };
            }

            // Build Meesho login body with OTPLess tokens (captured login_type is "otpless")
            loginBody = {
                login_type: 'otpless',
                otpless: {
                    token,
                    id_token: idToken || token,
                    aes_key_encrypted: aesKeyEncrypted || encryptOtplessIdToken(token).aesKeyEncrypted,
                    version: 'v2'
                },
                ga_id: device.gaid
            };

        } else {
            // === Meesho native SMS OTP fallback ===
            loginBody = {
                request_id: requestId,
                otp: otp.trim(),
                login_type: 'meesho_sms_auth'
            };
        }

        const res = await axios.post('https://prod.meeshoapi.com/api/2.0/user/login', loginBody, {
            headers: {
                ...headers,
                'user-agent': 'okhttp/4.9.0'
            },
            timeout: 10000
        });

        const data = res.data;
        if (!data?.user?.user_id || !data?.xoox?.xo) {
            return {
                success: false,
                error: data?.message || data?.error || 'Invalid OTP response from Meesho.'
            };
        }

        const userId = Number(data.user.user_id);
        const phone = String(data.user.phone || '');
        const xo = data.xoox.xo;
        const ox = data.xoox.ox || '';
        const isNew = Boolean(data.user.new);

        // Run full post-login activation handshake (Configs, FOD unless deferred, Home Feed)
        const assignedBucketText = await activateUserSession(device, userId, xo, ox, phone, deferFod);

        // Save Account into Database / Local Storage
        const clean10 = phone.replace(/\D/g, '').slice(-10);
        // Real Meesho app: u-token = base64("+91" + 10digits)
        const uTokenFormatted = Buffer.from('+91' + clean10).toString('base64');
        const accountToSave: Partial<StoredAccount> = {
            telegramUserId,
            phone,
            mobile: clean10,
            userId,
            user_id: userId,
            xo,
            ox,
            authorization: device.authorization,
            instanceId: device.instanceId,
            instance_id: device.instanceId,
            appSessionId: device.appSessionId,
            app_session_id: device.appSessionId,
            shieldSessionId: device.shieldSessionId,
            shield_session_id: device.shieldSessionId,
            gaid: device.gaid,
            identity: device.identity,
            uToken: uTokenFormatted,
            u_token: uTokenFormatted,
            bucketText: assignedBucketText,
            orderCount: 0,
            isActive: true,
            lastUsedAt: new Date()
        };

        const saved = await saveAccount(accountToSave, telegramUserId);

        return {
            success: true,
            user: {
                userId,
                phone,
                isNew,
                signUpDate: data.user.sign_up_date
            },
            xoox: {
                xo,
                ox
            },
            account: saved
        };
    } catch (err: any) {
        const msg = err.response?.data?.message || err.response?.data?.error || err.message;
        console.error('❌ verifyLoginOtp error:', err.response?.status, JSON.stringify(err.response?.data || err.message));
        return {
            success: false,
            error: msg
        };
    }
}

// Helper: extract auth detail from OTPLess transaction status response
function statusData_from(data: any): { status: string; token?: string } | null {
    if (!data) return null;
    // Check oneTap or authDetail
    if (data.oneTap?.status) return { status: data.oneTap.status, token: data.oneTap.token };
    if (data.authDetail?.status) return { status: data.authDetail.status, token: data.authDetail.token };
    return null;
}
