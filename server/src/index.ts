import path from 'node:path';
import fs from 'node:fs';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { getSessionUser } from './auth.js';
import { migrate } from './db.js';
import { MEDIA_ROOT } from './media.js';
import { REPO_ROOT } from './paths.js';
import { registerRoutes } from './routes.js';
import { seed } from './seed.js';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const WEB_DIST = process.env.WEB_DIST || path.join(REPO_ROOT, 'web', 'dist');

async function main() {
  const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });

  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: 700 * 1024 * 1024, files: 1 },
  });

  // 每个请求解析登录态
  app.addHook('onRequest', async (req) => {
    (req as any).user = await getSessionUser(req.headers.cookie);
  });

  registerRoutes(app);

  // 媒体静态文件（HLS 分片 / 雪碧图 / 原片 / 评语帧图）
  await app.register(fastifyStatic, {
    root: MEDIA_ROOT,
    prefix: '/media/',
    decorateReply: false,
    acceptRanges: true,
    maxAge: '1h',
    setHeaders(res, filePath) {
      if (filePath.endsWith('.m3u8')) {
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      } else if (filePath.endsWith('.ts')) {
        res.setHeader('Content-Type', 'video/mp2t');
      } else if (filePath.endsWith('.m4s')) {
        res.setHeader('Content-Type', 'video/iso.segment');
      } else if (filePath.endsWith('.mp4')) {
        res.setHeader('Content-Type', 'video/mp4');
      } else if (filePath.endsWith('.wav')) {
        res.setHeader('Content-Type', 'audio/wav');
      } else if (filePath.endsWith('.webm')) {
        res.setHeader('Content-Type', 'audio/webm');
      }
    },
  });

  // 前端构建产物 + SPA 回退
  if (fs.existsSync(WEB_DIST)) {
    await app.register(fastifyStatic, {
      root: WEB_DIST,
      prefix: '/',
      decorateReply: true,
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/media/')) {
        return reply.sendFile('index.html');
      }
      reply.code(404).send({ error: 'not found' });
    });
  }

  await migrate();
  await seed();
  await app.listen({ port: PORT, host: HOST });
  console.log(`[server] 评阅台后端已启动: http://127.0.0.1:${PORT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
