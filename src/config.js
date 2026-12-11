'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const env = process.env;
const ROOT = path.join(__dirname, '..');
const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

const isProd = env.NODE_ENV === 'production';

const config = {
  isProd,
  port: parseInt(env.PORT || '3000', 10),
  baseUrl: (env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  trustProxy: env.TRUST_PROXY || (isProd ? '1' : 'loopback'),
  sessionSecret: env.SESSION_SECRET || 'dev-only-insecure-secret-change-me',
  cookieSecure: bool(env.COOKIE_SECURE, isProd),

  dataDir: path.resolve(ROOT, env.DATA_DIR || 'data'),
  get dbFile() { return path.join(this.dataDir, 'site.db'); },
  get uploadDir() { return path.join(this.dataDir, 'uploads'); },
  get mediaDir() { return path.join(this.dataDir, 'catalog-media'); },
  get outboxDir() { return path.join(this.dataDir, 'outbox'); },
  seedDir: path.join(ROOT, 'data', 'seed'),

  customerSessionDays: parseInt(env.CUSTOMER_SESSION_DAYS || '7', 10),
  adminSessionHours: parseInt(env.ADMIN_SESSION_HOURS || '12', 10),
  otpMinutes: parseInt(env.OTP_MINUTES || '10', 10),
  otpMaxAttempts: 5,

  maxUploadMb: parseInt(env.MAX_UPLOAD_MB || '8', 10),
  // 0 = no size limit for catalog uploads; files over catalogWarnMb ask for confirmation first
  catalogMaxMb: parseInt(env.CATALOG_MAX_MB || '0', 10),
  catalogWarnMb: parseInt(env.CATALOG_WARN_MB || '60', 10),

  // customer password sign-in
  passwordMinLength: 10,
  loginMaxFailures: 5,
  loginLockMinutes: 15,
  shortSessionHours: 12, // when “Keep me signed in” is not ticked

  smtp: {
    host: env.SMTP_HOST || '',
    port: parseInt(env.SMTP_PORT || '465', 10),
    secure: bool(env.SMTP_SECURE, true),
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    from: env.MAIL_FROM || 'Your Brand <hello@yourbrand.com>',
  },
  adminNotifyEmails: list(env.ADMIN_NOTIFY_EMAILS || 'hello@yourbrand.com,sales@yourbrand.com'),

  initialAdmin: {
    email: env.ADMIN_EMAIL || '',
    password: env.ADMIN_PASSWORD || '',
    name: env.ADMIN_NAME || 'Administrator',
  },

  business: {
    name: 'Your Brand',
    shortName: 'Your Brand',
    tagline: 'Handcrafted brass & gemstone jewellery, made by hand for the world’s boutiques.',
    domain: 'www.yourbrand.com',
    emails: ['hello@yourbrand.com', 'sales@yourbrand.com'],
    phones: [
      { display: '+91 98765 43210', tel: '+919876543210' },
      { display: '+91 91234 56789', tel: '+919123456789' },
    ],
    whatsapp: env.WHATSAPP_NUMBER || '919876543210',
    address: {
      line1: 'Your Brand',
      line2: '123 Your Street',
      city: 'Your City',
      region: 'Your State 000000',
      country: 'India',
    },
    mapsUrl: 'https://www.google.com/maps/search/?api=1&query=India',
    mapsEmbed: 'https://www.google.com/maps?q=India&output=embed',
    instagram: env.INSTAGRAM_URL || 'https://www.instagram.com/',
    facebook: env.FACEBOOK_URL || 'https://www.facebook.com/',
  },

  businessTypes: ['Retail store / Boutique', 'Wholesaler / Distributor', 'Online store / E-commerce', 'Marketplace seller (Etsy, Amazon, etc.)', 'Importer / Exporter', 'Designer / Brand label', 'Market / Festival stall', 'Other'],
  businessCategories: ['Jewellery & accessories', 'Fashion & apparel', 'Bohemian / Festival wear', 'Gift & souvenir', 'Spiritual & wellness', 'Home & lifestyle', 'Other'],
  volumeOptions: ['Trial order (under US$300)', 'US$300 – 1,000 per order', 'US$1,000 – 5,000 per order', 'US$5,000+ per order'],
  frequencyOptions: ['One-time / trial', 'Monthly', 'Every 2–3 months', 'Seasonal (2–3 times a year)'],
};

if (isProd && (config.sessionSecret.startsWith('dev-only') || config.sessionSecret.length < 32 || /local-testing|change-?me|example/i.test(config.sessionSecret))) {
  // a short or sample secret would let anyone who knows it forge sessions
  console.error('FATAL: SESSION_SECRET must be a long random value in production (see .env.example for how to generate one).');
  process.exit(1);
}

module.exports = config;
