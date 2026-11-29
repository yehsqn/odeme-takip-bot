const path = require('path');
// Try local .env first, then parent dir (for local dev with root .env)
require('dotenv').config({ path: path.resolve(__dirname, '.env') });
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const http = require('http');
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { initDb } = require('./db/turso');
const { initWebSocket } = require('./websocket');
const { initCron } = require('./cron');

const authRoutes = require('./routes/auth');
const paymentRoutes = require('./routes/payments');
const settingsRoutes = require('./routes/settings');
const incomeRoutes = require('./routes/income');
const subscriptionRoutes = require('./routes/subscription');
const dbRoutes = require('./routes/db');
const backupRoutes = require('./routes/backup');
const aiRoutes = require('./routes/ai');
const notificationRoutes = require('./routes/notifications');
const customerProfileRoutes = require('./routes/customer-profile');
const feedbackRoutes = require('./routes/feedback');
const { requireAuth } = require('./middleware/session');
const { db } = require('./db/turso');
const exchangeRoutes = require('./routes/exchange');
const gameRoutes = require('./routes/game');
const walletsRoutes = require('./routes/wallets');
const portfolioRoutes = require('./routes/portfolio');
const socialRoutes = require('./routes/social');
const adminRoutes = require('./routes/admin');
const notesRoutes = require('./routes/notes');

const app = express();
const PORT = process.env.PORT || process.env.API_PORT || 4000;

// ── Güvenlik Önlemleri ──────────────────────────────────────────
// Sunucu teknolojisini gizle
app.disable('x-powered-by');
// Render bir vekil sunucunun arkasında: gerçek kullanıcı IP'si için (istek sınırlayıcı kişi başına çalışsın)
app.set('trust proxy', 1);

// Temel Güvenlik HTTP Başlıkları (XSS, Clickjacking, MIME sniffing engelleme)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Middleware
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'capacitor://localhost',
  'ionic://localhost',
  'https://localhost',
];

const isAllowedOrigin = (origin) => {
  if (!origin) return true; // Mobil uygulama (Capacitor), Electron ve sunucular arası çağrılar
  if (allowedOrigins.includes(origin)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (/\.yehsqn\.com$/.test(origin) || origin === 'https://yehsqn.com') return true;
  if (/\.paypulse\.(app|com)$/.test(origin)) return true;
  if (origin === 'null' || origin.startsWith('file:')) return true; // Masaüstü exe sayfayı yerel dosyadan açar
  return false;
};

app.use(cors({
  origin: function(origin, callback) {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }
    // Tanımadığımız sitelere CORS başlığı verilmez; tarayıcı yanıtı o sitenin koduna göstermez.
    return callback(null, false);
  },
  credentials: true
}));
app.use(express.json({ limit: '10mb' }));

// Genel API Rate limiting (DoS önleme)
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  skip: (req) => req.path.startsWith('/exchange/raw/'),
  message: { success: false, error: 'Çok fazla istek gönderildi. Lütfen bir süre sonra tekrar deneyin.' }
});
app.use('/api/', limiter);

// Kur panosu dakikada birkaç istek atar ve yanıtlar önbellekten döner: genel sınırı tüketmesin, kendi sınırı olsun
app.use('/api/exchange/raw/', rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false }));

// Giriş ve Şifre rotaları için Katı Rate Limiting (Brute-force / Şifre tahmin saldırılarını engelleme)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 dakika
  max: Number(process.env.AUTH_RATE_MAX) || 20, // 15 dakikada en fazla 20 deneme (IP başına)
  message: { success: false, error: 'Çok fazla giriş denemesi yapıldı. Güvenliğiniz için lütfen 15 dakika bekleyin.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// E-posta şablonlarındaki logo (e-posta istemcileri SVG göstermez, PNG gerekir)
app.get('/email/logo.png', (req, res) => {
  res.set('Cache-Control', 'public, max-age=604800');
  res.sendFile(path.join(__dirname, 'assets', 'email-logo.png'));
});

// Kök karşılama ve Uyanık tutma (Keep-Alive / Cron) rotası
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    message: 'BillBeat API aktif',
    timestamp: new Date().toISOString()
  });
});

// Health check & ping (UptimeRobot ve dış servisler için)
// push: bildirim altyapısının durumu (yalnızca 'ok' ya da hata türü; gizli bilgi yok)
app.get('/health', (req, res) => {
  const { pushConfigured, pushError } = require('./push');
  res.json({ ok: true, ts: Date.now(), push: pushConfigured() ? 'ok' : pushError() });
});
app.get('/ping', (req, res) => res.send('pong'));

// Kod/şifre deneme uçları: kaba kuvvete karşı katı sınır
for (const route of ['login', 'register', 'google', 'apple', 'verify-pin', 'verify-income-password', 'forgot-password',
  'verify-reset-code', 'reset-password', 'verify-email', 'verify-link', 'resend-verification', 'delete-account', 'change-password']) {
  app.use(`/api/auth/${route}`, authLimiter);
}

// Hata kayıtları için ayrı sınır (anonim gönderilebildiği için)
const errorLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });

// Oturum doğrulama: /api altındaki her uç (giriş/kayıt/kurlar/webhook hariç) geçerli token ister
app.use('/api', requireAuth);

// AI uçları ücretli (Gemini): kullanıcı başına saatlik sınır, kota kötüye kullanılamasın
const aiLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => `u:${req.authUserId || 'anon'}`,
  // Kalan hak sorgusu Gemini'ye gitmez; sohbet ekranı her açılışta çağırır
  skip: (req) => req.method === 'GET' && req.path === '/quota',
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'AI kullanım sınırına ulaştınız. Lütfen bir saat sonra tekrar deneyin.' },
});
app.use('/api/ai', aiLimiter);

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/income', incomeRoutes);
app.use('/api/exchange', exchangeRoutes);
app.use('/api/subscription', subscriptionRoutes);
app.use('/api/db', dbRoutes);
app.use('/api/backup', backupRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/customer-profile', customerProfileRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/events', require('./routes/events'));
app.use('/api/devices', require('./routes/devices'));
app.use('/api/referral/redeem', authLimiter);
app.use('/api/referral', require('./routes/referral'));
app.use('/api/game', gameRoutes);
app.use('/api/wallets', walletsRoutes);
app.use('/api/portfolio', portfolioRoutes);
app.use('/api/social', socialRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/notes', notesRoutes);

// Error Reporting Endpoint
app.post('/api/errors', errorLimiter, async (req, res) => {
  try {
    const { error, info, stack, context, platform, appVersion } = req.body || {};
    const cut = (v, n) => (v == null ? null : String(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, n));
    console.error('[APP ERROR]', cut(error, 300));
    await db.execute({
      sql: 'INSERT INTO app_errors (user_id, message, stack, context, platform, app_version) VALUES (?, ?, ?, ?, ?, ?)',
      args: [req.authUserId || null, cut(error, 1000), cut(stack || info, 4000), cut(context, 2000), cut(platform, 60), cut(appVersion, 20)],
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false });
  }
});

// 404
app.use((req, res) => res.status(404).json({ error: 'Endpoint bulunamadı' }));

// Güvenli Error handler (Veritabanı ve sunucu detaylarını dışarı sızdırmaz)
app.use((err, req, res, next) => {
  if (err.message && err.message.startsWith('CORS')) {
    return res.status(403).json({ success: false, error: 'Yetkisiz alan adı (CORS Engeli).' });
  }
  console.error('[API Error]', err.message);
  res.status(500).json({ success: false, error: 'İşlem sırasında bir hata oluştu. Lütfen daha sonra tekrar deneyin.' });
});

// HTTP sunucusu oluştur (WebSocket için http.Server gerekli)
const server = http.createServer(app);

// Connect DB → WebSocket → Cron → Start
initDb()
  .then(() => {
    console.log('[DB] Turso bağlandı ✓');

    // WebSocket sunucusunu başlat
    initWebSocket(server);

    // Cron zamanlayıcısını başlat
    initCron();

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.log(`[API] Port ${PORT} zaten kullanımda, mevcut sunucu üzerinden devam ediliyor.`);
      } else {
        console.error('[API] Server error:', err.message);
      }
    });

    server.listen(PORT, () => {
      console.log(`[API] Server running on port ${PORT}`);
      console.log(`[WS]  WebSocket: ws://localhost:${PORT}/ws`);

      // Render spin-down sonrası uyanma kaydı (UptimeRobot her 5 dakikada ping atar)
      const externalUrl = process.env.RENDER_EXTERNAL_URL || process.env.VITE_API_URL || '';
      if (externalUrl) {
        console.log(`[KEEP-ALIVE] UptimeRobot hedefi: ${externalUrl}/health`);
        console.log('[KEEP-ALIVE] Sunucu sürekli açık tutmak için uptimerobot.com adresinde monitor oluşturun.');
      }
    });
  })
  .catch(err => {
    console.error('[DB] Turso bağlantı hatası:', err.message);
    process.exit(1);
  });
