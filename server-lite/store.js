/**
 * store.js - data store for the Hotel Management System.
 *
 * - Local (default): persists to data.json next to this file.
 * - Vercel: when KV_REST_API_URL / KV_REST_API_TOKEN are set, persists to
 *   Vercel KV (Redis) under a single key. Serverless filesystems are read-only,
 *   so KV is required for durable writes on Vercel.
 */
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'data.json');
// Requiring the seed ensures the bundler ships it inside the serverless function.
const seedData = require('./data.json');

const { kv } = require('@vercel/kv');
const KV_KEY = 'hms:data';

let data = null;

function kvEnabled() {
  return !!(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN);
}

function readSeed() {
  const d = JSON.parse(JSON.stringify(seedData));
  ['users', 'hotels', 'rooms', 'bookings', 'payments', 'reviews'].forEach(function (key) {
    if (!Array.isArray(d[key])) d[key] = [];
  });
  return d;
}

async function load() {
  if (data) return data;
  if (kvEnabled()) {
    try {
      const remote = await kv.get(KV_KEY);
      if (remote && Array.isArray(remote.users) && Array.isArray(remote.bookings)) {
        data = remote;
        return data;
      }
    } catch (e) {
      console.error('KV load failed, falling back to seed:', e.message);
    }
    data = readSeed();
    await save();
    return data;
  }
  data = readSeed();
  return data;
}

async function save() {
  if (kvEnabled()) {
    try {
      await kv.set(KV_KEY, data);
    } catch (e) {
      console.error('KV save failed:', e.message);
    }
  } else {
    try {
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) {
      console.error('File save failed:', e.message);
    }
  }
}

function nextId(collection, pk) {
  const arr = data[collection] || [];
  return arr.reduce(function (m, r) {
    const v = Number(r[pk]) || 0;
    return v > m ? v : m;
  }, 0) + 1;
}

module.exports = { load, save, nextId, kvEnabled, get data() { if (!data) data = readSeed(); return data; } };