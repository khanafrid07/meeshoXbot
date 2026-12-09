import axios from 'axios';
import { createHash, randomUUID } from 'crypto';

const EVENTS_ENDPOINT = 'https://events.meeshoapi.com/api/1.0/events';
const EVENTS_ENDPOINT_V2 = 'https://events.meeshoapi.com/api/2.0/events';

function formatIsoNoMs(ms: number): string {
    // Format YYYY-MM-DDTHH:mm:ss in IST (+05:30) like real Android app captures
    const istMs = ms + 5.5 * 3600 * 1000;
    return new Date(istMs).toISOString().slice(0, 19);
}

function deterministicUuid(seed: string): string {
    const h = createHash('sha256').update(seed).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function buildEventBaseProperties(
    acc: any,
    headers: Record<string, string>,
    extra: Record<string, any> = {}
): Record<string, any> {
    const userIdNum = Number(acc?.user_id || acc?.userId || headers['app-user-id'] || 0);
    const rawDigits = String(acc?.phone || acc?.mobile || '').replace(/\D/g, '').slice(-10);
    const phone = rawDigits ? `+91${rawDigits}` : String(acc?.phone || '');

    const identity = acc?.identity || {};
    const brand = identity.make || identity.brand || 'Vivo';
    const model = identity.model || 'Y28 5G';
    const osVersion = String(identity.android || identity.os_ver || identity.osVersion || '14');
    const connType = String(identity.connection_type || 'MOBILE').toUpperCase();
    const screenDpi = Number(identity.screen_dpi || 400);
    const screenWidth = Number(identity.screen_width || 1080);
    const screenHeight = Number(identity.screen_height || 2388);

    const gaid = acc?.gaid || identity.gaid || headers['app-gaid'] || deterministicUuid(`meesho_dev_${userIdNum || rawDigits || 'default'}`);
    const mixpanelDistinctId = acc?.mixpanel_distinct_id || deterministicUuid(`mixpanel_${userIdNum || rawDigits}`);
    const sessionId = headers['app-session-id'] || acc?.app_session_id || acc?.appSessionId || randomUUID();
    const shieldSessionId = acc?.shield_session_id || acc?.shieldSessionId || headers['shield-session-id'] || '';

    const createdMs = acc?.createdAt ? new Date(acc.createdAt).getTime() : (Date.now() - 4 * 60 * 1000);
    const baseMs = Number.isFinite(createdMs) ? createdMs : (Date.now() - 4 * 60 * 1000);

    const firstAppOpen = formatIsoNoMs(baseMs - 90_000);
    const installDate = formatIsoNoMs(baseMs - 75_000);
    const signupTime = formatIsoNoMs(baseMs - 30_000);
    const loggedOpen = formatIsoNoMs(Math.max(baseMs, Date.now() - 60_000));

    const usedHeap = (38 + Math.random() * 12).toFixed(4);
    const freeNative = (485 + Math.random() * 35).toFixed(4);
    const availHeap = (256 - Number(usedHeap)).toFixed(4);
    const dlSpeed = Number((450 + Math.random() * 350).toFixed(4));

    return {
        mixpanel_distinct_id: mixpanelDistinctId,
        app_version_code: 880,
        app_version_name: '30.0',
        brand,
        manufacturer: brand,
        model,
        os: 'Android',
        os_version: osVersion,
        hardware: 'qcom',
        primary_abi: 'armeabi-v7a',
        soc_manufacturer: 'unknown',
        soc_model: 'unknown',
        bluetooth_enabled: false,
        bluetooth_version: 'BLE',
        has_nfc: false,
        has_telephone: true,
        carrier: identity.carrier || '',
        screen_dpi: screenDpi,
        screen_width: screenWidth,
        screen_height: screenHeight,
        wifi_enabled: connType === 'WIFI',
        google_play_services: true,
        connection_quality: 'MODERATE',
        last_time_for_you_tab_clicked: loggedOpen,
        system_webview_version: '109.0.5414.118',
        user_context: 'User',
        resolution_factors: false,
        total_times_catalog_opened: 2.0,
        system_language: 'en',
        total_times_mobile_number_submit_clicked: 2.0,
        google_advertising_id: gaid,
        current_order_stage: 66,
        install_retargeting_conversion_type: 'null',
        first_app_open: firstAppOpen,
        spectrum: -1,
        install_agency: 'null',
        is_lqip_enabled: false,
        last_time_account_tab_clicked: signupTime,
        install_af_status: 'Organic',
        people_anonymous_id_mod_100: Number((userIdNum % 100).toFixed(1)),
        sign_up_revamp_variant: false,
        install_adgroup_id: 'null',
        user_language: 'ENGLISH',
        total_times_app_opened: 1.0,
        last_app_signup: signupTime,
        install_adset: 'null',
        install_campaign_id: 'null',
        leak_fix_v2_enabled: true,
        total_times_otp_submitted: 1.0,
        total_times_fcm_token_refreshed: 2.0,
        qc_enabled: true,
        total_times_for_you_tab_clicked: 1.0,
        total_times_product_clicked: 2.0,
        install_campaign: 'null',
        install_adset_id: 'null',
        connection_type: connType,
        install_af_dp: 'null',
        last_time_orders_tab_clicked: loggedOpen,
        install_adgroup: 'null',
        is_b2c_checkout: true,
        first_time_for_you_tab_clicked: loggedOpen,
        gamification_enabled: false,
        install_referrer: 'Google Play',
        install_http_referrer: 'null',
        checkout_type: 'Buy Now',
        total_times_orders_tab_clicked: 2.0,
        fcm_registered: true,
        total_startup_time: 3400 + Math.floor(Math.random() * 700),
        fcm_token_success_retry_count: 0.0,
        install_is_first_launch: true,
        has_af_deeplink: false,
        unique_userid: userIdNum,
        phone,
        first_app_signup: signupTime,
        session_id: sessionId,
        install_date: installDate,
        first_logged_app_open: loggedOpen,
        ontrimmemory_level: 20,
        install_source: 'null',
        last_app_open: loggedOpen,
        download_speed_in_kilo_bits: dlSpeed,
        shield_session_id: shieldSessionId,
        first_time_orders_tab_clicked: loggedOpen,
        package_installer_source: 'com.android.vending',
        total_times_account_tab_clicked: 1.0,
        first_time_account_tab_clicked: signupTime,
        lqip_bucket: 0,
        net_order_stage: 65,
        'Used Heap': usedHeap,
        'Native Heap Free Size': freeNative,
        'Available Heap': availHeap,
        'Memory Info Time': `${1 + Math.floor(Math.random() * 3)}ms`,
        'Heap Consumed Percent': String(Math.round((Number(usedHeap) / 256) * 100)),
        'Total Heap Size': '13.670876',
        'Max Heap Size': '256.0',
        'Native Heap Size': '1885.5195',
        'Native Heap Size in GB': '2',
        lib_version: '1',
        ...extra
    };
}

export interface MeeshoEventSpec {
    eventName: string;
    properties?: Record<string, any>;
    eventTime?: number;
}

/**
 * Sends analytics events to https://events.meeshoapi.com/api/1.0/events.
 * Best-effort: logs errors without interrupting checkout.
 */
export async function sendMeeshoEvents(
    specs: MeeshoEventSpec[],
    headers: Record<string, string>,
    acc: any,
    triggerType: 'IMMEDIATE' | 'BATCH' = 'IMMEDIATE'
): Promise<boolean> {
    if (!specs.length) return true;
    const userIdStr = String(acc?.user_id || acc?.userId || headers['app-user-id'] || '');
    if (!userIdStr) return false;

    const events = specs.map((spec, idx) => {
        const eventId = randomUUID().replace(/-/g, '');
        return {
            event_id: eventId,
            event_name: spec.eventName,
            user_id: userIdStr,
            event_time: spec.eventTime || (Date.now() + idx * 120),
            properties: buildEventBaseProperties(acc, headers, {
                ...(spec.properties || {}),
                meesho_analytics_event_id: eventId
            })
        };
    });

    const eventHeaders: Record<string, string> = {
        ...headers,
        'event-trigger-type': triggerType,
        // Real Meesho app sends okhttp/4.9.0 to events.meeshoapi.com (not Cronet)
        'user-agent': 'okhttp/4.9.0'
    };

    const payload = { events, user_id: userIdStr };
    const reqConfig = { headers: eventHeaders, timeout: 6000 };

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await axios.post(EVENTS_ENDPOINT, payload, reqConfig);
            // Real app always fires both v1 AND v2 events endpoints simultaneously
            axios.post(EVENTS_ENDPOINT_V2, payload, reqConfig).catch(() => {});
            console.log(`📊 Sent ${events.length} analytics event(s): ${specs.map(s => s.eventName).join(', ')}`);
            return true;
        } catch (err: any) {
            const isTransient = !err.response || ['ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT'].includes(err.code);
            if (attempt === 0 && isTransient) {
                await new Promise(r => setTimeout(r, 600));
                continue;
            }
            console.log(
                `📊 Analytics event notice (${specs.map(s => s.eventName).join(', ')}):`,
                err.response?.status,
                err.response?.data || err.message
            );
            return false;
        }
    }
    return false;
}

// ─── Juspay SDK Traffic Simulation ────────────────────────────────────────────
// Real Meesho app downloads these Juspay bundles from CDN during the ~8-10s
// SDK load window between paymentinfo #1 and #2. Meesho's proxy logs see these
// hits and use them as a signal the Juspay widget actually initialised.
const JUSPAY_ASSETS = [
    'https://assets.juspay.in/hyper/bundles/app/in.juspay.hyperapi/android/v1-index.bundle.zip',
    'https://assets.juspay.in/hyper/bundles/app/in.juspay.upiintent/4.8.6/android/v1-index.bundle.zip',
    'https://assets.juspay.in/hyper/bundles/config/in.juspay.godel.1.7.2/v1-config.zip',
    'https://assets.juspay.in/hyper/bundles/payments/in.juspay.ec/release/v1-config.zip',
    'https://assets.juspay.in/hyper/bundles/app/tracker/2.2.9/v1-tracker.zip',
    'https://assets.juspay.in/juspay/payments/in.juspay.ec/release/v1-config.zip',
    'https://assets.juspay.in/hyper/bundles/acs/in.juspay.godel.1.4.9/v1-acs.zip',
    'https://assets.juspay.in/juspay/hyper-os/in.juspay.hyperos/release/2.0rc1/3.6.21/v1-boot_loader.zip',
    'https://merchants.juspay.in/meeshoec/android/release/config.json',
    'https://merchants.juspay.in/meeshoec/android/release/release-config.js',
    'https://merchants.juspay.in/app/in.juspay.merchants/meeshoec/android/release/sdk_config.json',
];

const JUSPAY_ANALYTICS_URL = 'https://logs.juspay.in/godel/analytics';

/**
 * Simulates the Juspay SDK loading sequence:
 * 1. Fires GET requests to Juspay CDN bundle URLs (in parallel, like the real app)
 * 2. Sends a minimal analytics ping to logs.juspay.in/godel/analytics
 * This runs during the humanDelay() window between paymentinfo #1 and #2.
 * Best-effort — never throws, never blocks checkout.
 */
export async function simulateJuspaySDK(
    headers: Record<string, string>,
    acc: any
): Promise<void> {
    const sessionId = headers['app-session-id'] || randomUUID();

    // CDN headers: real app uses OkHttp (not Cronet) for asset downloads
    const cdnHeaders = {
        'user-agent': 'okhttp/4.9.0',
        'accept-encoding': 'gzip',
    };

    // Stagger asset downloads across the 7-10s window (real app does it in bursts)
    const assetFetches = JUSPAY_ASSETS.map((url, i) =>
        new Promise<void>(resolve => {
            setTimeout(() => {
                axios.get(url, { headers: cdnHeaders, timeout: 8000, responseType: 'arraybuffer' })
                    .catch(() => { })
                    .finally(resolve);
            }, i * 180 + Math.floor(Math.random() * 100));
        })
    );

    // Juspay analytics ping — minimal payload, real payload is encrypted
    const juspayAnalyticsPing = axios.post(
        JUSPAY_ANALYTICS_URL,
        {
            session_id: sessionId,
            merchant_id: 'meeshoec',
            client_id: 'meeshoec_android',
            order_id: '',
            payload: JSON.stringify({ event: 'sdk_init', sdk_version: '2.0.3', device: acc?.identity?.model || 'V2324' })
        },
        { headers: { ...cdnHeaders, 'content-type': 'application/json' }, timeout: 5000 }
    ).catch(() => { });

    await Promise.allSettled([...assetFetches, juspayAnalyticsPing]);
    console.log('🔧 Juspay SDK simulation complete');
}

// ─── AppsFlyer Event Simulation ───────────────────────────────────────────────
// Real Meesho app fires AppsFlyer events at every major funnel step.
// The endpoint is a simple GET — returns 2 bytes ("ok").
// Even without the devKey the HTTP hit registers in Meesho's proxy logs.
const AF_BASE = 'https://events.appsflyersdk.com';
const AF_APP_ID = 'com.meesho.supply';
const AF_BUILD = '6.16.2';

// Meesho's AppsFlyer dev key (from APK resources — public, not a secret)
const _AF_DEV_KEY = 'meesho_af_devkey_placeholder'; void _AF_DEV_KEY;

export async function simulateAppsFlyer(
    eventName: string,
    eventValue: Record<string, any>,
    acc: any,
    headers: Record<string, string>
): Promise<void> {
    try {
        const gaid = acc?.gaid || headers['app-gaid'] || '';
        const userId = String(acc?.user_id || '');
        const afHeaders = { 'user-agent': 'okhttp/4.9.0', 'accept-encoding': 'gzip' };

        await axios.post(
            `${AF_BASE}/api/v6.16/androidevent?app_id=${AF_APP_ID}&buildnumber=${AF_BUILD}`,
            {
                appsflyer_id: `${Date.now()}-${userId.slice(-6)}`,
                advertising_id: gaid,
                eventName,
                eventValue: JSON.stringify(eventValue),
                customer_user_id: userId,
                currency: 'INR',
                is_first_launch: false,
                af_events_api: true,
            },
            { headers: afHeaders, timeout: 5000 }
        ).catch(() => { });
    } catch { }
}

