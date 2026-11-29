const crypto = require('crypto');
const { db } = require('./db/turso');
const { sendMail } = require('./mailer');
const { unsubscribeSig } = require('./middleware/session');
const { loadUserData } = require('./routes/db');

const API_BASE_URL = (process.env.API_BASE_URL || 'https://api.yehsqn.com').replace(/\/+$/, '');
const LOGO_URL = `${API_BASE_URL}/email/logo.png`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const unsubscribeUrl = (uid) =>
  `${API_BASE_URL}/api/auth/unsubscribe?type=backup&u=${encodeURIComponent(uid)}&s=${unsubscribeSig(uid)}`;

/** "2026-11-29" → "29 Kasım 2026" */
const trDate = (dateStr) =>
  new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${dateStr}T00:00:00Z`));

function backupHtml({ dateLabel, fileName, paymentCount, unsub }) {
  const font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  return `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><title>BillBeat yedeğin</title></head>
<body style="margin:0;padding:0;background:#f2f3f5">
<div style="display:none;max-height:0;overflow:hidden">${dateLabel} tarihli BillBeat yedeğin ektedir.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f3f5">
<tr><td align="center" style="padding:28px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:${font}">
    <tr><td align="center" style="background:#111318;padding:26px 24px">
      <img src="${LOGO_URL}" width="64" height="64" alt="BillBeat" style="display:block;border:0;border-radius:14px">
    </td></tr>
    <tr><td style="padding:30px 28px 8px;color:#111318">
      <h1 style="margin:0 0 10px;font-size:22px;line-height:1.3;font-weight:700">Yedeğin hazır</h1>
      <p style="margin:0;font-size:15px;line-height:1.6;color:#3d4250">Merhaba, BillBeat verilerinin güncel yedeğini bu e-postanın ekine koyduk. Telefonunu değiştirsen ya da bir şeyler ters gitse bile kayıtların güvende.</p>
    </td></tr>
    <tr><td style="padding:18px 28px 6px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7f9;border:1px solid #e6e8ec;border-radius:12px">
        <tr><td style="padding:16px 18px;font-size:14px;line-height:1.7;color:#3d4250">
          <div><span style="color:#8a8f9c">Tarih:</span> <strong style="color:#111318">${dateLabel}</strong></div>
          <div><span style="color:#8a8f9c">Ödeme kaydı:</span> <strong style="color:#111318">${paymentCount}</strong></div>
          <div><span style="color:#8a8f9c">Ek dosya:</span> <strong style="color:#111318;word-break:break-all">${fileName}</strong></div>
        </td></tr>
      </table>
    </td></tr>
    <tr><td style="padding:20px 28px 4px;color:#111318">
      <p style="margin:0 0 8px;font-size:15px;font-weight:700">Nasıl geri yüklerim?</p>
      <p style="margin:0;font-size:14px;line-height:1.7;color:#3d4250">1. Ek dosyayı telefonuna ya da bilgisayarına indir.<br>2. BillBeat'te <strong>Ayarlar → Veri Yönetimi &amp; Yedekleme</strong> bölümünü aç.<br>3. <strong>Yedekten Geri Yükle</strong> deyip bu dosyayı seç.</p>
    </td></tr>
    <tr><td style="padding:20px 28px 28px">
      <p style="margin:0;padding:12px 14px;background:#fff6e5;border-radius:10px;font-size:13px;line-height:1.6;color:#7a5200">Bu dosyada finansal kayıtların var. Kimseyle paylaşma.</p>
    </td></tr>
    <tr><td style="padding:18px 28px;border-top:1px solid #eceef1;font-size:12px;line-height:1.6;color:#8a8f9c">
      Yedek yalnızca verilerin değiştiğinde gönderilir. İstemiyorsan <a href="${unsub}" style="color:#8a8f9c;text-decoration:underline">yedek e-postalarını kapat</a>.<br>BillBeat · Ödeme ve fatura takibi
    </td></tr>
  </table>
</td></tr>
</table>
</body></html>`;
}

function sendBackupMail(user, content, dateStr, paymentCount) {
  const unsub = unsubscribeUrl(user.id);
  const dateLabel = trDate(dateStr);
  const fileName = `billbeat-yedek-${dateStr}.json`;
  return sendMail({
    to: user.email,
    subject: `BillBeat yedeğin hazır (${dateLabel})`,
    html: backupHtml({ dateLabel, fileName, paymentCount, unsub }),
    text: `Merhaba,\n\nBillBeat verilerinin güncel yedeği ektedir (${dateLabel}, ${paymentCount} ödeme kaydı).\n\nGeri yüklemek için: dosyayı indir, BillBeat'te Ayarlar → Veri Yönetimi & Yedekleme bölümünü aç ve "Yedekten Geri Yükle" ile bu dosyayı seç.\n\nBu dosyada finansal kayıtların var, kimseyle paylaşma.\n\nYedek e-postalarını kapat: ${unsub}`,
    attachments: [{ filename: fileName, content: Buffer.from(content, 'utf8') }],
    bulk: true, // Gmail'in günlük sınırını korumak için önce Resend
    unsubscribeUrl: unsub,
  });
}

/** Verisi olan ve yedeği açık kullanıcılara, son gönderimden sonra değişiklik varsa yedek e-postası atar. */
async function runEmailBackups() {
  const users = (await db.execute(`SELECT id, email, email_backup_hash FROM users
    WHERE COALESCE(email_backup_enabled, 1) = 1 AND COALESCE(email_verified, 1) = 1 AND COALESCE(is_banned, 0) = 0`)).rows;

  const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(new Date());
  let sent = 0;
  let failed = 0;

  for (const user of users) {
    try {
      const data = await loadUserData(user.id);
      if (data.payments.length === 0 && Object.keys(data.dailyIncomes).length === 0) continue;

      const hash = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
      if (hash === user.email_backup_hash) continue;

      const content = JSON.stringify({ exportDate: new Date().toISOString(), ...data }, null, 2);
      if (await sendBackupMail(user, content, dateStr, data.payments.length)) {
        await db.execute({ sql: 'UPDATE users SET email_backup_hash = ? WHERE id = ?', args: [hash, user.id] });
        sent++;
      } else {
        failed++; // özet güncellenmez, ertesi gece yeniden denenir
      }
      await sleep(700); // e-posta sağlayıcısının gönderim hızı sınırına takılmamak için
    } catch (err) {
      failed++;
      console.error(`[BACKUP] ${user.id} yedeklenemedi:`, err.message);
    }
  }

  console.log(`[BACKUP] Gece yedeği: ${sent} gönderildi, ${failed} başarısız, ${users.length} kullanıcı tarandı.`);
  return { sent, failed };
}

module.exports = { runEmailBackups, backupHtml, trDate };
