/**
 * ══════════════════════════════════════════════════════════
 * /api/send-otp — Envoi SMS OTP via Africa's Talking
 * Remplace : Supabase Edge Function "send-otp"
 * ══════════════════════════════════════════════════════════
 * Body : { phone: "+22961000000" }
 * Stockage : Cloudflare KV (TTL 5 minutes)
 * Provider : Africa's Talking (recommandé Bénin) ou Infobip
 * ──────────────────────────────────────────────────────────
 */

const CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type':                 'application/json',
};

const OTP_TTL_SECONDS = 300; // 5 minutes

/** Générer un code OTP à 6 chiffres */
function generateOTP() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

/** Normaliser le numéro de téléphone pour l'Afrique de l'Ouest */
function normalizeBeninPhone(phone) {
    let p = phone.replace(/[\s\-()]/g, '');
    // Ajouter +229 si numéro local béninois (8 chiffres)
    if (/^[0-9]{8}$/.test(p)) p = '+229' + p;
    // Ajouter + si manquant
    if (/^229[0-9]{8}$/.test(p)) p = '+' + p;
    return p;
}

/**
 * Envoyer SMS via Africa's Talking API
 * Sandbox gratuit sur africastalking.com
 */
async function sendViaSMS_AT(phone, code, env) {
    const username = env.SMS_USERNAME || 'sandbox';
    const apiKey   = env.SMS_API_KEY;
    const from     = env.SMS_SENDER_ID || 'BeninFoncier';

    if (!apiKey) throw new Error('SMS_API_KEY non configuré');

    const message = `Votre code de vérification Bénin Foncier : ${code}\nValable 5 minutes. Ne partagez jamais ce code.`;

    const body = new URLSearchParams({
        username,
        to:      phone,
        message,
        from,
    });

    const resp = await fetch(
        username === 'sandbox'
            ? 'https://api.sandbox.africastalking.com/version1/messaging'
            : 'https://api.africastalking.com/version1/messaging',
        {
            method:  'POST',
            headers: {
                'Accept':       'application/json',
                'Content-Type': 'application/x-www-form-urlencoded',
                'apiKey':       apiKey,
            },
            body: body.toString(),
        }
    );

    if (!resp.ok) {
        const err = await resp.text();
        throw new Error(`AT SMS API error ${resp.status}: ${err}`);
    }

    const result = await resp.json();
    const msgStatus = result?.SMSMessageData?.Recipients?.[0]?.status;
    if (msgStatus && msgStatus !== 'Success') {
        throw new Error(`AT delivery failed: ${msgStatus}`);
    }

    return true;
}

export async function onRequestOptions() {
    return new Response(null, { headers: CORS });
}

export async function onRequestPost(context) {
    const { request, env } = context;

    if (!env.OTP_STORE) {
        // KV non configuré → mode dégradé (toast côté client déjà prévu)
        return new Response(
            JSON.stringify({ sent: false, error: 'OTP_STORE KV non configuré', degraded: true }),
            { status: 200, headers: CORS }
        );
    }

    let body;
    try { body = await request.json(); } catch {
        return new Response(JSON.stringify({ error: 'JSON invalide' }), { status: 400, headers: CORS });
    }

    const rawPhone = body?.phone;
    if (!rawPhone) {
        return new Response(JSON.stringify({ error: 'phone requis' }), { status: 400, headers: CORS });
    }

    const phone = normalizeBeninPhone(rawPhone);

    // ── Rate limiting : 1 OTP / minute par numéro ──────────
    const rateLimitKey = `ratelimit:${phone}`;
    const rateLimitHit = await env.OTP_STORE.get(rateLimitKey);
    if (rateLimitHit) {
        return new Response(
            JSON.stringify({ sent: false, error: 'Trop de demandes. Attendez 1 minute.' }),
            { status: 429, headers: CORS }
        );
    }

    const code   = generateOTP();
    const kvKey  = `otp:${phone}`;

    // Stocker OTP dans KV (TTL 5 min)
    await env.OTP_STORE.put(kvKey, code, { expirationTtl: OTP_TTL_SECONDS });

    // Rate limit (TTL 60s)
    await env.OTP_STORE.put(rateLimitKey, '1', { expirationTtl: 60 });

    // ── Envoi SMS ──────────────────────────────────────────
    let smsSent = false;
    let smsError = null;

    try {
        await sendViaSMS_AT(phone, code, env);
        smsSent = true;
    } catch (e) {
        smsError = e.message;
        console.error('SMS send failed:', e.message);
        // NON BLOQUANT : le code est stocké en KV, le client peut utiliser le fallback
    }

    // En dev/sandbox : logguer le code (à supprimer en production)
    if (env.ENVIRONMENT !== 'production') {
        console.log(`[DEV] OTP pour ${phone} : ${code}`);
    }

    return new Response(
        JSON.stringify({
            sent:     smsSent,
            phone:    phone.replace(/(\+\d{3})\d+(\d{2})/, '$1****$2'), // masqué
            degraded: !smsSent,
            ...(smsError && env.ENVIRONMENT !== 'production' ? { debug: smsError } : {}),
        }),
        { headers: CORS }
    );
}
