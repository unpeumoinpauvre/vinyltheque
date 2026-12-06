import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pool, initDb } from './db.js';
import { signIn, signOut, readUser, requireAuth } from './auth.js';
import { sendWelcome, sendReset, sendPasswordChanged, mailReady, baseUrl } from './mail.js';
import { GUIDES, guideBySlug } from './guides.js';
import { PAGES, pageBySlug } from './pages.js';
import { readRecord, forVision, visionReady, takeQuota } from './vision.js';
import { mountBilling, mountStripeWebhook, FREE_LIMIT, billingReady, isPro, getUser, countVinyls }
  from './billing.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/* Express 4 ne rattrape pas les erreurs des gestionnaires asynchrones : une
   promesse rejetée remonte jusqu'à Node, qui tue le processus. Une seule
   requête mal formée suffisait donc à mettre tout le site à terre, en
   boucle. On journalise et on continue de servir : une requête perdue vaut
   mieux qu'un site éteint. */
process.on('unhandledRejection', (err) => {
  console.error('[promesse rejetée, non rattrapée]', err);
});

const app = express();
app.set('trust proxy', 1);

/* Un identifiant de vinyle est un entier positif. Sans cette vérification,
   /api/vinyls/xxx/image/front envoyait la chaîne à Postgres, qui refusait
   (« invalid input syntax for type integer »). */
const vinylId = (req) => {
  const n = Number(req.params.id);
  return Number.isInteger(n) && n > 0 ? n : null;
};
mountStripeWebhook(app, express);
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.use(readUser);
app.use(express.static(path.join(__dirname, '..', 'public'), { etag: true, maxAge: 0, index: false }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 2 }
});

/* ---------------------------------------------------------------- utils */

const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);

function normalizeTracks(raw) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = list.split('\n'); }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((t) => (typeof t === 'string' ? { title: t } : t))
    .map((t) => ({ side: clean(t.side, 4), title: clean(t.title, 200) }))
    .filter((t) => t.title.length > 0)
    .slice(0, 60);
}

/* Redimensionne et RÉ-ENCODE la photo. sharp ne recopie aucune métadonnée
   sauf appel explicite à withMetadata() : le JPEG stocké est donc dépourvu
   d'EXIF (GPS, appareil, date), d'IPTC, de XMP et de vignette. .rotate()
   applique l'orientation EXIF d'origine avant qu'elle ne disparaisse. */
/* Jeton envoyé par e-mail : on garde son empreinte en base, pas sa valeur.
   Une fuite de la base ne permet donc pas de prendre la main sur un compte. */
const newToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/* Limitation simple en mémoire, pour éviter d'arroser une boîte mail. */
const hits = new Map();
function throttle(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) return false;
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return true;
}

async function shrink(buf) {
  return sharp(buf, { failOn: 'none' })
    .rotate()
    .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, mozjpeg: false })
    .toBuffer();
}

async function saveImages(vinylId, files) {
  for (const kind of ['front', 'back']) {
    const file = files?.[kind]?.[0];
    if (!file) continue;
    const data = await shrink(file.buffer);
    await pool.query(
      `INSERT INTO images (vinyl_id, kind, mime, data) VALUES ($1,$2,'image/jpeg',$3)
       ON CONFLICT (vinyl_id, kind) DO UPDATE SET data = EXCLUDED.data, mime = EXCLUDED.mime`,
      [vinylId, kind, data]
    );
  }
}

async function listVinyls(userId) {
  const { rows } = await pool.query(
    `SELECT v.*,
            EXISTS (SELECT 1 FROM images i WHERE i.vinyl_id = v.id AND i.kind='front') AS has_front,
            EXISTS (SELECT 1 FROM images i WHERE i.vinyl_id = v.id AND i.kind='back')  AS has_back
       FROM vinyls v WHERE v.user_id = $1
      ORDER BY lower(v.artist), lower(v.title)`,
    [userId]
  );
  return rows;
}

/* ----------------------------------------------------------------- auth */

app.post('/api/register', async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const username = clean(req.body.username, 32).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const password = String(req.body.password ?? '');

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Email invalide.' });
  if (username.length < 3) return res.status(400).json({ error: "Nom d'utilisateur trop court (3 caractères min., lettres/chiffres)." });
  if (password.length < 8) return res.status(400).json({ error: 'Mot de passe trop court (8 caractères min.).' });

  try {
    const hash = await bcrypt.hash(password, 10);
    const token = newToken();
    const { rows } = await pool.query(
      `INSERT INTO users (email, username, password_hash, verify_hash, verify_expires)
       VALUES ($1,$2,$3,$4, now() + interval '48 hours')
       RETURNING id, username, is_public, email_verified`,
      [email, username, hash, hashToken(token)]
    );
    signIn(res, rows[0]);
    res.json({ user: rows[0] });

    // envoi après la réponse : un souci d'e-mail ne doit pas bloquer l'inscription
    sendWelcome({ to: email, username, url: `${baseUrl(req)}/verifier?token=${token}` })
      .catch((e) => console.error('[mail] bienvenue', e.message));
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Cet email ou ce nom est déjà utilisé.' });
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

app.post('/api/login', async (req, res) => {
  const id = clean(req.body.email, 120).toLowerCase();
  const password = String(req.body.password ?? '');
  const { rows } = await pool.query(
    'SELECT * FROM users WHERE email = $1 OR username = $1', [id]
  );
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: 'Identifiants incorrects.' });
  }
  signIn(res, user);
  res.json({ user: {
    id: user.id, username: user.username,
    is_public: user.is_public, email_verified: user.email_verified
  } });
});

app.post('/api/logout', (req, res) => { signOut(res); res.json({ ok: true }); });

app.get('/api/me', async (req, res) => {
  if (!req.user) return res.json({ user: null, ai: visionReady() });
  const { rows } = await pool.query(
    `SELECT id, username, email, is_public, email_verified, plan, plan_renews_at
       FROM users WHERE id = $1`, [req.user.id]);
  const u = rows[0] ?? null;
  if (u) u.pro = isPro(u);
  res.json({ user: u, mail: mailReady(), billing: billingReady(), limit: FREE_LIMIT, ai: visionReady() });
});

/* --------------------------------------- vérification & mot de passe oublié */

app.get('/api/verify', async (req, res) => {
  const h = hashToken(req.query.token || '');
  const { rows } = await pool.query(
    `UPDATE users SET email_verified = TRUE, verify_hash = NULL, verify_expires = NULL
      WHERE verify_hash = $1 AND verify_expires > now()
      RETURNING id, username, is_public, email_verified`,
    [h]
  );
  if (!rows[0]) return res.status(400).json({ error: 'Lien invalide ou expiré. Demande un nouvel envoi.' });
  signIn(res, rows[0]);
  res.json({ user: rows[0] });
});

app.post('/api/verify/resend', requireAuth, async (req, res) => {
  if (!throttle('v:' + req.user.id, 3, 3600e3))
    return res.status(429).json({ error: 'Trop de demandes. Réessaie dans une heure.' });

  const token = newToken();
  const { rows } = await pool.query(
    `UPDATE users SET verify_hash = $1, verify_expires = now() + interval '48 hours'
      WHERE id = $2 AND email_verified = FALSE RETURNING email, username`,
    [hashToken(token), req.user.id]
  );
  if (!rows[0]) return res.json({ ok: true });   // déjà vérifié
  try {
    await sendWelcome({ to: rows[0].email, username: rows[0].username,
      url: `${baseUrl(req)}/verifier?token=${token}` });
    res.json({ ok: true });
  } catch (e) { res.status(502).json({ error: "L'envoi de l'e-mail a échoué : " + e.message }); }
});

/* Réponse identique que l'adresse existe ou non : on n'indique jamais
   à un inconnu si un compte est associé à une adresse. */
app.post('/api/forgot', async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  if (!throttle('f:' + (req.ip || '') , 5, 3600e3))
    return res.status(429).json({ error: 'Trop de demandes. Réessaie plus tard.' });

  const { rows } = await pool.query('SELECT id, email, username FROM users WHERE email = $1', [email]);
  if (rows[0] && throttle('fu:' + rows[0].id, 3, 3600e3)) {
    const token = newToken();
    await pool.query(
      `UPDATE users SET reset_hash = $1, reset_expires = now() + interval '1 hour' WHERE id = $2`,
      [hashToken(token), rows[0].id]
    );
    sendReset({ to: rows[0].email, username: rows[0].username,
      url: `${baseUrl(req)}/motdepasse?token=${token}` })
      .catch((e) => console.error('[mail] réinitialisation', e.message));
  }
  res.json({ ok: true });
});

app.post('/api/reset', async (req, res) => {
  const password = String(req.body.password ?? '');
  if (password.length < 8) return res.status(400).json({ error: 'Mot de passe trop court (8 caractères min.).' });

  const h = hashToken(req.body.token || '');
  const { rows } = await pool.query(
    'SELECT id, email, username, is_public FROM users WHERE reset_hash = $1 AND reset_expires > now()', [h]
  );
  const user = rows[0];
  if (!user) return res.status(400).json({ error: 'Lien invalide ou expiré. Refais une demande.' });

  await pool.query(
    `UPDATE users SET password_hash = $1, reset_hash = NULL, reset_expires = NULL,
                      email_verified = TRUE
      WHERE id = $2`,
    [await bcrypt.hash(password, 10), user.id]
  );
  signIn(res, user);
  res.json({ user: { id: user.id, username: user.username, is_public: user.is_public, email_verified: true } });
  sendPasswordChanged({ to: user.email, username: user.username })
    .catch((e) => console.error('[mail] confirmation', e.message));
});

/* --------------------------------------------------------------- vinyls */

app.get('/api/vinyls', requireAuth, async (req, res) => {
  res.json({ vinyls: await listVinyls(req.user.id) });
});

const photoFields = upload.fields([{ name: 'front', maxCount: 1 }, { name: 'back', maxCount: 1 }]);

app.post('/api/vinyls', requireAuth, photoFields, async (req, res) => {
  const b = req.body;
  const title = clean(b.title);
  if (!title) return res.status(400).json({ error: "Le nom du vinyle est obligatoire." });
  try {
    /* Plafond du compte gratuit. 402 : le client sait qu'il doit proposer
       l'abonnement plutôt qu'afficher une erreur technique. */
    const me = await getUser(req.user.id);
    if (!isPro(me)) {
      const n = await countVinyls(req.user.id);
      if (n >= FREE_LIMIT) {
        return res.status(402).json({
          error: `Votre collection gratuite est complète (${FREE_LIMIT} disques). `
            + `Passez à Vinylthèque Pro pour en ajouter autant que vous voulez.`,
          limit: FREE_LIMIT, count: n
        });
      }
    }
    const { rows } = await pool.query(
      `INSERT INTO vinyls (user_id, title, artist, year, label, notes, tracks)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [req.user.id, title, clean(b.artist), clean(b.year, 12), clean(b.label), clean(b.notes, 2000),
       JSON.stringify(normalizeTracks(b.tracks))]
    );
    await saveImages(rows[0].id, req.files);
    res.json({ id: rows[0].id });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Erreur à la création.' }); }
});

app.put('/api/vinyls/:id', requireAuth, photoFields, async (req, res) => {
  const b = req.body;
  const id = vinylId(req);
  if (!id) return res.status(404).json({ error: 'Vinyle introuvable.' });
  const { rowCount } = await pool.query(
    `UPDATE vinyls SET title=$1, artist=$2, year=$3, label=$4, notes=$5, tracks=$6
      WHERE id=$7 AND user_id=$8`,
    [clean(b.title), clean(b.artist), clean(b.year, 12), clean(b.label), clean(b.notes, 2000),
     JSON.stringify(normalizeTracks(b.tracks)), id, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: 'Vinyle introuvable.' });
  await saveImages(id, req.files);
  dropVinylThumbs(id);      /* la photo a pu changer : les vignettes sont périmées */
  res.json({ ok: true });
});

app.delete('/api/vinyls/:id', requireAuth, async (req, res) => {
  const id = vinylId(req);
  if (!id) return res.status(404).json({ error: 'Vinyle introuvable.' });
  await pool.query('DELETE FROM vinyls WHERE id=$1 AND user_id=$2', [id, req.user.id]);
  dropVinylThumbs(id);
  res.json({ ok: true });
});

/* Les pochettes sont stockées en pleine taille : une photo de téléphone, soit
   plusieurs centaines de kilo-octets. La grille et le bac en affichent des
   dizaines à la fois ; sans ?w= chaque vignette coûtait l'originale entière.
   On ne retient que quelques largeurs pour que le cache reste petit. */
const THUMB_WIDTHS = [160, 320, 640, 960];
const VINYL_THUMBS = new Map();

function dropVinylThumbs(id) {
  for (const k of VINYL_THUMBS.keys())
    if (k.startsWith(`${id}:`)) VINYL_THUMBS.delete(k);
}

app.get('/api/vinyls/:id/image/:kind', async (req, res) => {
  const id = vinylId(req);
  if (!id) return res.status(404).end();
  const kind = req.params.kind === 'back' ? 'back' : 'front';
  const asked = Number(req.query.w);
  /* on arrondit à la largeur servie juste au-dessus */
  const width = Number.isFinite(asked) && asked > 0
    ? THUMB_WIDTHS.find((w) => w >= asked) ?? null
    : null;

  const { rows } = await pool.query(
    `SELECT i.mime, i.data, v.user_id
       FROM images i JOIN vinyls v ON v.id = i.vinyl_id
      WHERE i.vinyl_id = $1 AND i.kind = $2`,
    [id, kind]
  );
  const img = rows[0];
  if (!img) return res.status(404).end();
  /* Une pochette n'appartient qu'à son propriétaire : personne d'autre ne la voit. */
  if (req.user?.id !== img.user_id) return res.status(403).end();

  if (!width) {
    res.set('Content-Type', img.mime);
    res.set('Cache-Control', 'private, max-age=86400');
    return res.send(img.data);
  }

  const key = `${id}:${kind}:${width}`;
  let thumb = VINYL_THUMBS.get(key);
  if (!thumb) {
    try {
      thumb = await sharp(img.data, { failOn: 'none' })
        .resize(width, width, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 74 })
        .toBuffer();
    } catch (e) {
      console.error('[vignette]', e.message);
      res.set('Content-Type', img.mime);
      return res.send(img.data);           /* au pire, l'originale */
    }
    VINYL_THUMBS.set(key, thumb);
    if (VINYL_THUMBS.size > 400)
      VINYL_THUMBS.delete(VINYL_THUMBS.keys().next().value);
  }
  res.set('Content-Type', 'image/webp');
  res.set('Cache-Control', 'private, max-age=86400');
  res.send(thumb);
});

/* ------------------------------------------------------------ statistiques */

app.get('/api/stats', requireAuth, async (req, res) => {
  const u = [req.user.id];
  const [tot, dec, art, lab] = await Promise.all([
    pool.query(`SELECT count(*)::int AS disques,
                       coalesce(sum(jsonb_array_length(tracks)),0)::int AS titres,
                       count(*) FILTER (WHERE artist <> '')::int AS avec_artiste
                  FROM vinyls WHERE user_id = $1`, u),
    pool.query(`SELECT (left(year,3) || '0') AS decennie, count(*)::int AS n
                  FROM vinyls
                 WHERE user_id = $1 AND year ~ '^(19|20)[0-9]{2}$'
              GROUP BY 1 ORDER BY 1`, u),
    pool.query(`SELECT artist, count(*)::int AS n FROM vinyls
                 WHERE user_id = $1 AND artist <> ''
              GROUP BY 1 ORDER BY n DESC, artist LIMIT 6`, u),
    pool.query(`SELECT label, count(*)::int AS n FROM vinyls
                 WHERE user_id = $1 AND label <> ''
              GROUP BY 1 ORDER BY n DESC, label LIMIT 6`, u)
  ]);
  res.json({
    total: tot.rows[0],
    decennies: dec.rows,
    artistes: art.rows,
    labels: lab.rows
  });
});

/* ------------------------------------------- accueil : ajouts récents */

/* Six derniers disques ajoutés sur le site, sans jamais dire à qui ils sont :
   ni le propriétaire, ni son nom d'utilisateur ne sortent d'ici. */
/* Les six vignettes changent rarement : on garde leur version réduite en
   mémoire plutôt que de la recalculer à chaque visite. */
const COVER_THUMBS = new Map();

async function recentVinyls() {
  const { rows } = await pool.query(
    `SELECT v.id, v.title, v.artist, v.year
       FROM vinyls v
      WHERE EXISTS (SELECT 1 FROM images i WHERE i.vinyl_id = v.id AND i.kind = 'front')
   ORDER BY v.created_at DESC
      LIMIT 6`
  );
  return rows;
}

app.get('/api/recent', async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=120');
  res.json({ vinyls: await recentVinyls() });
});

/* Les pochettes restent privées : cette adresse ne sert que les six vignettes
   affichées sur l'accueil, et rien d'autre. Elle ne permet pas de remonter à
   une collection ni de parcourir les disques d'un compte. */
app.get('/api/recent/:id/cover', async (req, res) => {
  const id = vinylId(req);
  if (!id) return res.status(404).end();
  const recent = await recentVinyls();
  if (!recent.some((v) => v.id === id)) return res.status(404).end();

  let thumb = COVER_THUMBS.get(id);
  if (!thumb) {
    const { rows } = await pool.query(
      "SELECT data FROM images WHERE vinyl_id = $1 AND kind = 'front'", [id]);
    if (!rows[0]) return res.status(404).end();
    /* La pochette est stockée en pleine taille ; l'accueil l'affiche dans un
       carré de 180 pixels. Envoyer l'originale, c'était des centaines de
       kilo-octets par vignette. */
    thumb = await sharp(rows[0].data, { failOn: 'none' })
      .resize(360, 360, { fit: 'cover' })
      .webp({ quality: 72 })
      .toBuffer();
    COVER_THUMBS.set(id, thumb);
    if (COVER_THUMBS.size > 24) COVER_THUMBS.delete(COVER_THUMBS.keys().next().value);
  }
  res.set('Content-Type', 'image/webp');
  res.set('Cache-Control', 'public, max-age=86400');
  res.send(thumb);
});

/* ----------------------------------------------- lecture des pochettes */

/* Lecture des deux photos par l'IA. Les photos viennent du formulaire ; pour
   une fiche déjà enregistrée (id), celles qui manquent sont reprises en base.
   `code` dit au navigateur pourquoi l'IA n'a pas servi : il repasse alors à la
   lecture intégrée, sans rien demander à la personne. */
app.post('/api/read', requireAuth, photoFields, async (req, res) => {
  if (!visionReady()) return res.status(503).json({ error: "La lecture par IA n'est pas activée.", code: 'off' });
  try {
    const shots = {};
    for (const kind of ['front', 'back']) {
      const file = req.files?.[kind]?.[0];
      if (file) shots[kind] = file.buffer;
    }
    const id = Number(req.body?.id);
    if (id && (!shots.front || !shots.back)) {
      const { rows } = await pool.query(
        `SELECT i.kind, i.data FROM images i JOIN vinyls v ON v.id = i.vinyl_id
          WHERE i.vinyl_id = $1 AND v.user_id = $2`, [id, req.user.id]);
      for (const r of rows) if (!shots[r.kind]) shots[r.kind] = r.data;
    }
    if (!shots.front && !shots.back) return res.status(400).json({ error: "Ajoutez d'abord au moins une photo.", code: 'photo' });

    const q = takeQuota(req.user.id);
    if (!q.ok) {
      return res.status(429).json({
        code: 'quota',
        error: q.why === 'compte'
          ? "Vous avez atteint le nombre de lectures par IA pour aujourd'hui."
          : "La lecture par IA a atteint son plafond du jour."
      });
    }

    const images = {};
    for (const kind of Object.keys(shots)) images[kind] = await forVision(shots[kind]);
    res.json(await readRecord(images));
  } catch (e) {
    console.error('[ia]', e.message);
    res.status(502).json({ error: 'La lecture par IA est indisponible pour le moment.', code: 'down' });
  }
});

/* ---------------------------------------------------------------- pages */

mountBilling(app, { requireAuth, baseUrl });

/* ---------------------------------------------- pages, robots, sitemap */

const INDEX_PATH = path.join(__dirname, '..', 'public', 'index.html');
const INDEX_HTML = fs.readFileSync(INDEX_PATH, 'utf8');

const attr = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const DEFAULT_TITLE = 'Vinylthèque — cataloguez votre collection de vinyles';
const DEFAULT_DESC =
  "Photographiez le recto et le verso de vos disques : les titres, l'artiste, l'année et le "
  + "label se remplissent tout seuls. Cherchez un morceau pour savoir sur quel vinyle vous l'avez.";

/* Rend index.html en injectant les balises propres à l'URL demandée.
   Un même fichier sert toutes les routes : sans cela, Google verrait
   le même titre et la même description sur toutes les pages. */
function renderPage(req, res, opts = {}) {
  const base = baseUrl(req);
  const title = opts.title || DEFAULT_TITLE;
  const description = opts.description || DEFAULT_DESC;
  const url = opts.canonical || base + req.path;
  const indexable = opts.indexable !== false;

  let html = INDEX_HTML
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${attr(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*">/,
             `<meta name="description" content="${attr(description)}">`);

  const jsonld = (opts.jsonld ? [].concat(opts.jsonld) : [])
    .map((o) => `\n<script type="application/ld+json">${JSON.stringify(o)}</script>`).join('');

  html = html.replace('</head>', `<link rel="canonical" href="${attr(url)}">
<meta name="robots" content="${indexable ? 'index,follow,max-image-preview:large' : 'noindex,follow'}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Vinylthèque">
<meta property="og:locale" content="fr_FR">
<meta property="og:title" content="${attr(title)}">
<meta property="og:description" content="${attr(description)}">
<meta property="og:url" content="${attr(url)}">
<meta property="og:image" content="${base}/og.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">${jsonld}
</head>`);

  /* Certaines pages sont écrites dans le HTML servi, pour que leur contenu
     existe même si le JavaScript n'est jamais exécuté. */
  for (const [needle, replacement] of opts.inject || []) html = html.replace(needle, replacement);

  /* Pour un visiteur non connecté — donc pour les robots — la page d'accueil
     est déjà visible dans le HTML, sans attendre l'exécution du JavaScript. */
  if (opts.showHome) {
    html = html.replace('<section id="view-home" class="view hidden">',
                        '<section id="view-home" class="view">');
  }
  res.set('Content-Type', 'text/html; charset=utf-8').send(html);
}

/* Les mêmes questions servent au texte de la page et au balisage structuré :
   deux sources séparées finiraient par diverger. */
const FAQ = [
  ['Comment les titres des morceaux se remplissent-ils tout seuls ?',
   "Vous photographiez le recto et le verso du disque. Une intelligence artificielle lit "
   + "les deux photos : nom du disque, artiste, année, label et titres, face par face. "
   + "Vous vérifiez, corrigez si besoin, et c'est enregistré."],
  ['Puis-je savoir sur quel vinyle se trouve un morceau ?',
   "Oui. L'onglet Recherche cherche à la fois dans les noms d'albums, les artistes, "
   + "les labels et les titres de pistes : vous tapez un morceau, Vinylthèque vous dit "
   + "sur quel disque et sur quelle face il se trouve."],
  ['Ma collection est-elle visible par les autres ?',
   "Non. Une collection n'est consultable que par la personne connectée à son compte : "
   + "aucun autre utilisateur, et aucun moteur de recherche, n'y a accès. Seule exception, "
   + "les six derniers disques ajoutés au site s'affichent sur la page d'accueil, sans "
   + "jamais indiquer à qui ils appartiennent."],
  ["Que deviennent les photos que j'envoie ?",
   "Elles sont recadrées sur la pochette et réencodées avant publication : toutes les "
   + "métadonnées, y compris la localisation et le modèle d'appareil, sont supprimées. "
   + "Pour la lecture automatique, elles sont transmises à l'IA Claude (Anthropic), sans "
   + "aucune information sur votre compte."],
  ['Combien ça coûte ?',
   `C'est gratuit jusqu'à ${FREE_LIMIT} vinyles. Au-delà, l'abonnement Pro coûte 5 € par `
   + "mois ou 50 € par an, soit deux mois offerts, et se résilie en un clic."]
];

const faqJsonLd = () => ({
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: FAQ.map(([q, a]) => ({
    '@type': 'Question', name: q,
    acceptedAnswer: { '@type': 'Answer', text: a }
  }))
});

const faqHtml = () => FAQ.map(([q, a]) =>
  `<details class="faq"><summary>${attr(q)}</summary><p>${attr(a)}</p></details>`).join('\n');

app.get('/', (req, res) => renderPage(req, res, {
  canonical: baseUrl(req) + '/',
  showHome: !req.user,
  inject: [['<div id="home-faq" class="faqs"></div>', `<div id="home-faq" class="faqs">${faqHtml()}</div>`]],
  jsonld: [{
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: 'Vinylthèque',
    url: baseUrl(req) + '/',
    applicationCategory: 'MultimediaApplication',
    inLanguage: 'fr',
    description: DEFAULT_DESC,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' }
  }, faqJsonLd()]
}));

/* Les collections ne sont plus consultables par personne d'autre que leur
   propriétaire : les anciennes adresses de partage renvoient à l'accueil. */
app.get('/u/:username', (_req, res) => res.redirect(301, '/'));

/* --------------------------------------------------------------- guides */

/* Ces pages sont écrites entièrement côté serveur : leur texte doit exister
   dans le HTML livré, sans dépendre du JavaScript. */
const guideArticleHtml = (g) =>
  `<article class="guide">
     <h1>${attr(g.title)}</h1>
     <p class="guide-date">Mis à jour le ${new Date(g.updated).toLocaleDateString('fr-FR',
       { day: 'numeric', month: 'long', year: 'numeric' })}</p>
     <p class="guide-lede">${g.lede}</p>
     ${g.sections.map((sec) =>
       `<section><h2>${attr(sec.h)}</h2>${sec.p.map((t) => `<p>${t}</p>`).join('')}</section>`).join('')}
     <aside class="guide-cta">
       <h2>Votre collection, cataloguée toute seule</h2>
       <p>Photographiez le recto et le verso d'un disque : les titres, l'artiste, l'année et le
         label se remplissent automatiquement. Gratuit jusqu'à ${FREE_LIMIT} vinyles.</p>
       <a class="btn gold" href="/">Commencer ma collection</a>
     </aside>
     <nav class="guide-more"><h2>Autres guides</h2><ul>${
       GUIDES.filter((o) => o.slug !== g.slug).map((o) =>
         `<li><a href="/guides/${o.slug}">${attr(o.title)}</a></li>`).join('')}</ul></nav>
   </article>`;

const guideListHtml = () => GUIDES.map((g) =>
  `<a class="guide-card" href="/guides/${g.slug}">
     <span class="gt">${attr(g.title)}</span>
     <span class="gd">${attr(g.description)}</span></a>`).join('');

app.get('/guides', (req, res) => {
  const base = baseUrl(req);
  renderPage(req, res, {
    title: 'Guides du collectionneur de vinyles — Vinylthèque',
    description: 'Cataloguer sa collection, reconnaître un premier pressage, lire les gravures du '
      + 'sillon, nettoyer et conserver ses disques : nos guides pratiques.',
    inject: [
      ['<section id="view-guides" class="view hidden">', '<section id="view-guides" class="view">'],
      ['<div id="guides-list" class="guides"></div>',
       `<div id="guides-list" class="guides">${guideListHtml()}</div>`]
    ],
    jsonld: {
      '@context': 'https://schema.org', '@type': 'CollectionPage',
      name: 'Guides du collectionneur de vinyles', url: base + '/guides', inLanguage: 'fr',
      mainEntity: {
        '@type': 'ItemList',
        itemListElement: GUIDES.map((g, i) => ({
          '@type': 'ListItem', position: i + 1,
          name: g.title, url: `${base}/guides/${g.slug}`
        }))
      }
    }
  });
});

app.get('/guides/:slug', (req, res) => {
  const g = guideBySlug(clean(req.params.slug, 80));
  if (!g) return res.redirect(301, '/guides');
  const base = baseUrl(req);
  renderPage(req, res, {
    title: `${g.title} — Vinylthèque`,
    description: g.description,
    inject: [
      ['<section id="view-guide" class="view hidden">', '<section id="view-guide" class="view">'],
      ['<div id="guide-body"></div>', `<div id="guide-body">${guideArticleHtml(g)}</div>`]
    ],
    jsonld: [{
      '@context': 'https://schema.org', '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Accueil', item: base + '/' },
        { '@type': 'ListItem', position: 2, name: 'Guides', item: base + '/guides' },
        { '@type': 'ListItem', position: 3, name: g.title, item: `${base}/guides/${g.slug}` }
      ]
    }, {
      '@context': 'https://schema.org', '@type': 'Article',
      headline: g.title,
      description: g.description,
      inLanguage: 'fr',
      dateModified: g.updated,
      datePublished: g.updated,
      mainEntityOfPage: { '@type': 'WebPage', '@id': `${base}/guides/${g.slug}` },
      author: { '@type': 'Organization', name: 'Vinylthèque' },
      publisher: {
        '@type': 'Organization', name: 'Vinylthèque',
        logo: { '@type': 'ImageObject', url: base + '/og.jpg' }
      }
    }]
  });
});

/* ------------------------------------------------- pages institutionnelles */

const infoPageHtml = (pg) =>
  `<article class="guide">
     <h1>${attr(pg.title)}</h1>
     ${pg.sections.map((sec) =>
       `<section><h2>${attr(sec.h)}</h2>${sec.p
         .map((t) => `<p>${t.replace('FREE_LIMIT', String(FREE_LIMIT))}</p>`).join('')}</section>`).join('')}
   </article>`;

app.get('/:slug', (req, res, next) => {
  const pg = pageBySlug(clean(req.params.slug, 60));
  if (!pg) return next();
  renderPage(req, res, {
    title: `${pg.title} — Vinylthèque`,
    description: pg.description,
    indexable: pg.indexable,
    inject: [
      ['<section id="view-guide" class="view hidden">', '<section id="view-guide" class="view">'],
      ['<div id="guide-body"></div>', `<div id="guide-body">${infoPageHtml(pg)}</div>`]
    ]
  });
});

app.get('/tarifs', (req, res) => renderPage(req, res, {
  title: 'Tarifs — Vinylthèque',
  description: `Gratuit jusqu'à ${FREE_LIMIT} vinyles, puis 5 € par mois ou 50 € par an `
    + `(deux mois offerts) pour une collection sans limite.`
}));

app.get(['/login', '/collection', '/recherche', '/verifier', '/motdepasse', '/statistiques',
         '/abonnement'],
  (req, res) => renderPage(req, res, { indexable: false }));

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(
`User-agent: *
Allow: /
Disallow: /api/
Disallow: /u/
Disallow: /collection

Sitemap: ${baseUrl(req)}/sitemap.xml
`);
});

app.get('/sitemap.xml', async (req, res) => {
  const base = baseUrl(req);
  const urls = [
    `  <url><loc>${base}/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>`,
    `  <url><loc>${base}/guides</loc><changefreq>weekly</changefreq><priority>0.9</priority></url>`,
    `  <url><loc>${base}/tarifs</loc><changefreq>monthly</changefreq><priority>0.8</priority></url>`]
    .concat(PAGES.filter((pg) => pg.indexable).map((pg) =>
      `  <url><loc>${base}/${pg.slug}</loc><changefreq>yearly</changefreq><priority>0.3</priority></url>`))
    .concat(GUIDES.map((g) =>
      `  <url><loc>${base}/guides/${g.slug}</loc><lastmod>${g.updated}</lastmod>`
      + `<changefreq>monthly</changefreq><priority>0.7</priority></url>`));
  res.type('application/xml').send(
`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`);
});

app.get('/healthz', (_req, res) => res.json({ ok: true }));

/* Dernier recours : une adresse inconnue renvoyait la page d'erreur brute
   d'Express (« Cannot GET /… »), un cul-de-sac pour le visiteur comme pour
   les moteurs. Le code reste 404, mais la page propose une sortie. */
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Ressource introuvable.' });

  const body = `<article class="guide notfound">
      <h1>Page introuvable</h1>
      <p class="guide-lede">L'adresse <code>${attr(req.path)}</code> ne correspond à aucune page.
        Elle a peut-être été renommée, ou le lien qui vous a amené ici comporte une faute.</p>
      <p>Voici par où continuer :</p>
      <ul class="nf-links">
        <li><a href="/">La page d'accueil</a></li>
        <li><a href="/guides">Les guides du collectionneur</a></li>
        <li><a href="/tarifs">Les tarifs</a></li>
      </ul>
    </article>`;

  res.status(404);
  renderPage(req, res, {
    title: 'Page introuvable — Vinylthèque',
    description: "Cette adresse ne correspond à aucune page de Vinylthèque.",
    indexable: false,
    inject: [
      ['<section id="view-guide" class="view hidden">', '<section id="view-guide" class="view">'],
      ['<div id="guide-body"></div>', `<div id="guide-body">${body}</div>`]
    ]
  });
});

const port = process.env.PORT || 3000;
initDb()
  .then(() => app.listen(port, '0.0.0.0', () => console.log(`Vinylthèque en écoute sur :${port}`)))
  .catch((e) => { console.error('Échec init DB', e); process.exit(1); });
