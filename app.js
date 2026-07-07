const revealItems = document.querySelectorAll('.reveal');
const navLinks = document.getElementById('navLinks');
const menuToggle = document.querySelector('.menu-toggle');

const revealOnScroll = () => {
  revealItems.forEach((item) => {
    const rect = item.getBoundingClientRect();
    if (rect.top < window.innerHeight - 100) {
      item.classList.add('is-visible');
    }
  });
};

if (menuToggle && navLinks) {
  menuToggle.addEventListener('click', () => {
    navLinks.classList.toggle('active');
    const expanded = menuToggle.getAttribute('aria-expanded') === 'true';
    menuToggle.setAttribute('aria-expanded', String(!expanded));
  });

  navLinks.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => {
      navLinks.classList.remove('active');
      menuToggle.setAttribute('aria-expanded', 'false');
    });
  });
}

window.addEventListener('scroll', revealOnScroll);
window.addEventListener('load', revealOnScroll);

const heroImage = document.getElementById('heroImage');

if (heroImage) {
  window.addEventListener('mousemove', (event) => {
    const x = (event.clientX / window.innerWidth - 0.5) * 8;
    const y = (event.clientY / window.innerHeight - 0.5) * 8;
    heroImage.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  });
}

const testimonialCards = Array.from(document.querySelectorAll('.testimonial-card'));
const dots = Array.from(document.querySelectorAll('.dot'));
let currentTestimonial = 0;

const showTestimonial = (index) => {
  testimonialCards.forEach((card, cardIndex) => {
    card.classList.toggle('active', cardIndex === index);
  });
  dots.forEach((dot, dotIndex) => {
    dot.classList.toggle('active', dotIndex === index);
  });
};

setInterval(() => {
  currentTestimonial = (currentTestimonial + 1) % testimonialCards.length;
  showTestimonial(currentTestimonial);
}, 5000);

const track = document.querySelector('.products-track');
const buttons = document.querySelectorAll('.carousel-btn');
let currentSlide = 0;
const cardsPerView = () => {
  if (window.innerWidth <= 820) return 1;
  if (window.innerWidth <= 1080) return 2;
  return 4;
};

const updateCarousel = () => {
  if (!track) return;
  const cardWidth = track.children[0]?.getBoundingClientRect().width || 280;
  const gap = 18;
  const offset = currentSlide * (cardWidth + gap);
  track.style.transform = `translateX(-${offset}px)`;
};

buttons.forEach((button) => {
  button.addEventListener('click', () => {
    const direction = button.dataset.direction === 'next' ? 1 : -1;
    const maxSlide = Math.max(0, track.children.length - cardsPerView());
    currentSlide = Math.min(maxSlide, Math.max(0, currentSlide + direction));
    updateCarousel();
  });
});

window.addEventListener('resize', updateCarousel);
window.addEventListener('load', () => {
  revealOnScroll();
  updateCarousel();
  loadProducts();
  loadCart();
});

const loadProducts = async () => {
  const productsTrack = document.getElementById('productsTrack');
  if (!productsTrack) return;

  try {
    const response = await fetch(`${API_BASE}/api/products`);
    const products = await response.json();
    productsTrack.innerHTML = products
      .map(
        (product) => `
          <article class="product-card">
            <img src="${product.image}" alt="${product.description}" />
            <div class="product-info">
              <div>
                <h3>${product.name}</h3>
                <p>${product.description}</p>
              </div>
              <span>$${product.price}</span>
            </div>
            <button class="wish" data-id="${product.id}">♡</button>
          </article>
        `
      )
      .join('');

    productsTrack.querySelectorAll('.wish').forEach((button) => {
      button.addEventListener('click', async () => {
        const productId = button.dataset.id;
        await fetch('/api/cart', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ productId, quantity: 1 })
        });
        loadCart();
      });
    });
  } catch (error) {
    productsTrack.innerHTML = '<p class="error-message">Unable to load arrivals.</p>';
  }
};

const formatMoney = (value) => value.toFixed(2);

const loadCart = async () => {
  const cartContent = document.getElementById('cartContent');
  if (!cartContent) return;

  try {
    const response = await fetch(`${API_BASE}/api/cart`);
    const cart = await response.json();
    if (!cart.length) {
      cartContent.innerHTML = '<h3>Your selections</h3><p>Your cart is empty.</p>';
      return;
    }

    const totalQuantity = cart.reduce((sum, item) => sum + item.quantity, 0);
    const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const discountRate = totalQuantity >= 5 ? 0.2 : 0;
    const discountAmount = total * discountRate;
    const finalTotal = total - discountAmount;

    cartContent.innerHTML = `
      <h3>Your selections</h3>
      <div class="cart-items">
        ${cart
          .map(
            (item) => `
              <div class="cart-item">
                <div class="cart-thumb"><img src="${item.image}" alt="${item.name}" /></div>
                <div>
                  <p class="cart-name">${item.name}</p>
                  <p class="cart-meta">${item.description}</p>
                  <p>$${formatMoney(item.price)} × ${item.quantity}</p>
                </div>
                <button class="cart-remove" data-id="${item.id}">Remove</button>
              </div>
            `
          )
          .join('')}
      </div>
      <div class="cart-summary">
        <div class="cart-summary-row"><span>Items</span><span>${totalQuantity}</span></div>
        <div class="cart-summary-row"><span>Subtotal</span><span>$${formatMoney(total)}</span></div>
        <div class="cart-summary-row"><span>Discount</span><span>${discountRate ? `${Math.round(discountRate * 100)}%` : '0%'}</span></div>
        ${discountRate ? `<div class="cart-summary-row discount-savings"><span>Saved</span><span>-$${formatMoney(discountAmount)}</span></div>` : ''}
        <div class="cart-summary-row total-row"><strong>Total</strong><strong>$${formatMoney(finalTotal)}</strong></div>
      </div>
      <button type="button" class="btn btn-dark cart-checkout">Proceed to Checkout</button>
      ${discountRate ? '<p class="cart-note">Your 20% discount has been applied because you have 5 or more items in your cart.</p>' : '<p class="cart-note">Add 5 or more items to receive a 20% discount on your order.</p>'}
    `;

    cartContent.querySelectorAll('.cart-remove').forEach((button) => {
      button.addEventListener('click', async () => {
        const id = button.dataset.id;
        await fetch(`${API_BASE}/api/cart/${id}`, { method: 'DELETE' });
        loadCart();
      });
    });

    const checkoutButton = cartContent.querySelector('.cart-checkout');
    if (checkoutButton) {
      checkoutButton.addEventListener('click', async () => {
        const authToken = localStorage.getItem('vf_token');
        const location = await new Promise((resolve) => {
          if (!navigator.geolocation) {
            return resolve({ source: 'unsupported' });
          }
          navigator.geolocation.getCurrentPosition(
            (position) => {
              resolve({
                source: 'browser',
                latitude: position.coords.latitude,
                longitude: position.coords.longitude,
                accuracy: position.coords.accuracy
              });
            },
            () => resolve({ source: 'denied' }),
            { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
          );
        });

        try {
          const response = await fetch(`${API_BASE}/api/checkout`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: authToken ? `Bearer ${authToken}` : ''
            },
            body: JSON.stringify({ location })
          });

          const cartMessage = document.getElementById('cartMessage');
          if (!response.ok) {
            const error = await response.json();
            if (cartMessage) {
              cartMessage.textContent = error.error || 'Unable to complete checkout.';
              cartMessage.className = 'auth-message error';
            }
            return;
          }

          const result = await response.json();
          if (cartMessage) {
            cartMessage.textContent = `Order placed. Location captured: ${result.order.location.latitude ?? 'N/A'}, ${result.order.location.longitude ?? 'N/A'}.`;
            cartMessage.className = 'auth-message success';
          }
          loadCart();
        } catch (err) {
          const cartMessage = document.getElementById('cartMessage');
          if (cartMessage) {
            cartMessage.textContent = 'Checkout failed. Please try again.';
            cartMessage.className = 'auth-message error';
          }
        }
      });
    }
  } catch (error) {
    cartContent.innerHTML = '<h3>Your selections</h3><p>Unable to load your cart.</p>';
  }
};

const API_BASE = window.location.protocol === 'file:' ? 'http://localhost:4000' : '';
const authMessage = document.getElementById('authMessage');
const showAuthMessage = (message, type = 'error') => {
  if (!authMessage) return;
  authMessage.textContent = message;
  authMessage.className = `auth-message ${type}`;
};
const clearAuthMessage = () => {
  if (!authMessage) return;
  authMessage.textContent = '';
  authMessage.className = 'auth-message';
};

const loginForm = document.getElementById('loginForm');
const registerForm = document.getElementById('registerForm');
const otpForm = document.getElementById('otpForm');
const otpEmailLabel = document.getElementById('otpEmailLabel');
const resendOtpButton = document.getElementById('resendOtp');
const otpCodeInput = document.getElementById('otpCode');
const otpNote = document.querySelector('.otp-note');
let pendingEmail = '';

const hideOtpStep = () => {
  if (otpForm) otpForm.classList.add('hidden');
  if (registerForm) registerForm.classList.remove('hidden');
  if (otpNote) otpNote.classList.add('hidden');
};

const showOtpStep = (email) => {
  pendingEmail = email;
  if (otpEmailLabel) otpEmailLabel.textContent = email;
  if (registerForm) registerForm.classList.add('hidden');
  if (otpForm) otpForm.classList.remove('hidden');
  if (otpNote) otpNote.classList.remove('hidden');
  if (otpCodeInput) otpCodeInput.value = '';
  showAuthMessage(`OTP sent to ${email}. Enter it below to complete registration.`, 'success');
};

hideOtpStep();

if (loginForm) {
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAuthMessage();
    const email = document.getElementById('email').value;
    const password = document.getElementById('password').value;
    try {
      const res = await fetch(`${API_BASE}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 403 && data.error === 'Account not verified') {
          showOtpStep(data.email || email);
          return;
        }
        showAuthMessage(data.error || 'Login failed');
        return;
      }
      localStorage.setItem('vf_token', data.token);
      window.location.href = 'dashboard.html';
    } catch (err) {
      showAuthMessage('Network error');
    }
  });
}

if (registerForm) {
  registerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAuthMessage();
    const name = document.getElementById('registerName').value;
    const email = document.getElementById('registerEmail').value;
    const password = document.getElementById('registerPassword').value;
    try {
      const res = await fetch(`${API_BASE}/api/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAuthMessage(data.error || 'Registration failed');
        return;
      }
      showOtpStep(data.email);
    } catch (err) {
      showAuthMessage('Network error');
    }
  });
}

if (otpForm) {
  otpForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAuthMessage();
    const otp = otpCodeInput?.value;
    try {
      const res = await fetch(`${API_BASE}/api/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: pendingEmail, otp })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAuthMessage(data.error || 'OTP verification failed');
        return;
      }
      localStorage.setItem('vf_token', data.token);
      window.location.href = 'dashboard.html';
    } catch (err) {
      showAuthMessage('Network error');
    }
  });
}

if (resendOtpButton) {
  resendOtpButton.addEventListener('click', async () => {
    clearAuthMessage();
    if (!pendingEmail) {
      showAuthMessage('No pending registration email found. Please sign up again.');
      return;
    }
    try {
      const res = await fetch(`${API_BASE}/api/resend-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: pendingEmail })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAuthMessage(data.error || 'Unable to resend OTP');
        return;
      }
      showAuthMessage('OTP resent. Check your email.', 'success');
    } catch (err) {
      showAuthMessage('Network error');
    }
  });
}

// Dashboard loader
const loadProfile = async () => {
  const token = localStorage.getItem('vf_token');
  if (!token) return;
  try {
    const res = await fetch(`${API_BASE}/api/profile`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return;
    const profile = await res.json();
    const elName = document.getElementById('profileName');
    const elEmail = document.getElementById('profileEmail');
    const elBalance = document.getElementById('profileBalance');
    const elDiscount = document.getElementById('profileDiscount');
    const elEssentials = document.getElementById('profileEssentials');
    if (elName) elName.textContent = profile.name;
    if (elEmail) elEmail.textContent = profile.email;
    if (elBalance) elBalance.textContent = `$${profile.balance}`;
    if (elDiscount) elDiscount.textContent = `0%`;
    if (elEssentials) elEssentials.innerHTML = profile.essentials.map((s) => `<li>${s}</li>`).join('');

    const measurements = profile.measurements || {};
    const measurementsList = document.getElementById('profileMeasurements');
    if (measurementsList) {
      measurementsList.innerHTML = `
        <li><strong>Bust:</strong> ${measurements.current?.bust || 'Not set'}</li>
        <li><strong>Waist:</strong> ${measurements.current?.waist || 'Not set'}</li>
        <li><strong>Hips:</strong> ${measurements.current?.hips || 'Not set'}</li>
        <li><strong>Shoulders:</strong> ${measurements.current?.shoulders || 'Not set'}</li>
        <li><strong>Sleeve:</strong> ${measurements.current?.sleeve || 'Not set'}</li>
        <li><strong>Full length:</strong> ${measurements.current?.fullLength || 'Not set'}</li>
        <li style="grid-column:1/-1"><strong>Starting measurements</strong></li>
        <li><strong>Bust:</strong> ${measurements.starting?.bust || 'Not set'}</li>
        <li><strong>Waist:</strong> ${measurements.starting?.waist || 'Not set'}</li>
        <li><strong>Hips:</strong> ${measurements.starting?.hips || 'Not set'}</li>
        <li><strong>Shoulders:</strong> ${measurements.starting?.shoulders || 'Not set'}</li>
        <li><strong>Sleeve:</strong> ${measurements.starting?.sleeve || 'Not set'}</li>
        <li><strong>Full length:</strong> ${measurements.starting?.fullLength || 'Not set'}</li>
        <li style="grid-column:1/-1; color: var(--muted); font-size:0.95rem;">Last update: ${measurements.lastUpdated ? new Date(measurements.lastUpdated).toLocaleDateString() : 'Not updated'}</li>
      `;
    }

    await loadOrders();

    const cartResponse = await fetch(`${API_BASE}/api/cart`);
    if (cartResponse.ok) {
      const cart = await cartResponse.json();
      const totalQuantity = cart.reduce((sum, item) => sum + item.quantity, 0);
      const discountRate = totalQuantity >= 5 ? 0.2 : 0;
      if (elDiscount) {
        elDiscount.textContent = `${Math.round(discountRate * 100)}%`;
      }
      const discountNoteEl = document.getElementById('discountNote');
      if (discountNoteEl) {
        discountNoteEl.textContent = discountRate
          ? 'You have 5 or more items in your cart. Your order qualifies for a 20% discount.'
          : 'Add 5 or more pieces to your cart to unlock a 20% total order discount.';
      }
    }
  } catch (err) {
    // silent
  }
};

const showMeasurementForm = (type, measurements) => {
  const formContainer = document.getElementById('measurementFormContainer');
  const title = document.getElementById('measurementFormTitle');
  const inputs = {
    starting: {
      bust: document.getElementById('inputBust'),
      waist: document.getElementById('inputWaist'),
      hips: document.getElementById('inputHips'),
      shoulders: document.getElementById('inputShoulders'),
      sleeve: document.getElementById('inputSleeve'),
      fullLength: document.getElementById('inputFullLength')
    },
    current: {
      bust: document.getElementById('inputBust'),
      waist: document.getElementById('inputWaist'),
      hips: document.getElementById('inputHips'),
      shoulders: document.getElementById('inputShoulders'),
      sleeve: document.getElementById('inputSleeve'),
      fullLength: document.getElementById('inputFullLength')
    }
  };

  if (!formContainer || !title) return;

  title.textContent = type === 'starting' ? 'Update Starting Measurements' : 'Update Current Measurements';
  Object.entries(inputs[type]).forEach(([key, input]) => {
    if (input) {
      input.value = measurements?.[key] && measurements[key] !== 'Not set' ? measurements[key] : '';
    }
  });

  formContainer.classList.remove('hidden');
  formContainer.dataset.type = type;
};

const hideMeasurementForm = () => {
  const formContainer = document.getElementById('measurementFormContainer');
  if (!formContainer) return;
  formContainer.classList.add('hidden');
  delete formContainer.dataset.type;
};

const renderOrders = (orders) => {
  const ordersContainer = document.getElementById('profileOrders');
  if (!ordersContainer) return;
  if (!orders || !orders.length) {
    ordersContainer.innerHTML = '<p>No recent orders yet.</p>';
    return;
  }

  ordersContainer.innerHTML = orders
    .map((order) => {
      const locationText = order.location && order.location.latitude && order.location.longitude
        ? `${order.location.latitude.toFixed(4)}, ${order.location.longitude.toFixed(4)}`
        : 'Location unavailable';
      const locationSource = order.location?.source || 'unknown';
      return `
        <div class="order-card">
          <div class="order-summary">
            <strong>Order #${order.id}</strong>
            <span>${new Date(order.createdAt).toLocaleDateString()}</span>
          </div>
          <p><strong>Items:</strong> ${order.totalQuantity}</p>
          <p><strong>Total:</strong> $${order.total.toFixed(2)}</p>
          <p><strong>Location:</strong> ${locationText} (${locationSource})</p>
          <p><strong>Captured:</strong> ${order.location?.accuracy ? `${order.location.accuracy}m accuracy` : 'n/a'}</p>
        </div>
      `;
    })
    .join('');
};

const loadOrders = async () => {
  const token = localStorage.getItem('vf_token');
  if (!token) return;
  try {
    const res = await fetch(`${API_BASE}/api/orders`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return;
    const orders = await res.json();
    renderOrders(orders);
  } catch (err) {
    const ordersContainer = document.getElementById('profileOrders');
    if (ordersContainer) {
      ordersContainer.innerHTML = '<p>Unable to load orders.</p>';
    }
  }
};

const populateMeasurements = (measurements) => {
  const list = document.getElementById('profileMeasurements');
  if (!list) return;
  list.innerHTML = `
    <li><strong>Bust</strong> ${measurements.current.bust || 'Not set'}</li>
    <li><strong>Waist</strong> ${measurements.current.waist || 'Not set'}</li>
    <li><strong>Hips</strong> ${measurements.current.hips || 'Not set'}</li>
    <li><strong>Shoulders</strong> ${measurements.current.shoulders || 'Not set'}</li>
    <li><strong>Sleeve</strong> ${measurements.current.sleeve || 'Not set'}</li>
    <li><strong>Full length</strong> ${measurements.current.fullLength || 'Not set'}</li>
    <li style="grid-column:1/-1"><strong>Starting measurements</strong></li>
    <li><strong>Bust</strong> ${measurements.starting.bust || 'Not set'}</li>
    <li><strong>Waist</strong> ${measurements.starting.waist || 'Not set'}</li>
    <li><strong>Hips</strong> ${measurements.starting.hips || 'Not set'}</li>
    <li><strong>Shoulders</strong> ${measurements.starting.shoulders || 'Not set'}</li>
    <li><strong>Sleeve</strong> ${measurements.starting.sleeve || 'Not set'}</li>
    <li><strong>Full length</strong> ${measurements.starting.fullLength || 'Not set'}</li>
    <li style="grid-column:1/-1; color: var(--muted); font-size:0.95rem;">Last update: ${measurements.lastUpdated ? new Date(measurements.lastUpdated).toLocaleDateString() : 'Not updated'}</li>
  `;
};

const measurementForm = document.getElementById('measurementForm');
const editStartingBtn = document.getElementById('editStartingBtn');
const editCurrentBtn = document.getElementById('editCurrentBtn');
const cancelMeasurementBtn = document.getElementById('cancelMeasurementBtn');

if (editStartingBtn) {
  editStartingBtn.addEventListener('click', async () => {
    const res = await fetch(`${API_BASE}/api/profile`, { headers: { Authorization: `Bearer ${localStorage.getItem('vf_token')}` } });
    if (!res.ok) return;
    const profile = await res.json();
    showMeasurementForm('starting', profile.measurements);
  });
}

if (editCurrentBtn) {
  editCurrentBtn.addEventListener('click', async () => {
    const res = await fetch(`${API_BASE}/api/profile`, { headers: { Authorization: `Bearer ${localStorage.getItem('vf_token')}` } });
    if (!res.ok) return;
    const profile = await res.json();
    showMeasurementForm('current', profile.measurements);
  });
}

if (cancelMeasurementBtn) {
  cancelMeasurementBtn.addEventListener('click', () => {
    hideMeasurementForm();
  });
}

if (measurementForm) {
  measurementForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const formContainer = document.getElementById('measurementFormContainer');
    if (!formContainer) return;
    const type = formContainer.dataset.type;
    if (!type || !['starting', 'current'].includes(type)) return;

    const measurements = {
      bust: document.getElementById('inputBust')?.value,
      waist: document.getElementById('inputWaist')?.value,
      hips: document.getElementById('inputHips')?.value,
      shoulders: document.getElementById('inputShoulders')?.value,
      sleeve: document.getElementById('inputSleeve')?.value,
      fullLength: document.getElementById('inputFullLength')?.value
    };

    try {
      const token = localStorage.getItem('vf_token');
      const res = await fetch(`${API_BASE}/api/profile/measurements`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ type, measurements })
      });
      if (!res.ok) {
        return;
      }
      const data = await res.json();
      populateMeasurements(data.measurements);
      hideMeasurementForm();
    } catch (err) {
      // silent
    }
  });
}

const logoutBtn = document.getElementById('logoutBtn');
if (logoutBtn) {
  logoutBtn.addEventListener('click', () => {
    localStorage.removeItem('vf_token');
    window.location.href = 'account.html';
  });
}

window.addEventListener('load', () => {
  loadProfile();
});
