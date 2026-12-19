import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { getSupabaseAdmin } from '@/lib/server/supabaseAdmin';

const ANDROID_PACKAGE_NAME = 'com.zevapp.app';

/**
 * Generates a Google OAuth2 access token from GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
 * using RS256 JWT assertion (zero extra npm dependencies).
 */
async function getGooglePlayAccessToken(serviceAccountJson: string): Promise<string> {
  const sa = JSON.parse(serviceAccountJson);
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  ).toString('base64url');

  const signInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signInput);
  const signature = signer.sign(sa.private_key, 'base64url');

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${signInput}.${signature}`,
    }).toString(),
  });

  const tokenData = await tokenRes.json();
  if (!tokenData.access_token) {
    throw new Error(tokenData.error_description || 'Failed to obtain Google Play OAuth token');
  }
  return tokenData.access_token;
}

/**
 * Server-Side Store Purchase Verification Endpoint (Google Play & Apple App Store).
 * Never credits coins without cryptographic / store-API verification.
 */
export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return NextResponse.json({ success: false, error: 'Authentication required.' }, { status: 401 });
    }

    const supabase = getSupabaseAdmin();
    const { data: userData, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !userData?.user) {
      return NextResponse.json({ success: false, error: 'Invalid session.' }, { status: 401 });
    }

    const userId = userData.user.id;
    const body = await req.json();
    const platform = (body.platform || '').toString().toLowerCase().trim();
    const productId = (body.productId || '').toString().trim();
    const packageKey = (body.packageKey || '').toString().trim();
    const transactionId = (body.transactionId || '').toString().trim();
    const purchaseToken = (body.purchaseToken || body.receiptData || '').toString().trim();

    if (!platform || !productId || !purchaseToken) {
      return NextResponse.json(
        { success: false, error: 'platform, productId, and purchaseToken/receiptData are required.' },
        { status: 400 }
      );
    }

    let verifiedTxId = transactionId;
    let gatewayLabel = 'Store IAP';
    let verificationMetadata: Record<string, any> = {};

    if (platform === 'android') {
      gatewayLabel = 'Google Play';
      const saJson = (process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '').trim();
      if (!saJson) {
        return NextResponse.json(
          {
            success: false,
            error: 'Google Play Developer API credentials are not configured on server.',
          },
          { status: 503 }
        );
      }

      const accessToken = await getGooglePlayAccessToken(saJson);
      const verifyUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PACKAGE_NAME}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;
      const gpRes = await fetch(verifyUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const gpData = await gpRes.json();

      if (!gpRes.ok) {
        return NextResponse.json(
          { success: false, error: gpData.error?.message || 'Google Play verification failed.' },
          { status: 400 }
        );
      }

      // purchaseState: 0 = Purchased, 1 = Canceled, 2 = Pending
      if (gpData.purchaseState !== 0) {
        return NextResponse.json(
          {
            success: false,
            pending: gpData.purchaseState === 2,
            error:
              gpData.purchaseState === 2
                ? 'Google Play payment is still pending.'
                : 'Google Play purchase was cancelled or invalid.',
          },
          { status: 402 }
        );
      }

      verifiedTxId = (gpData.orderId || transactionId || purchaseToken).toString();
      verificationMetadata = {
        google_order_id: gpData.orderId,
        purchase_time_millis: gpData.purchaseTimeMillis,
        purchase_type: gpData.purchaseType,
      };
    } else if (platform === 'ios') {
      gatewayLabel = 'Apple App Store';
      const appleSharedSecret = (process.env.APPLE_SHARED_SECRET || '').trim();
      const verifyPayload: Record<string, any> = {
        'receipt-data': purchaseToken,
        'exclude-old-transactions': true,
      };
      if (appleSharedSecret) {
        verifyPayload.password = appleSharedSecret;
      }

      const verifyApple = async (url: string) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(verifyPayload),
        });
        return res.json();
      };

      let appleRes = await verifyApple('https://buy.itunes.apple.com/verifyReceipt');
      // Status 21007 means sandbox receipt sent to production URL
      if (appleRes?.status === 21007) {
        appleRes = await verifyApple('https://sandbox.itunes.apple.com/verifyReceipt');
      }

      if (appleRes?.status !== 0) {
        return NextResponse.json(
          { success: false, error: `Apple receipt verification failed (status ${appleRes?.status ?? 'unknown'}).` },
          { status: 400 }
        );
      }

      const inAppList = appleRes.receipt?.in_app || appleRes.latest_receipt_info || [];
      const matched = Array.isArray(inAppList)
        ? inAppList.find((item: any) => item.product_id === productId && (!transactionId || item.transaction_id === transactionId))
        : null;

      if (!matched) {
        return NextResponse.json(
          { success: false, error: 'Product transaction not found in Apple receipt.' },
          { status: 400 }
        );
      }

      verifiedTxId = (matched.transaction_id || transactionId).toString();
      verificationMetadata = {
        apple_transaction_id: matched.transaction_id,
        apple_original_transaction_id: matched.original_transaction_id,
        environment: appleRes.environment,
      };
    } else {
      return NextResponse.json({ success: false, error: 'Unsupported store platform.' }, { status: 400 });
    }

    // Atomically credit via service_role RPC
    const { data: rpcRes, error: rpcErr } = await supabase.rpc('credit_store_iap_coins', {
      p_user_id: userId,
      p_transaction_id: verifiedTxId,
      p_product_id: productId,
      p_package_key: packageKey || productId,
      p_gateway: gatewayLabel,
      p_metadata: verificationMetadata,
    });

    if (rpcErr || !rpcRes?.success) {
      return NextResponse.json(
        { success: false, error: rpcErr?.message || rpcRes?.error || 'Failed to credit verified purchase.' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      alreadyProcessed: rpcRes.already_processed === true,
      coinsCredited: rpcRes.coins_credited ?? 0,
      newBalance: rpcRes.new_balance,
      transactionId: verifiedTxId,
    });
  } catch (err: any) {
    console.error('[Verify Store IAP Error]', err);
    return NextResponse.json(
      { success: false, error: err.message || 'Store verification failed.' },
      { status: 500 }
    );
  }
}
