require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const Movie = require('./models/Movie');

const PORT = process.env.PORT || 5000;
const IS_PROD = process.env.NODE_ENV === 'production';
const MONGODB_URI = process.env.MONGODB_URI;
const SEED_FILE = path.join(__dirname, 'data', 'movies.json');
const QUALITIES = ['480p', '720p', '1080p'];

// ---------- Configuration checks ----------
if (!MONGODB_URI) {
  console.error('MONGODB_URI is not set. Add it to backend/.env (or your host dashboard) and start again.');
  process.exit(1);
}

let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  if (IS_PROD) {
    console.error('ADMIN_PASSWORD is not set. Refusing to start in production without it.');
    process.exit(1);
  }
  ADMIN_PASSWORD = 'admin123';
  console.warn('WARNING: ADMIN_PASSWORD not set. Using development default "admin123". Do not deploy like this.');
}
if (IS_PROD && ADMIN_PASSWORD.length < 12) {
  console.error('ADMIN_PASSWORD must be at least 12 characters in production.');
  process.exit(1);
}

// ---------- Helpers ----------
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const isHttpUrl = value => {
  try {
    const u = new URL(String(value).trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

// Simple in-memory limiter: max 10 login attempts per IP per 15 minutes.
const loginAttempts = new Map();
function loginLimiter(req, res, next) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const rec = loginAttempts.get(req.ip) || { count: 0, start: now };
  if (now - rec.start > windowMs) { rec.count = 0; rec.start = now; }
  if (rec.count >= 10) {
    return res.status(429).json({ success: false, error: 'Too many login attempts. Try again in 15 minutes.' });
  }
  rec.count++;
  loginAttempts.set(req.ip, rec);
  next();
}

function requireAdmin(req, res, next) {
  const pw = req.headers['x-admin-password'];
  if (!pw || !safeEqual(pw, ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Unauthorized: Invalid Admin Password' });
  }
  next();
}

// ---------- TMDB metadata sync (metadata/posters only; never downloads video) ----------
const OMDB_API_KEY = process.env.OMDB_API_KEY || '';
const imdbRatingCache = new Map();
const IMDB_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

function imdbLookupTitle(movie) {
  // Catalogue titles may contain year, platform, quality and audio details.
  // Send OMDb the clean title so it can match the correct IMDb record.
  return String(movie.title || '')
    .trim()
    .replace(/\s*[\[(]\d{4}[\])]\s*.*$/, '')
    .replace(/\s+(?:WEB-DL|WEBRip|BluRay|HDRip|HDTV|Prime Video|Netflix|Hindi Dubbed|Dual Audio).*$/i, '')
    .trim();
}

function imdbLookupYear(movie) {
  return String(movie.year || '').match(/\d{4}/)?.[0] || '';
}

async function getImdbMetadata(movie) {
  const title = imdbLookupTitle(movie);
  if (!OMDB_API_KEY || !title) return movie;
  const year = imdbLookupYear(movie);
  const cacheKey = title.toLowerCase() + '|' + year;
  const cached = imdbRatingCache.get(cacheKey);
  if (cached && Date.now() - cached.at < IMDB_CACHE_TTL_MS) return { ...movie, ...cached.data };
  try {
    const url = new URL('https://www.omdbapi.com/');
    url.searchParams.set('apikey', OMDB_API_KEY);
    url.searchParams.set('t', title);
    if (year) url.searchParams.set('y', year);
    const response = await fetch(url, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error('OMDb HTTP ' + response.status);
    const data = await response.json();
    const rating = data.Response === 'True' && /^\d+(\.\d+)?$/.test(data.imdbRating || '') ? data.imdbRating : '';
    const metadata = {
      imdbRating: rating,
      imdbVotes: data.imdbVotes && data.imdbVotes !== 'N/A' ? data.imdbVotes : '',
      imdbID: data.imdbID && data.imdbID !== 'N/A' ? data.imdbID : ''
    };
    imdbRatingCache.set(cacheKey, { at: Date.now(), data: metadata });

    // Persist successful lookups so ratings survive restarts and are available
    // immediately on subsequent catalogue requests (not just in this process cache).
    if (movie.id && metadata.imdbRating) {
      await Movie.updateOne(
        { id: movie.id },
        { $set: {
          imdbID: metadata.imdbID || movie.imdbID || '',
          imdbRating: metadata.imdbRating,
          imdbVotes: metadata.imdbVotes || ''
        } }
      );
    }
    return { ...movie, ...metadata };
  } catch (err) {
    console.error('IMDb rating lookup failed for "' + title + '":', err.message);
    return movie;
  }
}

let imdbWarmupInProgress = false;

async function addImdbRatings(movies) {
  if (!OMDB_API_KEY || !movies.length) return movies;

  // Serve cached ratings immediately, then warm missing ratings in background.
  const now = Date.now();
  const response = movies.map(movie => {
    const title = imdbLookupTitle(movie);
    const year = imdbLookupYear(movie);
    const cached = imdbRatingCache.get(title.toLowerCase() + '|' + year);
    return cached && now - cached.at < IMDB_CACHE_TTL_MS
      ? { ...movie, ...cached.data }
      : movie;
  });

  if (!imdbWarmupInProgress) {
    imdbWarmupInProgress = true;
    (async () => {
      try {
        for (let i = 0; i < movies.length; i += 5) {
          await Promise.all(movies.slice(i, i + 5).map(getImdbMetadata));
        }
      } finally {
        imdbWarmupInProgress = false;
      }
    })().catch(err => console.error('IMDb background lookup failed:', err.message));
  }

  return response;
}

const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const TMDB_READ_ACCESS_TOKEN = process.env.TMDB_READ_ACCESS_TOKEN || '';
let lastTmdbSyncAt = 0;
let tmdbSyncInFlight = null;

async function syncTmdbMetadata() {
  if (!TMDB_API_KEY && !TMDB_READ_ACCESS_TOKEN) {
    return { enabled: false, imported: 0, message: 'TMDB credentials are not configured.' };
  }
  if (tmdbSyncInFlight) return tmdbSyncInFlight;
  tmdbSyncInFlight = (async () => {
    const endpoints = ['now_playing', 'upcoming', 'popular'];
    const headers = { accept: 'application/json' };
    const results = await Promise.all(endpoints.map(async endpoint => {
      const url = new URL(`https://api.themoviedb.org/3/movie/${endpoint}`);
      url.searchParams.set('language', 'en-US');
      url.searchParams.set('region', 'IN');
      url.searchParams.set('page', '1');
      if (TMDB_API_KEY) url.searchParams.set('api_key', TMDB_API_KEY);
      if (TMDB_READ_ACCESS_TOKEN) headers.Authorization = `Bearer ${TMDB_READ_ACCESS_TOKEN}`;
      const response = await fetch(url, { headers });
      if (!response.ok) throw new Error(`TMDB ${endpoint} request failed: HTTP ${response.status}`);
      const body = await response.json();
      return body.results || [];
    }));
    const unique = new Map();
    results.flat().forEach(movie => { if (movie && movie.id) unique.set(movie.id, movie); });
    let imported = 0;
    for (const movie of unique.values()) {
      const year = movie.release_date ? movie.release_date.slice(0, 4) : '';
      const category = movie.original_language === 'hi' ? 'Bollywood' : (['ta', 'te', 'ml', 'kn'].includes(movie.original_language) ? 'South Dubbed' : 'Hollywood');
      const doc = {
        id: `tmdb_${movie.id}`,
        title: movie.title || movie.original_title || 'Untitled',
        category,
        year: year || String(new Date().getFullYear()),
        qualityTag: 'MOVIE INFO',
        language: movie.original_language || 'Unknown',
        size: '',
        poster: movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : '',
        synopsis: movie.overview || 'Synopsis not available.',
        links: { '480p': '', '720p': '', '1080p': '' }
      };
      const result = await Movie.updateOne(
        { id: doc.id },
        { $setOnInsert: doc },
        { upsert: true }
      );
      if (result.upsertedCount) imported++;
    }
    lastTmdbSyncAt = Date.now();
    console.log(`TMDB metadata sync complete: ${imported} new titles`);
    return { enabled: true, imported, checked: unique.size, syncedAt: new Date(lastTmdbSyncAt).toISOString() };
  })();
  try { return await tmdbSyncInFlight; }
  finally { tmdbSyncInFlight = null; }
}

function maybeSyncTmdb() {
  if ((TMDB_API_KEY || TMDB_READ_ACCESS_TOKEN) && Date.now() - lastTmdbSyncAt > 12 * 60 * 60 * 1000) {
    syncTmdbMetadata().catch(err => console.error('TMDB metadata sync failed:', err.message));
  }
}

async function fetchOmdbMetadata(title, year, imdbID = '') {
  if (!OMDB_API_KEY || !title) return {};
  const url = new URL('https://www.omdbapi.com/');
  url.searchParams.set('apikey', OMDB_API_KEY);
  if (imdbID) url.searchParams.set('i', imdbID);
  else {
    url.searchParams.set('t', String(title).trim());
    if (year && /^\\d{4}$/.test(String(year))) url.searchParams.set('y', String(year));
  }
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error('OMDb HTTP ' + response.status);
  const data = await response.json();
  if (data.Response !== 'True') return {};
  return {
    imdbID: data.imdbID && data.imdbID !== 'N/A' ? data.imdbID : imdbID,
    imdbRating: data.imdbRating && data.imdbRating !== 'N/A' ? data.imdbRating : '',
    imdbVotes: data.imdbVotes && data.imdbVotes !== 'N/A' ? data.imdbVotes : '',
    year: String(data.Year || year || '').slice(0, 4),
    poster: data.Poster && data.Poster !== 'N/A' ? data.Poster : '',
    synopsis: data.Plot && data.Plot !== 'N/A' ? data.Plot : '',
    runtime: data.Runtime && data.Runtime !== 'N/A' ? Number.parseInt(data.Runtime, 10) || null : null
  };
}

async function fetchMovieMetadata(title, year) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) return {};
  let tmdbMetadata = {};
  if (TMDB_API_KEY || TMDB_READ_ACCESS_TOKEN) {
    try {
      const headers = { accept: 'application/json' };
      if (TMDB_READ_ACCESS_TOKEN) headers.Authorization = `Bearer ${TMDB_READ_ACCESS_TOKEN}`;
      const searchUrl = new URL('https://api.themoviedb.org/3/search/movie');
      searchUrl.searchParams.set('query', cleanTitle.slice(0, 120));
      searchUrl.searchParams.set('include_adult', 'false');
      searchUrl.searchParams.set('language', 'en-US');
      searchUrl.searchParams.set('region', 'IN');
      if (year && /^\\d{4}$/.test(String(year))) searchUrl.searchParams.set('year', String(year));
      if (TMDB_API_KEY) searchUrl.searchParams.set('api_key', TMDB_API_KEY);
      const searchResponse = await fetch(searchUrl, { headers });
      if (!searchResponse.ok) throw new Error('TMDB search HTTP ' + searchResponse.status);
      const matches = (await searchResponse.json()).results || [];
      if (matches.length) {
        const picked = matches[0];
        const detailUrl = new URL(`https://api.themoviedb.org/3/movie/${picked.id}`);
        detailUrl.searchParams.set('append_to_response', 'credits,external_ids');
        detailUrl.searchParams.set('language', 'en-US');
        if (TMDB_API_KEY) detailUrl.searchParams.set('api_key', TMDB_API_KEY);
        const detailResponse = await fetch(detailUrl, { headers });
        if (!detailResponse.ok) throw new Error('TMDB details HTTP ' + detailResponse.status);
        const detail = await detailResponse.json();
        const director = (detail.credits?.crew || []).find(person => person.job === 'Director')?.name || '';
        tmdbMetadata = {
          tmdbId: detail.id,
          imdbID: detail.external_ids?.imdb_id || '',
          year: (detail.release_date || '').slice(0, 4) || String(year || ''),
          releaseDate: detail.release_date || '',
          language: detail.original_language || '',
          poster: detail.poster_path ? `https://image.tmdb.org/t/p/w500${detail.poster_path}` : '',
          backdrop: detail.backdrop_path ? `https://image.tmdb.org/t/p/w1280${detail.backdrop_path}` : '',
          synopsis: detail.overview || '',
          genres: (detail.genres || []).map(genre => genre.name),
          runtime: detail.runtime || null,
          director,
          cast: (detail.credits?.cast || []).slice(0, 8).map(person => person.name)
        };
      }
    } catch (error) {
      console.error('TMDB automatic metadata lookup failed:', error.message);
    }
  }

  // Always attempt an immediate OMDb lookup on add: prefer the verified IMDb ID
  // from TMDB, otherwise search by the entered title and year.
  if (OMDB_API_KEY) {
    try {
      const omdbMetadata = await fetchOmdbMetadata(cleanTitle, year, tmdbMetadata.imdbID || '');
      return { ...omdbMetadata, ...tmdbMetadata,
        imdbID: tmdbMetadata.imdbID || omdbMetadata.imdbID || '',
        imdbRating: omdbMetadata.imdbRating || '',
        imdbVotes: omdbMetadata.imdbVotes || '',
        poster: tmdbMetadata.poster || omdbMetadata.poster || '',
        synopsis: tmdbMetadata.synopsis || omdbMetadata.synopsis || ''
      };
    } catch (error) {
      console.error('OMDb immediate IMDb lookup failed:', error.message);
    }
  }
  return tmdbMetadata;
}

// ---------- App ----------
const app = express();
app.set('trust proxy', 1); // needed behind Render/Railway proxies so req.ip is the real client
app.use(cors());
app.use(express.json({ limit: '100kb' }));

// Health check (used by Render/Railway)
app.get('/api/health', (_req, res) => res.json({ status: 'ok', app: 'CineVault' }));

// PUBLIC: list movies (?category=, ?search=, ?quality=)
app.get('/api/movies', async (req, res) => {
  maybeSyncTmdb();
  try {
    const { category, search, quality } = req.query;
    const filter = {};
    if (category && category !== 'All') {
      filter.category = new RegExp(`^${escapeRegex(String(category))}$`, 'i');
    }
    if (QUALITIES.includes(quality)) {
      filter[`links.${quality}`] = { $nin: ['', null] };
    }
    if (search && String(search).trim()) {
      const rx = new RegExp(escapeRegex(String(search).trim().slice(0, 100)), 'i');
      filter.$or = [{ title: rx }, { synopsis: rx }, { language: rx }];
    }
    const movies = await Movie.find(filter).sort({ createdAt: -1 }).select('-_id -__v').lean();
    const ratedMovies = await addImdbRatings(movies);
    res.json(ratedMovies);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load movies' });
  }
});

// PUBLIC: one movie
app.get('/api/movies/:id', async (req, res) => {
  try {
    const movie = await Movie.findOne({ id: req.params.id }).select('-_id -__v').lean();
    if (!movie) return res.status(404).json({ error: 'Movie not found' });
    res.json(movie);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load movie' });
  }
});

// PUBLIC: TMDB metadata sync status (never exposes credentials)
app.get('/api/tmdb/status', (_req, res) => {
  res.json({
    configured: Boolean(TMDB_API_KEY || TMDB_READ_ACCESS_TOKEN),
    lastSync: lastTmdbSyncAt ? new Date(lastTmdbSyncAt).toISOString() : null,
    intervalHours: 12,
    imdbConfigured: Boolean(OMDB_API_KEY),
    source: 'TMDB metadata and posters; IMDb ratings via OMDb when configured'
  });
});

// ADMIN: trigger a metadata-only TMDB import
app.post('/api/admin/tmdb-sync', requireAdmin, async (_req, res) => {
  try {
    const result = await syncTmdbMetadata();
    if (!result.enabled) return res.status(503).json(result);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('TMDB metadata sync failed:', err.message);
    res.status(502).json({ success: false, error: 'TMDB sync failed. Check the server configuration and TMDB credentials.' });
  }
});

// ADMIN: search TMDB and return verified movie metadata for the upload form
app.get('/api/admin/metadata-search', requireAdmin, async (req, res) => {
  try {
    const query = String(req.query.query || '').trim().slice(0, 120);
    if (query.length < 2) return res.status(400).json({ error: 'Enter at least 2 characters.' });
    if (!TMDB_API_KEY && !TMDB_READ_ACCESS_TOKEN) {
      return res.status(503).json({ error: 'TMDB_API_KEY or TMDB_READ_ACCESS_TOKEN is not configured on the server.' });
    }
    const headers = { accept: 'application/json' };
    if (TMDB_READ_ACCESS_TOKEN) headers.Authorization = `Bearer ${TMDB_READ_ACCESS_TOKEN}`;
    const searchUrl = new URL('https://api.themoviedb.org/3/search/movie');
    searchUrl.searchParams.set('query', query);
    searchUrl.searchParams.set('include_adult', 'false');
    searchUrl.searchParams.set('language', 'en-US');
    searchUrl.searchParams.set('region', 'IN');
    if (TMDB_API_KEY) searchUrl.searchParams.set('api_key', TMDB_API_KEY);
    const searchResponse = await fetch(searchUrl, { headers });
    if (!searchResponse.ok) throw new Error('TMDB search HTTP ' + searchResponse.status);
    const searchData = await searchResponse.json();
    const candidates = (searchData.results || []).slice(0, 8);
    const results = await Promise.all(candidates.map(async item => {
      const detailUrl = new URL(`https://api.themoviedb.org/3/movie/${item.id}`);
      detailUrl.searchParams.set('append_to_response', 'credits,external_ids');
      detailUrl.searchParams.set('language', 'en-US');
      if (TMDB_API_KEY) detailUrl.searchParams.set('api_key', TMDB_API_KEY);
      const detailResponse = await fetch(detailUrl, { headers });
      if (!detailResponse.ok) throw new Error('TMDB details HTTP ' + detailResponse.status);
      const detail = await detailResponse.json();
      const director = (detail.credits?.crew || []).find(person => person.job === 'Director')?.name || '';
      const cast = (detail.credits?.cast || []).slice(0, 8).map(person => person.name);
      const imdbID = detail.external_ids?.imdb_id || '';
      let imdbRating = '', imdbVotes = '';
      if (OMDB_API_KEY && imdbID) {
        try {
          const omdbUrl = new URL('https://www.omdbapi.com/');
          omdbUrl.searchParams.set('apikey', OMDB_API_KEY);
          omdbUrl.searchParams.set('i', imdbID);
          const omdbResponse = await fetch(omdbUrl);
          const omdb = await omdbResponse.json();
          if (omdb.Response === 'True') {
            imdbRating = omdb.imdbRating !== 'N/A' ? (omdb.imdbRating || '') : '';
            imdbVotes = omdb.imdbVotes !== 'N/A' ? (omdb.imdbVotes || '') : '';
          }
        } catch (error) { console.error('OMDb metadata lookup failed:', error.message); }
      }
      return {
        tmdbId: detail.id,
        title: detail.title || detail.original_title || '',
        year: (detail.release_date || '').slice(0, 4),
        releaseDate: detail.release_date || '',
        language: detail.original_language || '',
        poster: detail.poster_path ? `https://image.tmdb.org/t/p/w500${detail.poster_path}` : '',
        backdrop: detail.backdrop_path ? `https://image.tmdb.org/t/p/w1280${detail.backdrop_path}` : '',
        synopsis: detail.overview || '',
        genres: (detail.genres || []).map(genre => genre.name),
        runtime: detail.runtime || null,
        director, cast, imdbID, imdbRating, imdbVotes
      };
    }));
    res.json({ results });
  } catch (error) {
    console.error('Metadata search failed:', error.message);
    res.status(502).json({ error: 'Could not fetch movie metadata. Check TMDB credentials and try again.' });
  }
});

// ADMIN: check password
app.post('/api/admin/login', loginLimiter, (req, res) => {
  const { password } = req.body || {};
  if (password && safeEqual(password, ADMIN_PASSWORD)) {
    return res.json({ success: true, message: 'Authenticated' });
  }
  return res.status(401).json({ success: false, error: 'Wrong Admin Password' });
});

// ADMIN: add movie
app.post('/api/movies', requireAdmin, async (req, res) => {
  try {
    const { title, category, year, qualityTag, language, size, poster, synopsis, links = {}, tmdbId, imdbID, imdbRating, imdbVotes, genres, director, cast, runtime, backdrop, releaseDate } = req.body || {};
    if (!title || typeof title !== 'string') {
      return res.status(400).json({ error: 'Title is required.' });
    }
    let metadata = {};
    try {
      metadata = await fetchMovieMetadata(title.trim(), year);
    } catch (metadataError) {
      console.error('Automatic movie metadata lookup failed:', metadataError.message);
    }
    const cleanLinks = {};
    for (const q of QUALITIES) {
      const val = typeof links[q] === 'string' ? links[q].trim() : '';
      cleanLinks[q] = val && isHttpUrl(val) ? val : '';
    }
    if (!Object.values(cleanLinks).some(Boolean)) {
      return res.status(400).json({ error: 'Add at least one valid http(s) download link (480p/720p/1080p).' });
    }
    const movie = await Movie.create({
      id: 'mov_' + Date.now(),
      title: title.trim(),
      category: category || 'Bollywood',
      year: year || metadata.year || '2026',
      qualityTag: qualityTag || '1080p WEB-DL',
      language: language || metadata.language || 'Hindi / Dual Audio',
      size: size || '',
      poster: (typeof poster === 'string' && isHttpUrl(poster) ? poster.trim() : '') || metadata.poster || '',
      synopsis: synopsis || metadata.synopsis || 'Full HD movie available for direct download.',
      tmdbId: metadata.tmdbId || (Number.isInteger(Number(tmdbId)) && tmdbId ? Number(tmdbId) : null),
      imdbID: metadata.imdbID || (typeof imdbID === 'string' ? imdbID.slice(0, 30) : ''),
      imdbRating: metadata.imdbRating || (typeof imdbRating === 'string' ? imdbRating.slice(0, 10) : ''),
      imdbVotes: metadata.imdbVotes || (typeof imdbVotes === 'string' ? imdbVotes.slice(0, 30) : ''),
      genres: metadata.genres?.length ? metadata.genres : (Array.isArray(genres) ? genres.slice(0, 12).map(v => String(v).slice(0, 40)) : []),
      director: metadata.director || (typeof director === 'string' ? director.slice(0, 120) : ''),
      cast: metadata.cast?.length ? metadata.cast : (Array.isArray(cast) ? cast.slice(0, 12).map(v => String(v).slice(0, 100)) : []),
      runtime: metadata.runtime || (Number.isFinite(Number(runtime)) && Number(runtime) > 0 ? Number(runtime) : null),
      backdrop: metadata.backdrop || (typeof backdrop === 'string' && isHttpUrl(backdrop) ? backdrop : ''),
      releaseDate: metadata.releaseDate || (typeof releaseDate === 'string' ? releaseDate.slice(0, 20) : ''),
      links: cleanLinks
    });
    const out = movie.toObject();
    delete out._id; delete out.__v;
    res.status(201).json({ success: true, movie: out });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save movie' });
  }
});

// ADMIN: delete movie
app.delete('/api/movies/:id', requireAdmin, async (req, res) => {
  try {
    const result = await Movie.deleteOne({ id: req.params.id });
    if (!result.deletedCount) return res.status(404).json({ error: 'Movie not found' });
    res.json({ success: true, message: 'Movie deleted' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not delete movie' });
  }
});

// Unknown API routes -> JSON 404
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// Static: admin panel at /admin, public website at /
app.use('/admin', express.static(path.join(__dirname, 'admin')));
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// Error handler (bad JSON, oversized body, anything unexpected)
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

// ---------- Startup ----------
async function seedIfEmpty() {
  const count = await Movie.countDocuments();
  if (count > 0 || !fs.existsSync(SEED_FILE)) return;
  const seed = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
  await Movie.insertMany(seed.map(({ createdAt, updatedAt, ...m }) => m));
  console.log(`Seeded ${seed.length} movies from data/movies.json`);
}

let server;
async function start() {
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  console.log('MongoDB connected');
  await seedIfEmpty();
  maybeSyncTmdb();
  const tmdbTimer = setInterval(maybeSyncTmdb, 60 * 60 * 1000);
  if (tmdbTimer.unref) tmdbTimer.unref();
  server = app.listen(PORT, () => {
    console.log('=================================================');
    console.log(` CineVault website:  http://localhost:${PORT}`);
    console.log(` Admin panel:        http://localhost:${PORT}/admin`);
    console.log(` API:                http://localhost:${PORT}/api/movies`);
    console.log('=================================================');
  });
}

start().catch(err => {
  console.error('Startup failed:', err.message);
  process.exit(1);
});

async function shutdown() {
  if (server) server.close();
  await mongoose.disconnect();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// The main Render web service serves the public frontend at /, the admin panel at /admin, and the API under /api.
