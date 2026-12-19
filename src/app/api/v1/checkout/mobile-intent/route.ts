import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { getSupabaseAdmin } from '@/lib/server/supabaseAdmin';

const stripeSecretKey = (process.env.STRIPE_SECRET_KEY || '').trim();
const stripe = new Stripe(stripeSecretKey, {
  apiVersion: '2025-01-27.acacia' as any,
});

/**
 * Authenticated Mobile PaymentIntent endpoint for ZEV Native App.
 * - Verifies Supabase Bearer JWT from the authenticated mobile user.
 * - Fetches the authoritative coin_packages row from Supabase (never trusts client prices).
 * - Creates a pending coin_purchases record and a Stripe PaymentIntent.
 */
export async function POST(req: NextRequest) {
  try {
    if (!stripeSecretKey) {
      return NextResponse.json(
        { success: false, error: 'Stripe secret key is not configured on server.' },
        { status: 500 }
      );
    }

    const authHeader = req.headers.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return NextResponse.json(
        { success: false, error: 'Authentication required.' },
        { status: 401 }
      );
    }

    const supabase = getSupabaseAdmin();
    const { data: userData, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !userData?.user) {
      return NextResponse.json(
        { success: false, error: 'Invalid or expired session.' },
        { status: 401 }
      );
    }

    const user = userData.user;
    const body = await req.json();
    const packageId = (body.package_id || body.packageId || '').toString().trim();
    const gateway = (body.gateway || 'Stripe Native').toString().trim();
    const idempotencyKey = (body.idempotency_key || body.idempotencyKey || '').toString().trim();

    if (!packageId) {
      return NextResponse.json(
        { success: false, error: 'package_id is required.' },
        { status: 400 }
      );
    }

    // Fetch authoritative package from Supabase
    const { data: pkg, error: pkgErr } = await supabase
      .from('coin_packages')
      .select('*')
      .eq('id', packageId)
      .eq('is_active', true)
      .maybeSingle();

    if (pkgErr || !pkg) {
      return NextResponse.json(
        { success: false, error: 'Selected coin package is unavailable.' },
        { status: 404 }
      );
    }

    const baseCoins = Number(pkg.coins ?? 0);
    const bonusCoins = Number(pkg.bonus_coins ?? 0);
    const totalCoins = baseCoins + bonusCoins;
    const usdAmount = Number(pkg.usd_price ?? 0);
    const currency = (pkg.currency || 'usd').toString().toLowerCase();

    if (totalCoins <= 0 || usdAmount <= 0) {
      return NextResponse.json(
        { success: false, error: 'Invalid package configuration on server.' },
        { status: 400 }
      );
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('username')
      .eq('id', user.id)
      .maybeSingle();

    const username = profile?.username || user.id;
    const orderId = `ZEV-APP-${Date.now().toString().slice(-8)}-${Math.random()
      .toString(36)
      .substring(2, 6)
      .toUpperCase()}`;
    const amountInCents = Math.round(usdAmount * 100);

    const paymentIntent = await stripe.paymentIntents.create(
      {
        amount: amountInCents,
        currency,
        automatic_payment_methods: { enabled: true },
        description: `ZEV Coins: ${totalCoins.toLocaleString()} Coins for @${username}`,
        metadata: {
          target_user_id: user.id,
          target_username: username,
          buyer_user_id: user.id,
          package_id: packageId,
          coins: totalCoins.toString(),
          base_coins: baseCoins.toString(),
          bonus_coins: bonusCoins.toString(),
          order_id: orderId,
          gateway,
          source: 'zev_mobile_native',
        },
      },
      idempotencyKey ? { idempotencyKey } : undefined
    );

    // Record pending purchase order for tracking & recovery
    try {
      await supabase.from('coin_purchases').insert({
        user_id: user.id,
        buyer_user_id: user.id,
        coins_amount: totalCoins,
        usd_amount: usdAmount,
        payment_gateway: gateway,
        payment_status: 'pending',
        order_id: orderId,
        metadata: {
          package_id: packageId,
          payment_intent_id: paymentIntent.id,
          base_coins: baseCoins,
          bonus_coins: bonusCoins,
          source: 'zev_mobile_native',
        },
      });
    } catch (insertErr) {
      console.warn('[Mobile Intent] Pending order insert notice:', insertErr);
    }

    return NextResponse.json({
      success: true,
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      orderId,
      amount: usdAmount,
      currency: currency.toUpperCase(),
      coins: totalCoins,
      baseCoins,
      bonusCoins,
    });
  } catch (err: any) {
    console.error('[Mobile Create PaymentIntent Error]', err);
    return NextResponse.json(
      { success: false, error: err.message || 'Payment intent creation failed.' },
      { status: 500 }
    );
  }
}
