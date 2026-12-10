export function queueProductMail(db, productId) {
  return db.prepare(`INSERT OR IGNORE INTO product_notifications(product_id, recipient)
    SELECT ?, lower(trim(email)) FROM organizations WHERE approved = 1 AND trim(email) <> ''`).bind(productId);
}

export async function sendProductMail(env) {
  if (env.DEMO_DB || !env.DB || !env.PRODUCT_MAIL || !env.PRODUCT_MAIL_FROM) return;
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  // A stale claim might already have reached the provider. Avoid sending it again.
  await db.prepare(`UPDATE product_notifications SET status = 'uncertain', error = 'delivery_unconfirmed'
    WHERE status = 'sending' AND last_attempt < ?`).bind(now - 900).run();
  const { results } = await db.prepare(`SELECT n.product_id, n.recipient, p.name, d.offered_quantity AS stock, p.unit, p.expires, p.kind, s.name AS site, n.status
    FROM product_notifications n JOIN products p ON p.id = n.product_id JOIN product_details d ON d.product_id = p.id JOIN pickup_sites s ON s.id = p.site
    WHERE n.status = 'pending' ORDER BY n.product_id LIMIT 20`).all();
  for (const mail of results) {
    const key = [mail.product_id, mail.recipient];
    const claimed = await db.prepare(`UPDATE product_notifications
      SET status = 'sending', attempts = attempts + 1, last_attempt = ?
      WHERE product_id = ? AND recipient = ? AND status = 'pending' RETURNING product_id`).bind(now, ...key).first();
    if (!claimed) continue;
    const permitted = await db.prepare('SELECT 1 FROM organizations WHERE approved = 1 AND lower(trim(email)) = ? LIMIT 1')
      .bind(mail.recipient).first();
    if (!permitted) {
      await db.prepare("UPDATE product_notifications SET status = 'failed', error = 'recipient_inactive' WHERE product_id = ? AND recipient = ?")
        .bind(...key).run();
      continue;
    }
    try {
      const text = [
        'たべつなに新しい食材が登録されました。', '',
        '商品名：' + mail.name, '提供数量：' + mail.stock + mail.unit,
        mail.kind + '：' + mail.expires, '引き取り場所：' + mail.site, '',
        '食材の詳細・ご予約は、たべつなシステムからご確認ください。',
        'https://tabetsuna.kodomojyanaimon.workers.dev/', '',
        '※食材は先着順です。なくなり次第終了となります。'
      ].join('\n');
      await env.PRODUCT_MAIL.send({
        from: env.PRODUCT_MAIL_FROM, to: mail.recipient,
        subject: '【たべつな】新しい食材が登録されました', text
      });
    } catch {
      await db.prepare("UPDATE product_notifications SET status = 'failed', error = 'provider_error' WHERE product_id = ? AND recipient = ?")
        .bind(...key).run();
      continue;
    }
    await db.prepare("UPDATE product_notifications SET status = 'sent', sent_at = ?, error = NULL WHERE product_id = ? AND recipient = ?")
      .bind(Math.floor(Date.now() / 1000), ...key).run();
  }
}
