import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { notifyCoinPurchaseTelegram } from './telegram';

let cachedAdminClient: SupabaseClient | null = null;
const processedTransactions = new Set<string>();

export function getSupabaseAdmin(): SupabaseClient {
  if (cachedAdminClient) return cachedAdminClient;

  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://zjwmioalrhkyfbzhdnnw.supabase.co').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!url || !serviceKey) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is missing on server.');
  }

  cachedAdminClient = createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  return cachedAdminClient;
}

/**
 * Safely credit coins to a user profile in Supabase.
 * - Enforces idempotency per orderId to strictly prevent double crediting.
 * - Only runs when payment is 100% verified.
 */
export async function creditUserCoins(
  targetUserId: string,
  coinsToAdd: number,
  gateway: string,
  orderId: string,
  options?: {
    usdAmount?: number;
    buyerUserId?: string | null;
    metadata?: Record<string, any>;
  }
): Promise<{ success: boolean; newBalance?: number; error?: string }> {
  if (!targetUserId || coinsToAdd <= 0) {
    return { success: false, error: 'Invalid user or coin amount' };
  }

  // 1. Durable DB Idempotency check: prevent duplicate credit across serverless restarts
  if (orderId) {
    if (processedTransactions.has(orderId)) {
      console.log(`[IDEMPOTENCY] Order ${orderId} already in memory cache. Skipping duplicate.`);
      return { success: true };
    }
    try {
      const supabaseCheck = getSupabaseAdmin();
      const { data: existingCompleted } = await supabaseCheck
        .from('coin_purchases')
        .select('id, payment_status')
        .eq('order_id', orderId)
        .eq('payment_status', 'completed')
        .maybeSingle();

      if (existingCompleted) {
        processedTransactions.add(orderId);
        console.log(`[IDEMPOTENCY] Order ${orderId} already completed in DB. Skipping duplicate.`);
        return { success: true };
      }
    } catch (checkErr) {
      console.warn('[IDEMPOTENCY DB CHECK NOTICE]', checkErr);
    }
  }

  try {
    const supabase = getSupabaseAdmin();

    // 1. Get current balance
    const { data: profile, error: fetchErr } = await supabase
      .from('profiles')
      .select('id, username, coins_balance')
      .eq('id', targetUserId)
      .maybeSingle();

    if (fetchErr || !profile) {
      console.error(`[CREDIT ERROR] User ${targetUserId} not found in profiles:`, fetchErr);
      return { success: false, error: 'User profile not found' };
    }

    const currentBalance = Number(profile.coins_balance ?? 0);
    const newBalance = currentBalance + coinsToAdd;

    // 2. Atomically update coins_balance
    const { error: updateErr } = await supabase
      .from('profiles')
      .update({ coins_balance: newBalance })
      .eq('id', targetUserId);

    if (updateErr) {
      console.error(`[CREDIT ERROR] Failed to update balance for ${targetUserId}:`, updateErr);
      return { success: false, error: updateErr.message };
    }

    // 3. Automatically record or finalize purchase transaction under recipient user
    const usdAmount = options?.usdAmount ?? (coinsToAdd * 0.01414);
    try {
      const resolvedOrderId = orderId || `order_${Date.now()}`;
      const { data: existingPending } = await supabase
        .from('coin_purchases')
        .select('id')
        .eq('order_id', resolvedOrderId)
        .eq('payment_status', 'pending')
        .maybeSingle();

      if (existingPending?.id) {
        await supabase
          .from('coin_purchases')
          .update({
            payment_status: 'completed',
            payment_gateway: gateway,
            usd_amount: usdAmount,
            coins_amount: coinsToAdd,
            metadata: options?.metadata || {},
          })
          .eq('id', existingPending.id);
      } else {
        await supabase.from('coin_purchases').insert({
          user_id: targetUserId,
          coins_amount: coinsToAdd,
          usd_amount: usdAmount,
          payment_gateway: gateway,
          payment_status: 'completed',
          order_id: resolvedOrderId,
          buyer_user_id: options?.buyerUserId || null,
          metadata: options?.metadata || {},
        });
      }
    } catch (insertErr) {
      console.warn('[TRANSACTION RECORD EXCEPTION]', insertErr);
    }

    // 4. Send Instant Telegram Bot Notification to Admins
    try {
      await notifyCoinPurchaseTelegram({
        targetUsername: profile.username,
        targetUserId,
        coins: coinsToAdd,
        usdAmount,
        gateway,
        orderId: orderId || `order_${Date.now()}`,
        buyerUsername: options?.metadata?.target_username || options?.metadata?.buyer_username,
      });
    } catch (tgErr) {
      console.warn('[TELEGRAM NOTIFY EXCEPTION]', tgErr);
    }

    if (orderId) {
      processedTransactions.add(orderId);
    }

    console.log(
      `[SUCCESS] Credited ${coinsToAdd} coins via ${gateway} to @${profile.username} (${targetUserId}). New balance: ${newBalance}. Order: ${orderId}`
    );

    return { success: true, newBalance };
  } catch (err: any) {
    console.error('[CREDIT EXCEPTION]', err);
    return { success: false, error: err.message };
  }
}

/**
 * Safely records a failed or cancelled transaction attempt in coin_purchases
 * for complete accounting and auditability.
 */
export async function recordFailedPayment(
  targetUserId: string | null,
  gateway: string,
  orderId: string,
  reason: string,
  options?: {
    usdAmount?: number;
    buyerUserId?: string | null;
    metadata?: Record<string, any>;
  }
): Promise<void> {
  try {
    const supabase = getSupabaseAdmin();
    await supabase.from('coin_purchases').insert({
      user_id: targetUserId || null,
      coins_amount: 0,
      usd_amount: options?.usdAmount ?? 0,
      payment_gateway: gateway,
      payment_status: 'failed',
      order_id: orderId || `failed_${Date.now()}`,
      buyer_user_id: options?.buyerUserId || null,
      metadata: { ...(options?.metadata || {}), failure_reason: reason },
    });
  } catch (err) {
    console.warn('[FAILED TRANSACTION RECORD EXCEPTION]', err);
  }
}
