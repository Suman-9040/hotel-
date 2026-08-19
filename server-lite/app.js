/**
 * app.js - Express application for the Hotel Management System.
 * No MySQL needed: data is served from the store (JSON file locally, Vercel KV on Vercel).
 * Imported by server.js (local) and api/index.js (Vercel serverless).
 */
const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { body, query, validationResult } = require('express-validator');

const store = require('./store');

const app = express();
const JWT_SECRET = process.env.JWT_SECRET || 'hotel_mgmt_super_secret_key_change_me_2026';
const PORT = process.env.PORT || 5000;

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------
function handleValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, message: errors.array()[0].msg });
  }
  return null;
}

function pad(n) { return String(n).padStart(2, '0'); }
function toDate(s) { const p = s.split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2])); }
function todayStr() { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function addDays(s, n) { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function diffDays(a, b) { return Math.round((toDate(a) - toDate(b)) / 86400000); }
function nowStr() { return new Date().toISOString().replace('T', ' ').slice(0, 19); }
function num(v) { return Number(v); }

// Half-open interval overlap: [a, b) vs [c, d)
function overlaps(a, b, c, d) { return a < d && c < b; }

// Number of overlapping days of [checkIn, checkOut) with [winStart, winEnd]
function overlapDays(checkIn, checkOut, winStart, winEnd) {
  const start = checkIn > winStart ? checkIn : winStart;
  const end = checkOut < winEnd ? checkOut : winEnd;
  const d = diffDays(end, start);
  return d > 0 ? d : 0;
}

function hasActiveBooking(roomId, checkIn, checkOut, excludeBookingId) {
  const d = store.data;
  return d.bookings.some(function (b) {
    if (b.room_id !== roomId) return false;
    if (b.status !== 'Confirmed' && b.status !== 'CheckedIn') return false;
    if (excludeBookingId && b.booking_id === excludeBookingId) return false;
    return overlaps(b.check_in_date, b.check_out_date, checkIn, checkOut);
  });
}

function latestPayment(bookingId) {
  const d = store.data;
  return d.payments
    .filter(function (p) { return p.booking_id === bookingId; })
    .sort(function (a, b) { return b.payment_id - a.payment_id; })[0] || null;
}

function freeRoomIfIdle(roomId) {
  const d = store.data;
  const active = d.bookings.some(function (b) {
    return b.room_id === roomId && (b.status === 'Confirmed' || b.status === 'CheckedIn');
  });
  if (!active) {
    const room = d.rooms.find(function (r) { return r.room_id === roomId; });
    if (room) room.status = 'Available';
  }
}

function hotelPublic(h) {
  const d = store.data;
  const roomPrices = d.rooms
    .filter(function (r) { return r.hotel_id === h.hotel_id && r.status === 'Available'; })
    .map(function (r) { return num(r.price_per_night); });
  const reviews = d.reviews.filter(function (rv) { return rv.hotel_id === h.hotel_id; });
  const avg = reviews.length ? reviews.reduce(function (s, rv) { return s + num(rv.rating); }, 0) / reviews.length : 0;
  return {
    hotel_id: h.hotel_id,
    name: h.name,
    city: h.city,
    address: h.address,
    description: h.description,
    star_rating: h.star_rating,
    image_url: h.image_url,
    created_at: h.created_at,
    avg_rating: Math.round(avg * 1000) / 1000,
    review_count: reviews.length,
    min_price: roomPrices.length ? Math.min.apply(null, roomPrices) : null,
    total_rooms: d.rooms.filter(function (r) { return r.hotel_id === h.hotel_id; }).length,
    available_rooms: roomPrices.length,
  };
}

// ------------------------------------------------------------
// Middleware
// ------------------------------------------------------------
function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ success: false, message: 'Authentication required. Please log in.' });
  }
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token. Please log in again.' });
  }
}

function authorizeAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required.' });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Access denied. Admin privileges required.' });
  }
  next();
}

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json());

// Health check
app.get('/api/health', (req, res) => {
  res.json({ success: true, message: 'Hotel Management API is running', time: new Date().toISOString() });
});

// ------------------------------------------------------------
// Auth
// ------------------------------------------------------------
app.post('/api/auth/register',
  [
    body('name').trim().isLength({ min: 2, max: 100 }).withMessage('Name must be between 2 and 100 characters.'),
    body('email').isEmail().withMessage('A valid email is required.').normalizeEmail(),
    body('password').isLength({ min: 6, max: 100 }).withMessage('Password must be at least 6 characters.'),
    body('phone').optional({ checkFalsy: true }).trim().isLength({ max: 20 }).withMessage('Phone is too long.'),
    body('role').optional().isIn(['customer', 'admin']).withMessage('Invalid role.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const { name, email, password, phone, role = 'customer' } = req.body;
    const finalRole = role === 'admin' ? 'customer' : role;
    try {
      const d = store.data;
      if (d.users.some(function (u) { return String(u.email).toLowerCase() === String(email).toLowerCase(); })) {
        return res.status(409).json({ success: false, message: 'An account with this email already exists.' });
      }
      const hashedPassword = await bcrypt.hash(password, 10);
      const user = {
        user_id: store.nextId('users', 'user_id'),
        name,
        email,
        password: hashedPassword,
        phone: phone || null,
        role: finalRole,
        is_active: 1,
        created_at: nowStr(),
      };
      d.users.push(user);
      await store.save();
      const token = jwt.sign({ user_id: user.user_id, name, email, role: finalRole }, JWT_SECRET, { expiresIn: '7d' });
      res.status(201).json({
        success: true,
        message: 'Account created successfully.',
        token,
        user: { user_id: user.user_id, name, email, phone: phone || '', role: finalRole },
      });
    } catch (err) { next(err); }
  });

app.post('/api/auth/login',
  [
    body('email').isEmail().withMessage('A valid email is required.').normalizeEmail(),
    body('password').notEmpty().withMessage('Password is required.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const { email, password } = req.body;
    try {
      const d = store.data;
      const user = d.users.find(function (u) { return String(u.email).toLowerCase() === String(email).toLowerCase(); });
      if (!user) {
        return res.status(401).json({ success: false, message: 'Invalid email or password.' });
      }
      if (num(user.is_active) !== 1) {
        return res.status(403).json({ success: false, message: 'This account has been deactivated. Contact the administrator.' });
      }
      const match = await bcrypt.compare(password, user.password);
      if (!match) {
        return res.status(401).json({ success: false, message: 'Invalid email or password.' });
      }
      const token = jwt.sign({ user_id: user.user_id, name: user.name, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
      res.json({
        success: true,
        message: 'Login successful.',
        token,
        user: { user_id: user.user_id, name: user.name, email: user.email, phone: user.phone, role: user.role },
      });
    } catch (err) { next(err); }
  });

app.get('/api/auth/me', authenticate, (req, res) => {
  const user = store.data.users.find(function (u) { return u.user_id === req.user.user_id; });
  if (!user) {
    return res.status(404).json({ success: false, message: 'User not found.' });
  }
  res.json({
    success: true,
    user: { user_id: user.user_id, name: user.name, email: user.email, phone: user.phone, role: user.role, is_active: user.is_active, created_at: user.created_at },
  });
});

// ------------------------------------------------------------
// Hotels
// ------------------------------------------------------------
app.get('/api/hotels',
  [
    query('min_price').optional().isFloat({ min: 0 }).withMessage('min_price must be a number.'),
    query('max_price').optional().isFloat({ min: 0 }).withMessage('max_price must be a number.'),
    query('star_rating').optional().isInt({ min: 1, max: 5 }).withMessage('star_rating must be 1-5.'),
  ],
  (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    try {
      const { city, min_price, max_price, star_rating } = req.query;
      const d = store.data;
      let hotels = d.hotels.slice();
      if (city && city.trim()) {
        const c = city.trim().toLowerCase();
        hotels = hotels.filter(function (h) { return String(h.city).toLowerCase().includes(c); });
      }
      if (min_price) {
        hotels = hotels.filter(function (h) {
          const prices = d.rooms.filter(function (r) { return r.hotel_id === h.hotel_id; }).map(function (r) { return num(r.price_per_night); });
          if (!prices.length) return false;
          const avg = prices.reduce(function (a, b) { return a + b; }, 0) / prices.length;
          return avg >= parseFloat(min_price);
        });
      }
      if (max_price) {
        hotels = hotels.filter(function (h) {
          const prices = d.rooms.filter(function (r) { return r.hotel_id === h.hotel_id; }).map(function (r) { return num(r.price_per_night); });
          if (!prices.length) return false;
          const avg = prices.reduce(function (a, b) { return a + b; }, 0) / prices.length;
          return avg <= parseFloat(max_price);
        });
      }
      if (star_rating) {
        hotels = hotels.filter(function (h) { return h.star_rating === parseInt(star_rating, 10); });
      }
      hotels.sort(function (a, b) {
        if (b.star_rating !== a.star_rating) return b.star_rating - a.star_rating;
        return String(a.name).localeCompare(String(b.name));
      });
      res.json({ success: true, hotels: hotels.map(hotelPublic) });
    } catch (err) { next(err); }
  });

app.get('/api/hotels/:id', (req, res, next) => {
  const hotelId = parseInt(req.params.id, 10);
  if (isNaN(hotelId)) return res.status(400).json({ success: false, message: 'Invalid hotel id.' });
  try {
    const d = store.data;
    const hotel = d.hotels.find(function (h) { return h.hotel_id === hotelId; });
    if (!hotel) return res.status(404).json({ success: false, message: 'Hotel not found.' });
    const rooms = d.rooms
      .filter(function (r) { return r.hotel_id === hotelId; })
      .sort(function (a, b) { return String(a.room_number).localeCompare(String(b.room_number), undefined, { numeric: true }); });
    rooms.forEach(function (r) { r.price_per_night = num(r.price_per_night); });
    const reviews = d.reviews
      .filter(function (rv) { return rv.hotel_id === hotelId; })
      .map(function (rv) {
        const u = d.users.find(function (u2) { return u2.user_id === rv.user_id; });
        return { review_id: rv.review_id, rating: rv.rating, comment: rv.comment, created_at: rv.created_at, user_name: u ? u.name : 'Guest' };
      })
      .sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
    const out = hotelPublic(hotel);
    delete out.min_price;
    delete out.total_rooms;
    delete out.available_rooms;
    res.json({ success: true, hotel: Object.assign({}, hotel, { avg_rating: out.avg_rating, review_count: out.review_count }), rooms, reviews });
  } catch (err) { next(err); }
});

app.post('/api/hotels',
  authenticate,
  authorizeAdmin,
  [
    body('name').trim().isLength({ min: 2, max: 150 }).withMessage('Hotel name must be 2-150 characters.'),
    body('city').trim().isLength({ min: 2, max: 100 }).withMessage('City must be 2-100 characters.'),
    body('address').trim().isLength({ min: 5, max: 255 }).withMessage('Address must be 5-255 characters.'),
    body('description').optional().trim().isLength({ max: 2000 }).withMessage('Description is too long.'),
    body('star_rating').isInt({ min: 1, max: 5 }).withMessage('Star rating must be 1-5.'),
    body('image_url').optional({ checkFalsy: true }).isURL().withMessage('image_url must be a valid URL.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    try {
      const { name, city, address, description, star_rating, image_url } = req.body;
      const d = store.data;
      const hotel = {
        hotel_id: store.nextId('hotels', 'hotel_id'),
        name, city, address,
        description: description || null,
        star_rating,
        image_url: image_url || null,
        created_by: req.user.user_id,
        created_at: nowStr(),
      };
      d.hotels.push(hotel);
      await store.save();
      res.status(201).json({ success: true, message: 'Hotel created.', hotel_id: hotel.hotel_id });
    } catch (err) { next(err); }
  });

app.put('/api/hotels/:id',
  authenticate,
  authorizeAdmin,
  [
    body('name').trim().isLength({ min: 2, max: 150 }).withMessage('Hotel name must be 2-150 characters.'),
    body('city').trim().isLength({ min: 2, max: 100 }).withMessage('City must be 2-100 characters.'),
    body('address').trim().isLength({ min: 5, max: 255 }).withMessage('Address must be 5-255 characters.'),
    body('description').optional().trim().isLength({ max: 2000 }).withMessage('Description is too long.'),
    body('star_rating').isInt({ min: 1, max: 5 }).withMessage('Star rating must be 1-5.'),
    body('image_url').optional({ checkFalsy: true }).isURL().withMessage('image_url must be a valid URL.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const hotelId = parseInt(req.params.id, 10);
    if (isNaN(hotelId)) return res.status(400).json({ success: false, message: 'Invalid hotel id.' });
    try {
      const d = store.data;
      const hotel = d.hotels.find(function (h) { return h.hotel_id === hotelId; });
      if (!hotel) return res.status(404).json({ success: false, message: 'Hotel not found.' });
      const { name, city, address, description, star_rating, image_url } = req.body;
      hotel.name = name; hotel.city = city; hotel.address = address;
      hotel.description = description || null; hotel.star_rating = star_rating; hotel.image_url = image_url || null;
      await store.save();
      res.json({ success: true, message: 'Hotel updated.' });
    } catch (err) { next(err); }
  });

app.delete('/api/hotels/:id', authenticate, authorizeAdmin, async (req, res, next) => {
  const hotelId = parseInt(req.params.id, 10);
  if (isNaN(hotelId)) return res.status(400).json({ success: false, message: 'Invalid hotel id.' });
  try {
    const d = store.data;
    const idx = d.hotels.findIndex(function (h) { return h.hotel_id === hotelId; });
    if (idx === -1) return res.status(404).json({ success: false, message: 'Hotel not found.' });
    d.hotels.splice(idx, 1);
    const roomIds = d.rooms.filter(function (r) { return r.hotel_id === hotelId; }).map(function (r) { return r.room_id; });
    d.rooms = d.rooms.filter(function (r) { return r.hotel_id !== hotelId; });
    d.reviews = d.reviews.filter(function (rv) { return rv.hotel_id !== hotelId; });
    d.bookings = d.bookings.filter(function (b) { return roomIds.indexOf(b.room_id) === -1; });
    d.payments = d.payments.filter(function (p) { return !d.bookings.some(function (b) { return b.booking_id === p.booking_id; }); });
    await store.save();
    res.json({ success: true, message: 'Hotel deleted.' });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------
// Rooms
// ------------------------------------------------------------
function roomWithHotel(r) {
  const h = store.data.hotels.find(function (h2) { return h2.hotel_id === r.hotel_id; });
  return Object.assign({}, r, {
    hotel_name: h ? h.name : null,
    city: h ? h.city : null,
    price_per_night: num(r.price_per_night),
  });
}

// GET /api/rooms/hotel/:hotelId/available?check_in=&check_out=
app.get('/api/rooms/hotel/:hotelId/available',
  [
    query('check_in').isISO8601().withMessage('A valid check_in date is required (YYYY-MM-DD).'),
    query('check_out').isISO8601().withMessage('A valid check_out date is required (YYYY-MM-DD).'),
  ],
  (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const hotelId = parseInt(req.params.hotelId, 10);
    if (isNaN(hotelId)) return res.status(400).json({ success: false, message: 'Invalid hotel id.' });
    const { check_in, check_out } = req.query;
    if (new Date(check_out) <= new Date(check_in)) {
      return res.status(400).json({ success: false, message: 'Check-out date must be after check-in date.' });
    }
    if (check_in < todayStr()) {
      return res.status(400).json({ success: false, message: 'Check-in date cannot be in the past.' });
    }
    try {
      const d = store.data;
      const rooms = d.rooms
        .filter(function (r) {
          return r.hotel_id === hotelId
            && r.status !== 'Maintenance'
            && !hasActiveBooking(r.room_id, check_in, check_out);
        })
        .map(roomWithHotel)
        .sort(function (a, b) { return a.price_per_night - b.price_per_night; });
      res.json({ success: true, rooms });
    } catch (err) { next(err); }
  });

// GET /api/rooms - admin list
app.get('/api/rooms', authenticate, authorizeAdmin, (req, res, next) => {
  const { hotel_id, status } = req.query;
  try {
    let rooms = store.data.rooms.slice();
    if (hotel_id) rooms = rooms.filter(function (r) { return r.hotel_id === parseInt(hotel_id, 10); });
    if (status) rooms = rooms.filter(function (r) { return r.status === status; });
    rooms = rooms
      .sort(function (a, b) { return a.hotel_id - b.hotel_id || String(a.room_number).localeCompare(String(b.room_number), undefined, { numeric: true }); })
      .map(roomWithHotel);
    res.json({ success: true, rooms });
  } catch (err) { next(err); }
});

// GET /api/rooms/:id
app.get('/api/rooms/:id', (req, res, next) => {
  const roomId = parseInt(req.params.id, 10);
  if (isNaN(roomId)) return res.status(400).json({ success: false, message: 'Invalid room id.' });
  try {
    const d = store.data;
    const room = d.rooms.find(function (r) { return r.room_id === roomId; });
    if (!room) return res.status(404).json({ success: false, message: 'Room not found.' });
    const h = d.hotels.find(function (h2) { return h2.hotel_id === room.hotel_id; });
    res.json({
      success: true,
      room: Object.assign({}, room, {
        price_per_night: num(room.price_per_night),
        hotel_name: h ? h.name : null,
        hotel_city: h ? h.city : null,
        hotel_address: h ? h.address : null,
        hotel_star_rating: h ? h.star_rating : null,
        hotel_image_url: h ? h.image_url : null,
      }),
    });
  } catch (err) { next(err); }
});

// POST /api/rooms - admin create
app.post('/api/rooms',
  authenticate,
  authorizeAdmin,
  [
    body('hotel_id').isInt().withMessage('hotel_id must be an integer.'),
    body('room_number').trim().isLength({ min: 1, max: 20 }).withMessage('Room number is required.'),
    body('room_type').isIn(['Single', 'Double', 'Deluxe', 'Suite']).withMessage('Invalid room type.'),
    body('price_per_night').isFloat({ min: 1 }).withMessage('Price must be greater than 0.'),
    body('capacity').isInt({ min: 1, max: 10 }).withMessage('Capacity must be 1-10.'),
    body('status').optional().isIn(['Available', 'Booked', 'Maintenance']).withMessage('Invalid room status.'),
    body('image_url').optional({ checkFalsy: true }).isURL().withMessage('image_url must be a valid URL.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const { hotel_id, room_number, room_type, price_per_night, capacity, status = 'Available', image_url } = req.body;
    try {
      const d = store.data;
      if (!d.hotels.some(function (h) { return h.hotel_id === parseInt(hotel_id, 10); })) {
        return res.status(404).json({ success: false, message: 'Hotel not found.' });
      }
      const dup = d.rooms.some(function (r) {
        return r.hotel_id === parseInt(hotel_id, 10) && String(r.room_number).toLowerCase() === String(room_number).toLowerCase();
      });
      if (dup) {
        return res.status(409).json({ success: false, message: 'A room with this number already exists in the hotel.' });
      }
      const room = {
        room_id: store.nextId('rooms', 'room_id'),
        hotel_id: parseInt(hotel_id, 10),
        room_number, room_type,
        price_per_night: parseFloat(price_per_night),
        capacity: parseInt(capacity, 10),
        status, image_url: image_url || null,
      };
      d.rooms.push(room);
      await store.save();
      res.status(201).json({ success: true, message: 'Room created.', room_id: room.room_id });
    } catch (err) { next(err); }
  });

// PUT /api/rooms/:id - admin update
app.put('/api/rooms/:id',
  authenticate,
  authorizeAdmin,
  [
    body('room_number').trim().isLength({ min: 1, max: 20 }).withMessage('Room number is required.'),
    body('room_type').isIn(['Single', 'Double', 'Deluxe', 'Suite']).withMessage('Invalid room type.'),
    body('price_per_night').isFloat({ min: 1 }).withMessage('Price must be greater than 0.'),
    body('capacity').isInt({ min: 1, max: 10 }).withMessage('Capacity must be 1-10.'),
    body('status').isIn(['Available', 'Booked', 'Maintenance']).withMessage('Invalid room status.'),
    body('image_url').optional({ checkFalsy: true }).isURL().withMessage('image_url must be a valid URL.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const roomId = parseInt(req.params.id, 10);
    if (isNaN(roomId)) return res.status(400).json({ success: false, message: 'Invalid room id.' });
    const { room_number, room_type, price_per_night, capacity, status, image_url } = req.body;
    try {
      const d = store.data;
      const room = d.rooms.find(function (r) { return r.room_id === roomId; });
      if (!room) return res.status(404).json({ success: false, message: 'Room not found.' });
      room.room_number = room_number;
      room.room_type = room_type;
      room.price_per_night = parseFloat(price_per_night);
      room.capacity = parseInt(capacity, 10);
      room.status = status;
      room.image_url = image_url || null;
      await store.save();
      res.json({ success: true, message: 'Room updated.' });
    } catch (err) { next(err); }
  });

// DELETE /api/rooms/:id - admin delete
app.delete('/api/rooms/:id', authenticate, authorizeAdmin, async (req, res, next) => {
  const roomId = parseInt(req.params.id, 10);
  if (isNaN(roomId)) return res.status(400).json({ success: false, message: 'Invalid room id.' });
  try {
    const d = store.data;
    const idx = d.rooms.findIndex(function (r) { return r.room_id === roomId; });
    if (idx === -1) return res.status(404).json({ success: false, message: 'Room not found.' });
    d.rooms.splice(idx, 1);
    d.bookings = d.bookings.filter(function (b) { return b.room_id !== roomId; });
    d.payments = d.payments.filter(function (p) { return !d.bookings.some(function (b) { return b.booking_id === p.booking_id; }); });
    await store.save();
    res.json({ success: true, message: 'Room deleted.' });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------
// Bookings
// ------------------------------------------------------------
function bookingView(b) {
  const d = store.data;
  const room = d.rooms.find(function (r) { return r.room_id === b.room_id; });
  const hotel = room ? d.hotels.find(function (h) { return h.hotel_id === room.hotel_id; }) : null;
  const pay = latestPayment(b.booking_id);
  const user = d.users.find(function (u) { return u.user_id === b.user_id; });
  return Object.assign({}, b, {
    total_amount: num(b.total_amount),
    room_number: room ? room.room_number : null,
    room_type: room ? room.room_type : null,
    hotel_id: hotel ? hotel.hotel_id : null,
    hotel_name: hotel ? hotel.name : null,
    hotel_city: hotel ? hotel.city : null,
    customer_name: user ? user.name : null,
    customer_email: user ? user.email : null,
    customer_phone: user ? user.phone : null,
    payment_status: pay ? pay.payment_status : null,
    transaction_ref: pay ? pay.transaction_ref : null,
  });
}

app.get('/api/bookings/my', authenticate, (req, res, next) => {
  try {
    const rows = store.data.bookings
      .filter(function (b) { return b.user_id === req.user.user_id; })
      .sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); })
      .map(bookingView);
    res.json({ success: true, bookings: rows });
  } catch (err) { next(err); }
});

app.get('/api/bookings', authenticate, authorizeAdmin, (req, res, next) => {
  try {
    let rows = store.data.bookings.slice();
    if (req.query.status) rows = rows.filter(function (b) { return b.status === req.query.status; });
    rows = rows
      .sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); })
      .map(bookingView);
    res.json({ success: true, bookings: rows });
  } catch (err) { next(err); }
});

app.get('/api/bookings/:id', authenticate, (req, res, next) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) return res.status(400).json({ success: false, message: 'Invalid booking id.' });
  try {
    const d = store.data;
    const booking = d.bookings.find(function (b) { return b.booking_id === bookingId; });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (req.user.role !== 'admin' && booking.user_id !== req.user.user_id) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }
    res.json({ success: true, booking: bookingView(booking) });
  } catch (err) { next(err); }
});

app.post('/api/bookings',
  authenticate,
  [
    body('room_id').isInt().withMessage('room_id must be an integer.'),
    body('check_in_date').isISO8601().withMessage('A valid check_in_date is required (YYYY-MM-DD).'),
    body('check_out_date').isISO8601().withMessage('A valid check_out_date is required (YYYY-MM-DD).'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const { room_id, check_in_date, check_out_date } = req.body;
    if (check_out_date <= check_in_date) {
      return res.status(400).json({ success: false, message: 'Check-out date must be after check-in date.' });
    }
    if (check_in_date < todayStr()) {
      return res.status(400).json({ success: false, message: 'Check-in date cannot be in the past.' });
    }
    try {
      const d = store.data;
      const room = d.rooms.find(function (r) { return r.room_id === parseInt(room_id, 10); });
      if (!room) return res.status(404).json({ success: false, message: 'Room not found.' });
      if (room.status === 'Maintenance') {
        return res.status(400).json({ success: false, message: 'This room is under maintenance and cannot be booked.' });
      }
      if (hasActiveBooking(room.room_id, check_in_date, check_out_date)) {
        return res.status(409).json({ success: false, message: 'This room is unavailable for the selected dates.' });
      }
      const nights = diffDays(check_out_date, check_in_date);
      const totalAmount = Math.round(nights * num(room.price_per_night) * 100) / 100;
      const booking = {
        booking_id: store.nextId('bookings', 'booking_id'),
        user_id: req.user.user_id,
        room_id: room.room_id,
        check_in_date,
        check_out_date,
        status: 'Pending',
        total_amount: totalAmount,
        created_at: nowStr(),
      };
      d.bookings.push(booking);
      if (room.status === 'Available') room.status = 'Booked';
      await store.save();
      res.status(201).json({
        success: true,
        message: 'Booking created. Please complete payment to confirm.',
        booking_id: booking.booking_id,
        total_amount: totalAmount,
        nights,
      });
    } catch (err) { next(err); }
  });

app.patch('/api/bookings/:id/cancel', authenticate, async (req, res, next) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) return res.status(400).json({ success: false, message: 'Invalid booking id.' });
  try {
    const d = store.data;
    const booking = d.bookings.find(function (b) { return b.booking_id === bookingId; });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (req.user.role !== 'admin' && booking.user_id !== req.user.user_id) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }
    if (booking.status === 'CheckedIn' || booking.status === 'CheckedOut') {
      return res.status(400).json({
        success: false,
        message: booking.status === 'CheckedIn'
          ? 'A checked-in booking cannot be cancelled.'
          : 'A completed (checked-out) booking cannot be cancelled.',
      });
    }
    if (booking.status === 'Cancelled') {
      return res.status(400).json({ success: false, message: 'This booking is already cancelled.' });
    }
    booking.status = 'Cancelled';
    freeRoomIfIdle(booking.room_id);
    await store.save();
    res.json({ success: true, message: 'Booking cancelled. The room is released for those dates.' });
  } catch (err) { next(err); }
});

app.patch('/api/bookings/:id/checkin', authenticate, authorizeAdmin, async (req, res, next) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) return res.status(400).json({ success: false, message: 'Invalid booking id.' });
  try {
    const d = store.data;
    const booking = d.bookings.find(function (b) { return b.booking_id === bookingId; });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (booking.status !== 'Confirmed') {
      return res.status(400).json({ success: false, message: 'Only confirmed bookings can be checked in.' });
    }
    booking.status = 'CheckedIn';
    const room = d.rooms.find(function (r) { return r.room_id === booking.room_id; });
    if (room) room.status = 'Booked';
    await store.save();
    res.json({ success: true, message: 'Guest checked in.' });
  } catch (err) { next(err); }
});

app.patch('/api/bookings/:id/checkout', authenticate, authorizeAdmin, async (req, res, next) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) return res.status(400).json({ success: false, message: 'Invalid booking id.' });
  try {
    const d = store.data;
    const booking = d.bookings.find(function (b) { return b.booking_id === bookingId; });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (booking.status !== 'CheckedIn') {
      return res.status(400).json({ success: false, message: 'Only checked-in bookings can be checked out.' });
    }
    booking.status = 'CheckedOut';
    freeRoomIfIdle(booking.room_id);
    await store.save();
    res.json({ success: true, message: 'Guest checked out.' });
  } catch (err) { next(err); }
});

app.patch('/api/bookings/:id/confirm', authenticate, authorizeAdmin, async (req, res, next) => {
  const bookingId = parseInt(req.params.id, 10);
  if (isNaN(bookingId)) return res.status(400).json({ success: false, message: 'Invalid booking id.' });
  try {
    const d = store.data;
    const booking = d.bookings.find(function (b) { return b.booking_id === bookingId; });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (booking.status !== 'Pending') {
      return res.status(400).json({ success: false, message: 'Only pending bookings can be confirmed.' });
    }
    booking.status = 'Confirmed';
    const room = d.rooms.find(function (r) { return r.room_id === booking.room_id; });
    if (room) room.status = 'Booked';
    await store.save();
    res.json({ success: true, message: 'Booking confirmed.' });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------
// Payments (mock gateway)
// ------------------------------------------------------------
app.post('/api/payments',
  authenticate,
  [
    body('booking_id').isInt().withMessage('booking_id must be an integer.'),
    body('payment_method').isIn(['Card', 'UPI', 'NetBanking']).withMessage('Invalid payment method.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const { booking_id, payment_method } = req.body;
    try {
      const d = store.data;
      const booking = d.bookings.find(function (b) { return b.booking_id === parseInt(booking_id, 10); });
      if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });
      if (req.user.role !== 'admin' && booking.user_id !== req.user.user_id) {
        return res.status(403).json({ success: false, message: 'Access denied.' });
      }
      const paid = d.payments.some(function (p) {
        return p.booking_id === booking.booking_id && p.payment_status === 'Success';
      });
      if (paid) return res.status(409).json({ success: false, message: 'This booking has already been paid for.' });
      if (booking.status === 'Cancelled') {
        return res.status(400).json({ success: false, message: 'A cancelled booking cannot be paid.' });
      }
      if (hasActiveBooking(booking.room_id, booking.check_in_date, booking.check_out_date, booking.booking_id)) {
        return res.status(409).json({
          success: false,
          message: 'This room is no longer available for those dates. Booking cannot be confirmed.',
        });
      }

      await new Promise((resolve) => setTimeout(resolve, 800));

      const mockCardLast = (req.body.card_number || '').slice(-1);
      const willFail = req.body.card_number ? ['1', '3', '5', '7', '9'].includes(mockCardLast) : false;

      const transaction_ref = crypto.randomBytes(8).toString('hex').toUpperCase();
      const payment_status = willFail ? 'Failed' : 'Success';
      const amount = num(booking.total_amount);

      d.payments.push({
        payment_id: store.nextId('payments', 'payment_id'),
        booking_id: booking.booking_id,
        amount,
        payment_method,
        payment_status,
        transaction_ref,
        paid_at: payment_status === 'Success' ? nowStr() : null,
      });

      if (payment_status === 'Success') {
        booking.status = 'Confirmed';
        const room = d.rooms.find(function (r) { return r.room_id === booking.room_id; });
        if (room) room.status = 'Booked';
        await store.save();
        return res.json({
          success: true,
          message: 'Payment successful. Your booking is confirmed.',
          payment: { payment_status, transaction_ref, amount, paid_at: new Date() },
        });
      }

      await store.save();
      res.status(402).json({
        success: false,
        message: 'Payment failed. Please try a different card.',
        payment: { payment_status, transaction_ref, amount },
      });
    } catch (err) { next(err); }
  });

app.get('/api/payments/booking/:bookingId', authenticate, (req, res, next) => {
  const bookingId = parseInt(req.params.bookingId, 10);
  if (isNaN(bookingId)) return res.status(400).json({ success: false, message: 'Invalid booking id.' });
  try {
    const payments = store.data.payments
      .filter(function (p) { return p.booking_id === bookingId; })
      .sort(function (a, b) { return b.payment_id - a.payment_id; });
    res.json({ success: true, payments });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------
// Reviews
// ------------------------------------------------------------
app.get('/api/reviews/hotel/:hotelId', (req, res, next) => {
  const hotelId = parseInt(req.params.hotelId, 10);
  if (isNaN(hotelId)) return res.status(400).json({ success: false, message: 'Invalid hotel id.' });
  try {
    const d = store.data;
    const reviews = d.reviews
      .filter(function (rv) { return rv.hotel_id === hotelId; })
      .map(function (rv) {
        const u = d.users.find(function (u2) { return u2.user_id === rv.user_id; });
        return { review_id: rv.review_id, rating: rv.rating, comment: rv.comment, created_at: rv.created_at, user_name: u ? u.name : 'Guest' };
      })
      .sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
    const ratings = d.reviews.filter(function (rv) { return rv.hotel_id === hotelId; });
    const avg = ratings.length ? ratings.reduce(function (s, rv) { return s + num(rv.rating); }, 0) / ratings.length : 0;
    res.json({
      success: true,
      reviews,
      summary: { avg_rating: Math.round(avg * 1000) / 1000, review_count: ratings.length },
    });
  } catch (err) { next(err); }
});

app.get('/api/reviews/my', authenticate, (req, res, next) => {
  try {
    const d = store.data;
    const reviews = d.reviews
      .filter(function (rv) { return rv.user_id === req.user.user_id; })
      .map(function (rv) {
        const h = d.hotels.find(function (h2) { return h2.hotel_id === rv.hotel_id; });
        return { review_id: rv.review_id, rating: rv.rating, comment: rv.comment, created_at: rv.created_at, hotel_id: rv.hotel_id, hotel_name: h ? h.name : null };
      })
      .sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
    res.json({ success: true, reviews });
  } catch (err) { next(err); }
});

app.get('/api/reviews/eligibility/:hotelId', authenticate, (req, res, next) => {
  const hotelId = parseInt(req.params.hotelId, 10);
  if (isNaN(hotelId)) return res.status(400).json({ success: false, message: 'Invalid hotel id.' });
  try {
    const d = store.data;
    const roomIds = d.rooms.filter(function (r) { return r.hotel_id === hotelId; }).map(function (r) { return r.room_id; });
    const eligible = d.bookings.some(function (b) {
      return b.user_id === req.user.user_id && b.status === 'CheckedOut' && roomIds.indexOf(b.room_id) !== -1;
    });
    const alreadyReviewed = d.reviews.some(function (rv) {
      return rv.user_id === req.user.user_id && rv.hotel_id === hotelId;
    });
    res.json({ success: true, eligible, alreadyReviewed });
  } catch (err) { next(err); }
});

app.post('/api/reviews',
  authenticate,
  [
    body('hotel_id').isInt().withMessage('hotel_id must be an integer.'),
    body('rating').isInt({ min: 1, max: 5 }).withMessage('Rating must be between 1 and 5.'),
    body('comment').optional({ checkFalsy: true }).trim().isLength({ max: 2000 }).withMessage('Comment is too long.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const { hotel_id, rating, comment } = req.body;
    try {
      const d = store.data;
      const hotelId = parseInt(hotel_id, 10);
      if (!d.hotels.some(function (h) { return h.hotel_id === hotelId; })) {
        return res.status(404).json({ success: false, message: 'Hotel not found.' });
      }
      const already = d.reviews.some(function (rv) {
        return rv.user_id === req.user.user_id && rv.hotel_id === hotelId;
      });
      if (already) {
        return res.status(409).json({ success: false, message: 'You have already reviewed this hotel.' });
      }
      const roomIds = d.rooms.filter(function (r) { return r.hotel_id === hotelId; }).map(function (r) { return r.room_id; });
      const completed = d.bookings.some(function (b) {
        return b.user_id === req.user.user_id && b.status === 'CheckedOut' && roomIds.indexOf(b.room_id) !== -1;
      });
      if (!completed) {
        return res.status(403).json({
          success: false,
          message: 'You can only review a hotel after completing a checked-out stay.',
        });
      }
      const review = {
        review_id: store.nextId('reviews', 'review_id'),
        user_id: req.user.user_id,
        hotel_id: hotelId,
        rating: parseInt(rating, 10),
        comment: comment || null,
        created_at: nowStr(),
      };
      d.reviews.push(review);
      await store.save();
      res.status(201).json({ success: true, message: 'Review submitted. Thank you!', review_id: review.review_id });
    } catch (err) { next(err); }
  });

// ------------------------------------------------------------
// Reports
// ------------------------------------------------------------
app.get('/api/reports/revenue',
  authenticate,
  authorizeAdmin,
  [
    query('from').isISO8601().withMessage('A valid from date is required (YYYY-MM-DD).'),
    query('to').isISO8601().withMessage('A valid to date is required (YYYY-MM-DD).'),
  ],
  (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const { from, to } = req.query;
    if (new Date(to) < new Date(from)) {
      return res.status(400).json({ success: false, message: 'to date cannot be before from date.' });
    }
    try {
      const rows = store.data.payments.filter(function (p) {
        if (p.payment_status !== 'Success') return false;
        if (!p.paid_at) return false;
        const day = String(p.paid_at).slice(0, 10);
        return day >= from && day <= to;
      });
      const total_revenue = Math.round(rows.reduce(function (s, p) { return s + num(p.amount); }, 0) * 100) / 100;
      res.json({ success: true, from, to, total_revenue, total_transactions: rows.length });
    } catch (err) { next(err); }
  });

app.get('/api/reports/occupancy', authenticate, authorizeAdmin, (req, res, next) => {
  try {
    const d = store.data;
    const today = todayStr();
    const winStart = addDays(today, -30);
    const occupancy = d.hotels.map(function (h) {
      const rooms = d.rooms.filter(function (r) { return r.hotel_id === h.hotel_id; });
      const occupied = d.bookings.reduce(function (sum, b) {
        if (b.status !== 'Confirmed' && b.status !== 'CheckedIn') return sum;
        if (!rooms.some(function (r) { return r.room_id === b.room_id; })) return sum;
        return sum + overlapDays(b.check_in_date, b.check_out_date, winStart, today);
      }, 0);
      const available = rooms.length * 30;
      return {
        hotel_id: h.hotel_id,
        hotel_name: h.name,
        total_rooms: rooms.length,
        occupied_room_nights: occupied,
        available_room_nights: available,
        occupancy_rate: available > 0 ? Math.round((occupied / available) * 10000) / 100 : 0,
      };
    }).sort(function (a, b) { return b.occupied_room_nights - a.occupied_room_nights; });
    res.json({ success: true, occupancy });
  } catch (err) { next(err); }
});

app.get('/api/reports/bookings-by-status', authenticate, authorizeAdmin, (req, res, next) => {
  try {
    const counts = {};
    store.data.bookings.forEach(function (b) { counts[b.status] = (counts[b.status] || 0) + 1; });
    const statuses = Object.keys(counts).map(function (s) { return { status: s, count: counts[s] }; });
    res.json({ success: true, statuses });
  } catch (err) { next(err); }
});

app.get('/api/reports/top-rated-hotels', authenticate, authorizeAdmin, (req, res, next) => {
  try {
    const d = store.data;
    const hotels = d.hotels
      .map(function (h) {
        const reviews = d.reviews.filter(function (rv) { return rv.hotel_id === h.hotel_id; });
        const avg = reviews.length ? reviews.reduce(function (s, rv) { return s + num(rv.rating); }, 0) / reviews.length : 0;
        return {
          hotel_id: h.hotel_id,
          hotel_name: h.name,
          city: h.city,
          avg_rating: Math.round(avg * 1000) / 1000,
          review_count: reviews.length,
        };
      })
      .filter(function (h) { return h.review_count > 0; })
      .sort(function (a, b) { return b.avg_rating - a.avg_rating || b.review_count - a.review_count; })
      .slice(0, 10);
    res.json({ success: true, hotels });
  } catch (err) { next(err); }
});

app.get('/api/reports/dashboard', authenticate, authorizeAdmin, (req, res, next) => {
  try {
    const d = store.data;
    const today = todayStr();
    const winStart = addDays(today, -30);
    const successful = d.payments.filter(function (p) { return p.payment_status === 'Success'; });
    const total_revenue = Math.round(successful.reduce(function (s, p) { return s + num(p.amount); }, 0) * 100) / 100;
    const occupied = d.bookings.reduce(function (sum, b) {
      if (b.status !== 'Confirmed' && b.status !== 'CheckedIn') return sum;
      return sum + overlapDays(b.check_in_date, b.check_out_date, winStart, today);
    }, 0);
    const available = d.rooms.length * 30;
    res.json({
      success: true,
      summary: {
        total_revenue,
        total_bookings: d.bookings.length,
        total_customers: d.users.filter(function (u) { return u.role === 'customer'; }).length,
        total_hotels: d.hotels.length,
        total_rooms: d.rooms.length,
        occupancy_rate: available > 0 ? Math.round((occupied / available) * 10000) / 100 : 0,
      },
    });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------
// Customers (admin)
// ------------------------------------------------------------
app.get('/api/customers', authenticate, authorizeAdmin, (req, res, next) => {
  const { search, is_active } = req.query;
  try {
    const d = store.data;
    let customers = d.users.filter(function (u) { return u.role === 'customer'; });
    if (search && search.trim()) {
      const s = search.trim().toLowerCase();
      customers = customers.filter(function (u) {
        return String(u.name || '').toLowerCase().includes(s)
          || String(u.email || '').toLowerCase().includes(s)
          || String(u.phone || '').toLowerCase().includes(s);
      });
    }
    if (is_active !== undefined && is_active !== '') {
      const active = (is_active === '1' || is_active === 'true') ? 1 : 0;
      customers = customers.filter(function (u) { return num(u.is_active) === active; });
    }
    customers = customers
      .map(function (u) {
        return {
          user_id: u.user_id, name: u.name, email: u.email, phone: u.phone,
          is_active: u.is_active, created_at: u.created_at,
          booking_count: d.bookings.filter(function (b) { return b.user_id === u.user_id; }).length,
        };
      })
      .sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
    res.json({ success: true, customers });
  } catch (err) { next(err); }
});

app.get('/api/customers/:id', authenticate, authorizeAdmin, (req, res, next) => {
  const customerId = parseInt(req.params.id, 10);
  if (isNaN(customerId)) return res.status(400).json({ success: false, message: 'Invalid customer id.' });
  try {
    const d = store.data;
    const customer = d.users.find(function (u) { return u.user_id === customerId && u.role === 'customer'; });
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
    const bookings = d.bookings
      .filter(function (b) { return b.user_id === customerId; })
      .sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); })
      .map(function (b) {
        const room = d.rooms.find(function (r) { return r.room_id === b.room_id; });
        const hotel = room ? d.hotels.find(function (h) { return h.hotel_id === room.hotel_id; }) : null;
        return Object.assign({}, b, {
          total_amount: num(b.total_amount),
          room_number: room ? room.room_number : null,
          hotel_name: hotel ? hotel.name : null,
        });
      });
    res.json({
      success: true,
      customer: { user_id: customer.user_id, name: customer.name, email: customer.email, phone: customer.phone, is_active: customer.is_active, created_at: customer.created_at },
      bookings,
    });
  } catch (err) { next(err); }
});

app.put('/api/customers/:id',
  authenticate,
  authorizeAdmin,
  [
    body('name').trim().isLength({ min: 2, max: 100 }).withMessage('Name must be 2-100 characters.'),
    body('phone').optional({ checkFalsy: true }).trim().isLength({ max: 20 }).withMessage('Phone is too long.'),
    body('password').optional({ checkFalsy: true }).isLength({ min: 6, max: 100 }).withMessage('Password must be at least 6 characters.'),
  ],
  async (req, res, next) => {
    const invalid = handleValidation(req, res);
    if (invalid) return;
    const customerId = parseInt(req.params.id, 10);
    if (isNaN(customerId)) return res.status(400).json({ success: false, message: 'Invalid customer id.' });
    const { name, phone, password } = req.body;
    try {
      const d = store.data;
      const customer = d.users.find(function (u) { return u.user_id === customerId && u.role === 'customer'; });
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
      customer.name = name;
      customer.phone = phone || null;
      if (password) customer.password = await bcrypt.hash(password, 10);
      await store.save();
      res.json({ success: true, message: 'Customer updated.' });
    } catch (err) { next(err); }
  });

app.patch('/api/customers/:id/status', authenticate, authorizeAdmin, async (req, res, next) => {
  const customerId = parseInt(req.params.id, 10);
  if (isNaN(customerId)) return res.status(400).json({ success: false, message: 'Invalid customer id.' });
  const { is_active } = req.body;
  if (typeof is_active !== 'boolean' && !['0', '1'].includes(String(is_active))) {
    return res.status(400).json({ success: false, message: 'is_active must be true or false.' });
  }
  const active = (is_active === true || is_active === 1 || is_active === '1') ? 1 : 0;
  try {
    const d = store.data;
    const customer = d.users.find(function (u) { return u.user_id === customerId && u.role === 'customer'; });
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
    customer.is_active = active;
    await store.save();
    res.json({ success: true, message: active ? 'Customer activated.' : 'Customer deactivated.' });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------
// Frontend + fallbacks
// ------------------------------------------------------------
// On Vercel the static files are served from public/ by the platform, not this function.
if (process.env.VERCEL !== '1') {
  app.use(express.static(path.join(__dirname, '..', 'public')));
}

app.use((req, res) => {
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });
});

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ success: false, message: 'Internal server error. Please try again later.' });
});

module.exports = { app, PORT };