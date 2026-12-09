import crypto from 'crypto';
import axios from 'axios';

const SHIELD_SITE_ID = 'a1867c50ea8b9a56d84f021bf6e786157b5d5933';
const SHIELD_SECRET_KEY = 'e5ec3f6400000000a1867c50ea8b9a56d84f021bf6e786157b5d5933';
const SHIELD_SDK_VERSION = '1.6.33';

// RSA public key extracted from com.shield.android.i.a
const SHIELD_RSA_PUB_B64 = Buffer.from(
    'TUlHZk1BMEdDU3FHU0liM0RRRUJBUVVBQTRHTkFEQ0JpUUtCZ1FERzcxTE9WYzRpM2xXUWorQm1PNEQ3NGd1M1VPV2tlN3cybjNqcUxRTFdHZThaM05VVnRCc3hXTE9obHhvenpOOWhNMlJvUUZqaGoySDNZSFNVK2oxK0dzRTlYbFpzYjJaaERLY1FJc0tidzh2RzA3b1laaFl2THRRd21Wb1ZEdVVJdG85dmpQVHI0K1NROTlCZ1E2Yk0zUDRVZCtyenZmcFEvb2ZFWDkvVXhRSURBUUFC',
    'base64'
).toString('utf8');
const SHIELD_RSA_PEM = `-----BEGIN PUBLIC KEY-----\n${SHIELD_RSA_PUB_B64.match(/.{1,64}/g)?.join('\n')}\n-----END PUBLIC KEY-----`;

function hmacHex(msg: string, key: string): string {
    return crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex');
}

function buildShieldHeaders(sessionId: string, endpointVersion: string): Record<string, string> {
    const ts = Date.now();
    const sig = hmacHex(SHIELD_SITE_ID, hmacHex(String(ts), SHIELD_SECRET_KEY));
    return {
        'Api-Version': '1',
        'Accept': 'text/plain',
        'Api-Req-Time': String(ts),
        'Site-Id': SHIELD_SITE_ID,
        'X-Endpoint-Version': endpointVersion,
        'sv': SHIELD_SDK_VERSION,
        'platform': '2',
        'nts': 'false',
        'Timestamp': String(ts),
        'Shield-Signature': sig,
        'SESSION_ID': sessionId
    };
}

function encryptShieldPayload(jsonStr: string): string {
    const aesKey = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const ct = Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const a12 = Buffer.concat([ct, tag]).toString('base64');
    const keyPlain = `${iv.toString('base64')}:${aesKey.toString('base64')}`;
    const dEnc = crypto.publicEncrypt(
        { key: SHIELD_RSA_PEM, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
        Buffer.from(keyPlain, 'utf8')
    ).toString('base64');
    return Buffer.from(`${a12}:${dEnc}`, 'utf8').toString('base64');
}

export interface ShieldDeviceInfo {
    make?: string;
    model?: string;
    build?: string;
    android?: string;
    android_id?: string;
    gaid?: string;
    media_id?: string;
    carrier?: string;
    screen_width?: number;
    screen_height?: number;
    screen_dpi?: number;
}

/**
 * Registers a fresh, clean Android device session with Shield Fraud SDK
 * (uses axios.defaults.httpsAgent so traffic routes through Indian proxy if configured).
 * Returns the 32-char hex shield-session-id, or '' if Shield registration fails.
 */
export async function generateShieldSession(
    deviceInfo?: ShieldDeviceInfo,
    existingSessionId?: string,
    screenName?: string
): Promise<string> {
    const sessionId = existingSessionId || crypto.randomUUID().replace(/-/g, '');
    const resolvedScreenName = screenName || 'sdk_install';
    const ts = Date.now();
    const make = deviceInfo?.make || 'Vivo';
    const model = deviceInfo?.model || 'Y28 5G';
    const build = deviceInfo?.build || 'UP1A.231005.007';
    const androidVer = deviceInfo?.android || '14';
    const ua = `Dalvik/2.1.0 (Linux; U; Android ${androidVer}; ${model} Build/${build})`;

    try {
        // 1. Service Discovery
        const discRes = await axios.get(
            `https://service-discovery.shield.com/discovery/v1/endpoint?sid=${SHIELD_SITE_ID}`,
            {
                headers: { ...buildShieldHeaders(sessionId, ''), 'User-Agent': ua },
                timeout: 10000
            }
        );
        const baseUrl: string = discRes.data?.endpoint || 'https://pro-in-app-device.csftr.com';
        const discVer = String(discRes.data?.version ?? 0);

        // 2. Fetch FP Configs (optional, non-fatal)
        try {
            await axios.get(`${baseUrl}/shield-fp/v1/mobile/fp-data-configs`, {
                headers: { ...buildShieldHeaders(sessionId, discVer), 'User-Agent': ua },
                timeout: 8000
            });
        } catch { }

        // 3. Submit clean non-rooted Android telemetry to /device/v2/mobile
        const screenW = deviceInfo?.screen_width || 1080;
        const screenH = deviceInfo?.screen_height || 2388;
        const screenDpi = deviceInfo?.screen_dpi || 400;
        const fallbackHex = crypto.createHash('sha256').update(sessionId).digest('hex');
        const fallbackUuid = `${fallbackHex.slice(0, 8)}-${fallbackHex.slice(8, 12)}-4${fallbackHex.slice(13, 16)}-8${fallbackHex.slice(17, 20)}-${fallbackHex.slice(20, 32)}`;
        const payloadObj = {
            test: false,
            SITE_ID: SHIELD_SITE_ID,
            SESSION_ID: sessionId,
            SESSION_CREATED: String(Math.floor(ts / 1000)),
            OS: androidVer,
            PLATFORM: '2',
            DEVICE_MODEL: model,
            BRAND: make,
            DEVICE_NAME: `${make} ${model}`,
            DEVICE_TYPE: 'phone',
            OS_BUILD_NUMBER: build,
            APPVERSION: '30.0',
            APPBUILD: '880',
            FWVERSION: SHIELD_SDK_VERSION,
            FWFLAVOR: 'lite',
            BROWSER: ua,
            DISPLAY: `${screenW}|${screenH}|4.97|${screenDpi}`,
            package_name: 'com.meesho.supply',
            app_name: 'Meesho',
            npn: 'com.meesho.supply',
            nav: '30.0',
            scInstaller: 'com.android.vending',
            LANGUAGE: 'English',
            GMT: '5',
            CARRIER: deviceInfo?.carrier || 'Airtel',
            CARRIER_ISO_CODE: 'in',
            IS_ROAMING: 'false',
            IS_DEBUGGING: '{ "debuggable": false, "debugger_connected": false }',
            ADB_ENABLED: '0',
            DEVELOPER_OPTION_ENABLED: '0',
            JAILBROKEN: '{"isDetectedDevKeys":false,"isDetectedTestKeys":false,"isNotFoundReleaseKeys":false,"isFoundDangerousProps":false,"isPermissiveSelinux":false,"isSuExists":false,"isAccessedSuperuserApk":false,"isFoundSuBinary":false,"isFoundBusyboxBinary":false,"isFoundXposed":false,"isFoundResetprop":false,"isFoundWrongPathPermission":false,"isFoundMagisk":false,"isSuCommandFound":false,"isFoundZygote":false}',
            cDetected: '',
            is_applisto_cloned: false,
            reversed_tools: '{"is_found_frida":false,"is_found_substrate":false,"is_found_sandhook":false,"is_found_virtual_xposed":false,"is_found_virtual_android":false,"is_found_taichi":false,"suspicious_packages":"","ifLspd":false,"is_found_lsposed":false,"lsposed_module":"","is_found_lsplant":false}',
            APP_INFO: JSON.stringify({
                nas: '831640AE794B6333F490391875F6750C48D2D5A2',
                nav: '30.0',
                keys: '831640AE794B6333F490391875F6750C48D2D5A2',
                scInstaller: '',
                cDetected: '',
                is_applisto_cloned: false,
                npn: 'com.meesho.supply',
                app_name: 'Meesho',
                app_store: 'com.android.vending',
                is_official: true,
                iffp: false,
                package_name: 'com.meesho.supply',
                suspicious_cloner_behaviour: false
            }),
            event_name: resolvedScreenName,
            SCREEN_NAME: resolvedScreenName,
            DEVICE_UUID: deviceInfo?.android_id || fallbackHex.slice(0, 16),
            IDFA: deviceInfo?.gaid || fallbackUuid,
            DRM_ID: deviceInfo?.media_id || fallbackHex
        };

        const encryptedData = encryptShieldPayload(JSON.stringify(payloadObj));
        const res = await axios.post(`${baseUrl}/device/v2/mobile`, encryptedData, {
            headers: {
                ...buildShieldHeaders(sessionId, discVer),
                'Content-Type': 'text/plain',
                'Accept-Encoding': 'gzip',
                'User-Agent': ua
            },
            timeout: 12000
        });

        const intel = res.data?.result?.device_intelligence;
        if (existingSessionId || !intel) {
            console.log(`🛡️ Shield session refreshed: ${sessionId} (status=${res.status})`);
        } else {
            console.log(
                `🛡️ Shield session registered: ${sessionId} | score=${intel?.device_score ?? '?'} | tampered=${res.data?.result?.is_payload_tampered}`
            );
        }
        return res.data?.result?.session_id || sessionId;
    } catch (err: any) {
        console.log('⚠️ Shield registration notice:', err.response?.status, JSON.stringify(err.response?.data || err.message));
        return '';
    }
}

/**
 * Binds User_ID and current screen name (e.g. 'Login', 'PLACE_ORDER') to an active Shield session,
 * matching Meesho's ju.h.d(userId, screenName) -> Shield.getInstance().sendAttributes().
 */
export async function sendShieldAttributes(
    sessionId: string,
    screenName: string,
    userId: number | string,
    deviceInfo?: ShieldDeviceInfo
): Promise<boolean> {
    if (!sessionId || !userId || Number(userId) === -1) return false;
    const model = deviceInfo?.model || 'Y28 5G';
    const build = deviceInfo?.build || 'UP1A.231005.007';
    const androidVer = deviceInfo?.android || '14';
    const ua = `Dalvik/2.1.0 (Linux; U; Android ${androidVer}; ${model} Build/${build})`;

    try {
        let baseUrl = 'https://pro-in-app-device.csftr.com';
        let discVer = '0';
        try {
            const discRes = await axios.get(
                `https://service-discovery.shield.com/discovery/v1/endpoint?sid=${SHIELD_SITE_ID}`,
                {
                    headers: { ...buildShieldHeaders(sessionId, ''), 'User-Agent': ua },
                    timeout: 6000
                }
            );
            if (discRes.data?.endpoint) baseUrl = discRes.data.endpoint;
            if (discRes.data?.version !== undefined) discVer = String(discRes.data.version);
        } catch { }

        const bodyObj = {
            test: false,
            screen_name: screenName,
            site_id: SHIELD_SITE_ID,
            session_id: sessionId,
            secret_key: SHIELD_SECRET_KEY,
            user_id: String(userId)
        };
        const encryptedData = encryptShieldPayload(JSON.stringify(bodyObj));
        const res = await axios.post(`${baseUrl}/device/v2/api/attributes`, encryptedData, {
            headers: {
                ...buildShieldHeaders(sessionId, discVer),
                'Content-Type': 'text/plain',
                'Accept-Encoding': 'gzip',
                'User-Agent': ua
            },
            timeout: 8000
        });
        const ok = res.status === 200 && res.data?.status === true;
        if (ok) {
            console.log(`🛡️ Shield attributes sent (${screenName}) for user ${userId}`);
        }
        return ok;
    } catch (err: any) {
        console.log(`⚠️ Shield attributes notice (${screenName}):`, err.response?.status, JSON.stringify(err.response?.data || err.message));
        return false;
    }
}

