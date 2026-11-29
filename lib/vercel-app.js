// Vercel 운영 환경에서 쓰는 앱 인스턴스 (환경변수에서 설정을 읽음)
const { createApp } = require('./app');
const { redisStore } = require('./store');
const { gmailMailer, consoleMailer } = require('./mail');

let app;
function getApp() {
  if (app) return app;
  const { Redis } = require('@upstash/redis');
  // Vercel 마켓플레이스로 Upstash를 연결하면 KV_REST_API_URL / KV_REST_API_TOKEN 이 자동으로 들어옴
  const redis = new Redis({
    url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
    automaticDeserialization: false, // 모든 값을 문자열로 받아서 직접 JSON.parse (숫자처럼 생긴 id가 숫자로 바뀌는 문제 방지)
  });
  const { waitUntil } = require('@vercel/functions');
  // 시연 모드: 메일을 보내지 않고 인증 코드를 화면에 채워 줌 (lib/demo.js)
  const demo = process.env.DEMO_MODE === '1';
  const siteUrl = process.env.SITE_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '');
  app = createApp({
    store: redisStore(redis),
    mail: !demo && process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD
      ? gmailMailer(process.env.GMAIL_USER, process.env.GMAIL_APP_PASSWORD.replace(/\s/g, ''), '산타가 이어줄게')
      : consoleMailer(),
    // 응답을 먼저 돌려주고 메일 발송 같은 작업은 이어서 처리
    enqueue: async (job) => waitUntil(app.runJob(job).catch((e) => console.error('job fail', e))),
    cfg: {
      emailDomain: process.env.EMAIL_DOMAIN || 'khu.ac.kr',
      secret: process.env.SESSION_SECRET,
      adminPassword: process.env.ADMIN_PASSWORD || (demo ? 'demo' : undefined),
      umamiId: process.env.UMAMI_WEBSITE_ID, // Umami 방문자 통계 (선택)
      umamiSrc: process.env.UMAMI_SCRIPT_URL, // 직접 설치한 Umami면 그 주소의 /script.js, 비우면 Umami Cloud
      siteUrl,
      secureCookie: true,
      dev: demo,
      demo,
    },
  });
  return app;
}

function parseCookies(header) {
  return Object.fromEntries((header || '').split(';').filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i).trim(), c.slice(i + 1).trim()]; }));
}

module.exports = { getApp, parseCookies };
