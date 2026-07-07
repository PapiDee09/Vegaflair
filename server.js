const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
require('dotenv').config();
const nodemailer = require('nodemailer');

const app = express();
const port = process.env.PORT || 4000;
const dataPath = path.join(__dirname, 'data', 'db.json');

const defaultData = {
  products: [
    {
      id: 1,
      name: 'Velvet Sovereign',
      category: 'New Arrivals',
      description: 'Evening Dress',
      price: 980,
      image: 'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=900&q=80',
      featured: 1
    },
    {
      id: 2,
      name: 'Golden Hour Coat',
      category: 'New Arrivals',
      description: 'Tailored Layer',
      price: 760,
      image: 'https://images.unsplash.com/photo-1529139574466-a303027c1d8b?auto=format&fit=crop&w=900&q=80',
      featured: 1
    },
    {
      id: 3,
      name: 'Moonlit Set',
      category: 'New Arrivals',
      description: 'Silk Ensemble',
      price: 840,
      image: 'https://images.unsplash.com/photo-1496747611176-843222e1e57c?auto=format&fit=crop&w=900&q=80',
      featured: 1
    },
    {
      id: 4,
      name: 'Velour Aura',
      category: 'New Arrivals',
      description: 'Signature Gown',
      price: 1240,
      image: 'https://images.unsplash.com/photo-1515886657613-9f3515b0c78f?auto=format&fit=crop&w=900&q=80',
      featured: 1
    }
  ],
  cart: [],
  orders: [],
  users: [
    {
      id: 1,
      email: 'client@vegaflair.test',
      password: 'velvet123',
      name: 'Valentina',
      balance: 1250,
      discount: 0,
      essentials: ['Tailored Measurements', 'Preferred Palette: Burnt Matte Orange', 'Size: 36'],
      measurements: {
        bust: '34"',
        waist: '26"',
        hips: '38"',
        shoulders: '15"',
        sleeve: '24"',
        fullLength: '46"'
      }
    }
  ],
  sessions: []
};

const normalizeMeasurements = (measurements) => {
  const defaultSheet = {
    bust: 'Not set',
    waist: 'Not set',
    hips: 'Not set',
    shoulders: 'Not set',
    sleeve: 'Not set',
    fullLength: 'Not set'
  };

  if (!measurements || typeof measurements !== 'object') {
    return {
      starting: { ...defaultSheet },
      current: { ...defaultSheet },
      lastUpdated: null
    };
  }

  if (measurements.starting && typeof measurements.starting === 'object') {
    measurements.starting = { ...defaultSheet, ...measurements.starting };
  } else if (measurements.starting) {
    measurements.starting = { ...defaultSheet };
  } else {
    measurements.starting = { ...defaultSheet };
  }

  if (measurements.current && typeof measurements.current === 'object') {
    measurements.current = { ...defaultSheet, ...measurements.current };
  } else if (measurements.current) {
    measurements.current = { ...defaultSheet };
  } else {
    measurements.current = { ...defaultSheet };
  }

  return {
    starting: measurements.starting,
    current: measurements.current,
    lastUpdated: measurements.lastUpdated || null
  };
};

const loadDb = () => {
  if (!fs.existsSync(dataPath)) {
    fs.mkdirSync(path.dirname(dataPath), { recursive: true });
    fs.writeFileSync(dataPath, JSON.stringify(defaultData, null, 2), 'utf8');
  }
  const raw = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
  // Ensure expected collections exist (backward compat)
  raw.products = Array.isArray(raw.products) ? raw.products : defaultData.products.slice();
  raw.cart = Array.isArray(raw.cart) ? raw.cart : [];
  raw.orders = Array.isArray(raw.orders) ? raw.orders : [];
  raw.users = Array.isArray(raw.users) ? raw.users : defaultData.users.slice();
  raw.users = raw.users.map((u) => ({
    ...u,
    verified: u.verified !== false,
    discount: typeof u.discount === 'number' ? u.discount : 0,
    measurements: normalizeMeasurements(u.measurements)
  }));
  raw.sessions = Array.isArray(raw.sessions) ? raw.sessions : [];
  return raw;
};

const saveDb = (data) => {
  fs.writeFileSync(dataPath, JSON.stringify(data, null, 2), 'utf8');
};

// Ensure any plain-text demo passwords are hashed on startup
const ensureHashedPasswords = () => {
  const db = loadDb();
  let changed = false;
  db.users = db.users.map((u) => {
    if (u.password && !u.password.startsWith('$2')) {
      const salt = bcrypt.genSaltSync(10);
      u.password = bcrypt.hashSync(String(u.password), salt);
      changed = true;
    }
    return u;
  });
  if (changed) saveDb(db);
};

ensureHashedPasswords();

const generateOtp = () => String(Math.floor(100000 + Math.random() * 900000));

const createEmailTransporter = async () => {
  const host = process.env.EMAIL_HOST;
  const port = process.env.EMAIL_PORT ? Number(process.env.EMAIL_PORT) : undefined;
  const user = process.env.EMAIL_USER;
  const pass = process.env.EMAIL_PASS;
  const secure = process.env.EMAIL_SECURE === 'true';

  if (host && port && user && pass) {
    return nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user, pass }
    });
  }

  console.warn('No SMTP env configuration found. Falling back to Ethereal test SMTP for local development.');
  const testAccount = await nodemailer.createTestAccount();
  return nodemailer.createTransport({
    host: 'smtp.ethereal.email',
    port: 587,
    secure: false,
    auth: { user: testAccount.user, pass: testAccount.pass }
  });
};

let emailTransporter;
const initEmailTransporter = async () => {
  const host = process.env.EMAIL_HOST;
  const port = process.env.EMAIL_PORT ? Number(process.env.EMAIL_PORT) : undefined;
  const user = process.env.EMAIL_USER;
  const pass = process.env.EMAIL_PASS;

  emailTransporter = await createEmailTransporter();
  if (!emailTransporter) {
    console.warn('Email transporter could not be initialized. OTP email sending will be disabled.');
    return;
  }

  try {
    await emailTransporter.verify();
    console.log('Email transporter is configured and ready.');
  } catch (err) {
    console.warn('Email transporter verification failed:', err.message);
    if (host && port && user && pass) {
      console.warn('Falling back to Ethereal test SMTP because configured SMTP failed.');
      const testAccount = await nodemailer.createTestAccount();
      emailTransporter = nodemailer.createTransport({
        host: 'smtp.ethereal.email',
        port: 587,
        secure: false,
        auth: { user: testAccount.user, pass: testAccount.pass }
      });
      try {
        await emailTransporter.verify();
        console.log('Ethereal test SMTP transporter configured and ready.');
      } catch (etherealErr) {
        console.warn('Ethereal transporter verification failed:', etherealErr.message);
      }
    }
  }
};

initEmailTransporter();

const sendOtp = async (email, otp) => {
  const from = process.env.EMAIL_FROM || 'VEGAFLAIR <no-reply@vegaflair.com>';
  const subject = 'Your VEGAFLAIR verification code';
  const text = `Your VEGAFLAIR verification code is ${otp}. It expires in 15 minutes.`;
  const html = `
    <div style="font-family:Arial, sans-serif;line-height:1.5;color:#222;">
      <h2 style="margin-bottom:0.5rem;color:#a8521f;">VEGAFLAIR Verification</h2>
      <p>Your one-time verification code is:</p>
      <p style="font-size:1.4rem;font-weight:700;letter-spacing:0.12em;margin:1rem 0;">${otp}</p>
      <p style="margin:0;">It expires in 15 minutes.</p>
    </div>
  `;

  if (!emailTransporter) {
    console.warn('Email transporter not configured. OTP not sent to', email);
    throw new Error('Email transporter not configured');
  }

  try {
    const info = await emailTransporter.sendMail({
      from,
      to: email,
      subject,
      text,
      html
    });

    const previewUrl = nodemailer.getTestMessageUrl(info);
    if (previewUrl) {
      console.log('OTP email preview URL:', previewUrl);
    }
  } catch (err) {
    console.warn('Failed to send OTP email to', email, err.message);
    throw err;
  }
};

const SESSION_TTL_MS = 1000 * 60 * 60; // 1 hour

app.use(express.json());
app.use(express.static(path.join(__dirname)));

app.get('/api/products', (req, res) => {
  const db = loadDb();
  res.json(db.products.sort((a, b) => b.featured - a.featured || a.id - b.id));
});

app.get('/api/cart', (req, res) => {
  const db = loadDb();
  const cartItems = db.cart.map((item) => {
    const product = db.products.find((product) => product.id === item.productId);
    return {
      id: item.id,
      productId: item.productId,
      quantity: item.quantity,
      name: product?.name || 'Unknown',
      price: product?.price || 0,
      image: product?.image || '',
      description: product?.description || ''
    };
  });
  res.json(cartItems);
});

app.post('/api/cart', (req, res) => {
  const { productId, quantity = 1 } = req.body;
  if (!productId) {
    return res.status(400).json({ error: 'Missing productId.' });
  }

  const db = loadDb();
  const product = db.products.find((item) => item.id === Number(productId));
  if (!product) {
    return res.status(404).json({ error: 'Product not found.' });
  }

  const existing = db.cart.find((item) => item.productId === product.id);
  if (existing) {
    existing.quantity += Number(quantity);
  } else {
    const nextId = db.cart.length ? Math.max(...db.cart.map((item) => item.id)) + 1 : 1;
    db.cart.push({ id: nextId, productId: product.id, quantity: Number(quantity) });
  }
  saveDb(db);
  res.json({ success: true });
});

app.put('/api/cart/:id', (req, res) => {
  const id = Number(req.params.id);
  const { quantity } = req.body;
  if (quantity == null) {
    return res.status(400).json({ error: 'Missing quantity.' });
  }

  const db = loadDb();
  const item = db.cart.find((entry) => entry.id === id);
  if (!item) {
    return res.status(404).json({ error: 'Cart item not found.' });
  }

  item.quantity = Number(quantity);
  saveDb(db);
  res.json({ success: true });
});

app.delete('/api/cart/:id', (req, res) => {
  const id = Number(req.params.id);
  const db = loadDb();
  db.cart = db.cart.filter((item) => item.id !== id);
  saveDb(db);
  res.json({ success: true });
});

const getTokenFromRequest = (req) => {
  const auth = req.get('authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : (req.query.token || req.get('x-auth-token'));
};

app.post('/api/checkout', (req, res) => {
  const token = getTokenFromRequest(req);
  const db = loadDb();
  const cartItems = db.cart;
  if (!Array.isArray(cartItems) || !cartItems.length) {
    return res.status(400).json({ error: 'Your cart is empty.' });
  }

  const session = token ? db.sessions.find((s) => s.token === token) : null;
  const userId = session ? session.userId : null;
  const orderItems = cartItems.map((item) => {
    const product = db.products.find((product) => product.id === item.productId);
    return {
      productId: item.productId,
      quantity: item.quantity,
      name: product?.name || 'Unknown item',
      price: product?.price || 0,
      image: product?.image || '',
      description: product?.description || ''
    };
  });

  const totalQuantity = orderItems.reduce((sum, item) => sum + item.quantity, 0);
  const subtotal = orderItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const discountRate = totalQuantity >= 5 ? 0.2 : 0;
  const discountAmount = subtotal * discountRate;
  const total = subtotal - discountAmount;

  const location = req.body.location && typeof req.body.location === 'object'
    ? {
        latitude: Number(req.body.location.latitude) || null,
        longitude: Number(req.body.location.longitude) || null,
        accuracy: req.body.location.accuracy != null ? Number(req.body.location.accuracy) : null,
        source: req.body.location.source || 'browser'
      }
    : { latitude: null, longitude: null, accuracy: null, source: 'unknown' };

  const nextOrderId = db.orders.length ? Math.max(...db.orders.map((order) => order.id)) + 1 : 1;
  const order = {
    id: nextOrderId,
    userId,
    items: orderItems,
    totalQuantity,
    subtotal,
    discountRate,
    discountAmount,
    total,
    location,
    createdAt: new Date().toISOString()
  };

  db.orders.push(order);
  db.cart = [];
  saveDb(db);
  res.json({ success: true, order });
});

app.get('/api/orders', (req, res) => {
  const token = getTokenFromRequest(req);
  if (!token) {
    return res.status(401).json({ error: 'Missing token' });
  }
  const db = loadDb();
  const session = db.sessions.find((s) => s.token === token);
  if (!session) return res.status(401).json({ error: 'Invalid session' });
  if (session.expiresAt && new Date(session.expiresAt) < new Date()) {
    db.sessions = db.sessions.filter((s) => s.token !== token);
    saveDb(db);
    return res.status(401).json({ error: 'Session expired' });
  }

  const userOrders = db.orders
    .filter((order) => order.userId === session.userId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  res.json(userOrders);
});

app.post('/api/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required.' });
  }

  const db = loadDb();
  const normalizedEmail = String(email).trim().toLowerCase();
  if (db.users.some((u) => u.email.toLowerCase() === normalizedEmail)) {
    return res.status(409).json({ error: 'Email already registered.' });
  }

  const salt = bcrypt.genSaltSync(10);
  const hashedPassword = bcrypt.hashSync(String(password), salt);
  const otpCode = generateOtp();
  const otpExpiresAt = new Date(Date.now() + 1000 * 60 * 15).toISOString();
  const nextUserId = db.users.length ? Math.max(...db.users.map((u) => u.id)) + 1 : 1;
  const user = {
    id: nextUserId,
    email: normalizedEmail,
    password: hashedPassword,
    name: String(name).trim(),
    balance: 650,
    discount: 0.05,
    essentials: ['Welcome consultation booked', 'Style profile saved', 'Complimentary fabric swatch'],
    verified: false,
    otpCode,
    otpExpiresAt
  };
  db.users.push(user);
  saveDb(db);

  try {
    await sendOtp(normalizedEmail, otpCode);
  } catch (err) {
    return res.status(500).json({ error: 'Unable to send OTP email. Please check SMTP settings and try again.' });
  }

  res.status(201).json({
    email: normalizedEmail,
    message: 'OTP sent to your email address. Enter it below to complete registration.'
  });
});

app.post('/api/verify-otp', (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) return res.status(400).json({ error: 'Email and OTP are required.' });

  const db = loadDb();
  const normalizedEmail = String(email).trim().toLowerCase();
  const user = db.users.find((u) => u.email.toLowerCase() === normalizedEmail);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.verified) return res.status(400).json({ error: 'Account already verified.' });
  if (!user.otpCode || !user.otpExpiresAt || new Date(user.otpExpiresAt) < new Date()) {
    return res.status(400).json({ error: 'OTP expired. Please request a new code.' });
  }
  if (String(otp).trim() !== String(user.otpCode).trim()) {
    return res.status(400).json({ error: 'Invalid OTP code.' });
  }

  user.verified = true;
  delete user.otpCode;
  delete user.otpExpiresAt;

  const token = crypto.randomBytes(18).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.sessions.push({ token, userId: user.id, createdAt: new Date().toISOString(), expiresAt });
  saveDb(db);
  res.json({ token, expiresAt });
});

app.post('/api/resend-otp', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  const db = loadDb();
  const normalizedEmail = String(email).trim().toLowerCase();
  const user = db.users.find((u) => u.email.toLowerCase() === normalizedEmail);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.verified) return res.status(400).json({ error: 'Account already verified.' });

  const otpCode = generateOtp();
  user.otpCode = otpCode;
  user.otpExpiresAt = new Date(Date.now() + 1000 * 60 * 15).toISOString();
  saveDb(db);

  try {
    await sendOtp(normalizedEmail, otpCode);
  } catch (err) {
    return res.status(500).json({ error: 'Unable to resend OTP email. Please check SMTP settings and try again.' });
  }

  res.json({ message: 'OTP resent. Check your email.' });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Missing credentials' });
  const db = loadDb();
  const user = db.users.find((u) => u.email.toLowerCase() === String(email).toLowerCase());
  if (!user) return res.status(401).json({ error: 'Invalid credentials' });
  const match = bcrypt.compareSync(String(password), user.password);
  if (!match) return res.status(401).json({ error: 'Invalid credentials' });
  if (user.verified === false) return res.status(403).json({ error: 'Account not verified', email: user.email });

  const token = crypto.randomBytes(18).toString('hex');
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
  db.sessions.push({ token, userId: user.id, createdAt: new Date().toISOString(), expiresAt });
  saveDb(db);
  res.json({ token, expiresAt });
});

app.get('/api/profile', (req, res) => {
  const auth = req.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : (req.query.token || req.get('x-auth-token'));
  if (!token) return res.status(401).json({ error: 'Missing token' });
  const db = loadDb();
  const session = db.sessions.find((s) => s.token === token);
  if (!session) return res.status(401).json({ error: 'Invalid session' });
  if (session.expiresAt && new Date(session.expiresAt) < new Date()) {
    // expire session
    db.sessions = db.sessions.filter((s) => s.token !== token);
    saveDb(db);
    return res.status(401).json({ error: 'Session expired' });
  }
  const user = db.users.find((u) => u.id === session.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const profile = {
    email: user.email,
    name: user.name,
    balance: user.balance,
    discount: user.discount,
    essentials: user.essentials,
    measurements: user.measurements
  };
  res.json(profile);
});

app.post('/api/profile/measurements', (req, res) => {
  const auth = req.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : (req.query.token || req.get('x-auth-token'));
  if (!token) return res.status(401).json({ error: 'Missing token' });

  const { type, measurements } = req.body;
  if (!type || !['starting', 'current'].includes(type)) {
    return res.status(400).json({ error: 'Measurement type must be starting or current.' });
  }
  if (!measurements || typeof measurements !== 'object') {
    return res.status(400).json({ error: 'Measurements are required.' });
  }

  const db = loadDb();
  const session = db.sessions.find((s) => s.token === token);
  if (!session) return res.status(401).json({ error: 'Invalid session' });
  if (session.expiresAt && new Date(session.expiresAt) < new Date()) {
    db.sessions = db.sessions.filter((s) => s.token !== token);
    saveDb(db);
    return res.status(401).json({ error: 'Session expired' });
  }

  const user = db.users.find((u) => u.id === session.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const keys = ['bust', 'waist', 'hips', 'shoulders', 'sleeve', 'fullLength'];
  if (!user.measurements || typeof user.measurements !== 'object') {
    user.measurements = normalizeMeasurements();
  }

  user.measurements[type] = {
    ...user.measurements[type],
    ...keys.reduce((sheet, key) => {
      if (measurements[key] != null && String(measurements[key]).trim()) {
        sheet[key] = String(measurements[key]).trim();
      }
      return sheet;
    }, {})
  };
  user.measurements.lastUpdated = new Date().toISOString();

  saveDb(db);
  res.json({ measurements: user.measurements });
});

// logout endpoint
app.post('/api/logout', (req, res) => {
  const auth = req.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : req.body.token;
  if (!token) return res.status(400).json({ error: 'Missing token' });
  const db = loadDb();
  const before = db.sessions.length;
  db.sessions = db.sessions.filter((s) => s.token !== token);
  saveDb(db);
  res.json({ success: true, removed: before - db.sessions.length });
});

app.listen(port, () => {
  console.log(`VEGAFLAIR server running at http://localhost:${port}`);
});
