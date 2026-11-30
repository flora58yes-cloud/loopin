// supabase-client.js
const SUPABASE_URL = 'https://lairtccqnlzpxxokoxlu.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_iMSu7M9fovQFn2zuX9NGXA_5BM7mMpK';

const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const SESSION_KEY = 'loopin_current_user';

async function hashPassword(plainText) {
  const encoder = new TextEncoder();
  const data = encoder.encode(plainText);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function getCurrentUser() {
  const raw = localStorage.getItem(SESSION_KEY);
  return raw ? JSON.parse(raw) : null;
}

export function setCurrentUser(user) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(user));
}

export function logoutUser() {
  localStorage.removeItem(SESSION_KEY);
}

// 1. Registrasi & Login (1 akun bisa Buyer sekaligus Seller)
export async function registerUser({ fullName, email, phoneNumber, password, city = 'Kota Surabaya' }) {
  const passwordHash = await hashPassword(password);
  const { data, error } = await db
    .from('users')
    .insert([
      {
        full_name: fullName.trim(),
        email: email.trim().toLowerCase(),
        phone_number: phoneNumber.trim(),
        password_hash: passwordHash,
        city: city.trim() || 'Kota Surabaya'
      }
    ])
    .select()
    .single();

  if (error) throw error;
  setCurrentUser(data);
  return data;
}

export async function loginUser({ identifier, password }) {
  const cleanId = identifier.trim();
  const passwordHash = await hashPassword(password);

  const { data, error } = await db
    .from('users')
    .select('*')
    .or(`email.eq.${cleanId.toLowerCase()},phone_number.eq.${cleanId}`)
    .eq('password_hash', passwordHash)
    .maybeSingle();

  if (error) throw error;
  if (!data) throw new Error('Email/No. HP atau kata sandi tidak sesuai.');

  setCurrentUser(data);
  return data;
}

// 2. Upload Gambar ke Bucket Supabase Storage
export async function uploadImage(bucketName, file) {
  const ext = file.name.split('.').pop();
  const filePath = `${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;

  const { error: uploadError } = await db.storage
    .from(bucketName)
    .upload(filePath, file, { cacheControl: '3600', upsert: false });

  if (uploadError) throw uploadError;

  const { data } = db.storage.from(bucketName).getPublicUrl(filePath);
  return data.publicUrl;
}

// 3. Simpan Profil, Info Toko, Titik COD & QRIS Manual Seller
export async function updateStoreAndProfile(userId, payload, qrisFile = null) {
  let qrisUrl = payload.qris_image_url || null;
  if (qrisFile) {
    qrisUrl = await uploadImage('qris-images', qrisFile);
  }

  const { data, error } = await db
    .from('users')
    .update({
      full_name: payload.full_name,
      phone_number: payload.phone_number,
      store_name: payload.store_name,
      city: payload.city || 'Kota Surabaya',
      address: payload.address,
      cod_point: payload.cod_point || null,
      qris_account_name: payload.qris_account_name,
      qris_image_url: qrisUrl
    })
    .eq('id', userId)
    .select()
    .single();

  if (error) throw error;
  setCurrentUser(data);
  return data;
}

// 4. Kategori & Produk Preloved
export async function getCategories() {
  const { data, error } = await db.from('categories').select('*').order('category_name');
  if (error) throw error;
  return data;
}

export async function getProducts(onlyActive = true) {
  let query = db
    .from('products')
    .select(`
      *,
      categories (id, category_name),
      users:seller_id (id, full_name, store_name, city, address, cod_point, qris_image_url, qris_account_name)
    `);

  if (onlyActive) {
    query = query.eq('is_active', true);
  }

  const { data, error } = await query;
  if (error) throw error;
  return data;
}

export async function createProduct(productInput, imageFile = null) {
  let imageUrl = productInput.image_url || null;
  if (imageFile) {
    imageUrl = await uploadImage('product-images', imageFile);
  }

  const { data, error } = await db
    .from('products')
    .insert([
      {
        seller_id: productInput.seller_id,
        category_id: productInput.category_id,
        product_name: productInput.product_name,
        description: productInput.description,
        size: productInput.size,
        condition: productInput.condition,
        price: Number(productInput.price),
        stock: Number(productInput.stock),
        image_url: imageUrl,
        is_active: true
      }
    ])
    .select()
    .single();

  if (error) throw error;
  return data;
}

// 5. Keranjang & Checkout (Kurir Surabaya / COD Point Seller + QRIS Seller + Invoice)
export async function addToCart(buyerId, productId, quantity = 1) {
  const { data, error } = await db
    .from('cart')
    .upsert(
      [{ buyer_id: buyerId, product_id: productId, quantity }],
      { onConflict: 'buyer_id,product_id' }
    )
    .select()
    .single();

  if (error) throw error;
  return data;
}

export async function checkoutOrder({
  buyerId,
  sellerId,
  items,
  shippingMethod,
  shippingAddress,
  shippingFee = 0,
  paymentMethod,
  sellerQrisSnapshot = null
}) {
  const subtotal = items.reduce((sum, item) => sum + Number(item.unit_price) * Number(item.quantity), 0);
  const totalAmount = subtotal + Number(shippingFee);

  const { data: order, error: orderError } = await db
    .from('orders')
    .insert([
      {
        buyer_id: buyerId,
        seller_id: sellerId,
        shipping_method: shippingMethod,
        shipping_address: shippingAddress,
        shipping_fee: Number(shippingFee),
        total_amount: totalAmount,
        shipping_status: 'Menyiapkan paket'
      }
    ])
    .select()
    .single();

  if (orderError) throw orderError;

  const detailRows = items.map((item) => ({
    order_id: order.id,
    product_id: item.product_id,
    quantity: Number(item.quantity),
    unit_price: Number(item.unit_price)
  }));

  const { error: detailError } = await db.from('order_details').insert(detailRows);
  if (detailError) throw detailError;

  for (const item of items) {
    if (typeof item.current_stock === 'number') {
      const nextStock = Math.max(0, item.current_stock - Number(item.quantity));
      await db.from('products').update({ stock: nextStock }).eq('id', item.product_id);
    }
  }

  const invoiceNumber = `INV-LOOPIN-${Date.now().toString().slice(-6)}`;
  const { data: payment, error: paymentError } = await db
    .from('payments')
    .insert([
      {
        order_id: order.id,
        invoice_number: invoiceNumber,
        payment_method: paymentMethod,
        seller_qris_snapshot: sellerQrisSnapshot,
        amount_paid: totalAmount,
        payment_status: paymentMethod === 'COD' ? 'Menunggu Pembayaran' : 'Menunggu Konfirmasi'
      }
    ])
    .select()
    .single();

  if (paymentError) throw paymentError;

  return { order, payment };
}

// 6. Seller Mengubah Status Pengiriman Secara Manual & Lacak Pesanan
export async function updateShippingStatus(orderId, nextStatus) {
  const { data, error } = await db
    .from('orders')
    .update({ shipping_status: nextStatus })
    .eq('id', orderId)
    .select()
    .single();

  if (error) throw error;
  return data;
}

export async function getOrdersByUser(userId) {
  const { data, error } = await db
    .from('orders')
    .select(`
      *,
      payments (*),
      order_details (*, products (product_name, image_url, size, condition)),
      buyer:buyer_id (full_name, phone_number),
      seller:seller_id (full_name, store_name, city, cod_point, phone_number)
    `)
    .or(`buyer_id.eq.${userId},seller_id.eq.${userId}`);

  if (error) throw error;
  return data;
}

window.loopinDb = db;
window.LoopInAPI = {
  db,
  getCurrentUser,
  setCurrentUser,
  logoutUser,
  registerUser,
  loginUser,
  uploadImage,
  updateStoreAndProfile,
  getCategories,
  getProducts,
  createProduct,
  addToCart,
  checkoutOrder,
  updateShippingStatus,
  getOrdersByUser
};
