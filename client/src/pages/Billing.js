import { useState, useEffect, useCallback } from 'react';
import api from '../utils/api';
import toast from 'react-hot-toast';
import { buildBillEscPos, buildKotEscPos, logoToRaster } from '../utils/escpos';

const LOGO_URL = window.location.origin + '/logo.png';

function printContent(html, opts = {}) {
  // opts: { printer, width (58|80), waitForImages }
  const width = parseInt(opts.width) || 80;
  const printer = opts.printer || '';
  const doc = `<html><head><meta charset="utf-8"><style>
    @page { size: ${width}mm auto; margin: 0; }
    body { font-family: 'Courier New', monospace; font-size: 12px; width: ${width}mm; margin: 0 auto; padding: 3mm; color: #000; }
    .center { text-align: center; } .bold { font-weight: bold; } .line { border-top: 1px dashed #000; margin: 6px 0; }
    .dbl-line { border-top: 2px solid #000; margin: 6px 0; }
    .row { display: flex; justify-content: space-between; } .big { font-size: 16px; } .xl { font-size: 20px; }
    table { width: 100%; border-collapse: collapse; } td { padding: 2px 0; font-size: 12px; }
    .logo { width: 60px; height: 60px; margin: 0 auto 4px; display: block; }
    .sub { font-size: 10px; color: #555; } .detail { font-size: 11px; }
  </style></head><body>${html}</body></html>`;

  // Electron silent printing to the chosen printer (no dialog); fall back to the
  // browser print dialog when running in a plain browser or no printer is set.
  if (typeof window !== 'undefined' && window.electronAPI && printer) {
    window.electronAPI.printReceipt(doc, { deviceName: printer });
  } else {
    const win = window.open('', '_blank', 'width=320,height=700');
    win.document.write(doc);
    win.document.close();
    const delay = opts.waitForImages ? 800 : 300;
    setTimeout(() => { win.print(); win.close(); }, delay);
  }
}

function formatTime(dateStr) {
  return new Date(dateStr).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

function formatDate(dateStr) {
  return new Date(dateStr).toLocaleString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export default function Billing() {
  const [menuItems, setMenuItems] = useState([]);
  const [categories, setCategories] = useState([]);
  const [tables, setTables] = useState([]);
  const [settings, setSettings] = useState({ gst_enabled: 'true', gst_percent: '5', packing_charges: '10', outlet_name: '', outlet_address: '', outlet_phone: '', outlet_gstin: '', outlet_fssai: '', logo_url: '', hero_tagline: '' });

  const [selectedCat, setSelectedCat] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [orderType, setOrderType] = useState('takeaway');
  const [tableId, setTableId] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');

  const [mode, setMode] = useState('new_order'); // new_order | active_order | payment
  const [activeOrders, setActiveOrders] = useState([]);
  const [completedOrders, setCompletedOrders] = useState([]);
  const [showCompleted, setShowCompleted] = useState(false);
  const [currentOrder, setCurrentOrder] = useState(null);
  const [existingItems, setExistingItems] = useState([]);
  const [newItems, setNewItems] = useState([]);
  const [variantPopup, setVariantPopup] = useState(null);
  const [discountType, setDiscountType] = useState('flat'); // flat | percent
  const [discountValue, setDiscountValue] = useState('');
  const [coupons, setCoupons] = useState([]);
  const [promoCode, setPromoCode] = useState('');
  const [appliedPromo, setAppliedPromo] = useState(null);
  const [promoError, setPromoError] = useState('');
  const [promoSyncing, setPromoSyncing] = useState(false);
  const [deliveryCharge, setDeliveryCharge] = useState('');
  const [deliveryAddress, setDeliveryAddress] = useState('');
  const [emailingReport, setEmailingReport] = useState(false);
  const [editingPrices, setEditingPrices] = useState({}); // cartKey → raw string while typing
  const [kotLoading, setKotLoading] = useState(false);
  const [reprintingId, setReprintingId] = useState(null);
  const [dayReportLoading, setDayReportLoading] = useState(false);

  const loadMenu = () => {
    Promise.all([api.get('/menu/items'), api.get('/menu/categories'), api.get('/tables'), api.get('/settings'), api.get('/coupons').catch(() => ({ data: [] }))])
      .then(([items, cats, tbls, sett, coup]) => {
        setMenuItems(items.data);
        setCategories(cats.data);
        setTables(tbls.data);
        setSettings(sett.data);
        setCoupons(coup.data || []);
      });
  };

  const applyPromoCode = () => {
    if (!promoCode.trim()) return;
    setPromoError('');
    const code = promoCode.trim().toUpperCase();
    const coupon = coupons.find(c => c.code === code && c.is_active);
    if (!coupon) { setPromoError('Invalid or inactive promo code'); return; }
    const now = new Date();
    if (coupon.valid_from && new Date(coupon.valid_from) > now) { setPromoError('Promo not yet active'); return; }
    if (coupon.valid_to && new Date(coupon.valid_to) < now) { setPromoError('Promo code expired'); return; }
    if (coupon.min_order_value && grandSubtotal < coupon.min_order_value) {
      setPromoError(`Min order ₹${coupon.min_order_value} required`); return;
    }
    const types = typeof coupon.applicable_order_types === 'string'
      ? JSON.parse(coupon.applicable_order_types) : (coupon.applicable_order_types || []);
    if (types.length && !types.includes(orderType)) {
      setPromoError(`Not valid for ${orderType} orders`); return;
    }
    if (coupon.usage_limit && coupon.used_count >= coupon.usage_limit) { setPromoError('Usage limit reached'); return; }
    let discount_applied = 0;
    if (coupon.discount_type === 'flat') {
      discount_applied = Math.min(coupon.discount_value, grandSubtotal);
    } else {
      discount_applied = Math.round(grandSubtotal * Math.min(coupon.discount_value, 100) / 100 * 100) / 100;
      if (coupon.max_discount) discount_applied = Math.min(discount_applied, coupon.max_discount);
    }
    setAppliedPromo({ ...coupon, discount_applied });
  };

  const syncCoupons = async () => {
    setPromoSyncing(true);
    try {
      const r = await api.post('/coupons/sync');
      const coup = await api.get('/coupons');
      setCoupons(coup.data || []);
      toast.success(`Synced ${r.data.synced} coupons from cloud`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Sync failed');
    } finally { setPromoSyncing(false); }
  };

  const loadActiveOrders = useCallback(() => {
    api.get('/orders/active').then(r => setActiveOrders(r.data)).catch(() => {});
    api.get('/orders?status=completed').then(r => setCompletedOrders(r.data || [])).catch(() => {});
  }, []);

  const [logoRaster, setLogoRaster] = useState(null);
  useEffect(() => {
    let active = true;
    if (settings.logo_url) {
      logoToRaster(settings.logo_url, parseInt(settings.paper_width) === 58 ? 384 : 576).then(r => { if (active) setLogoRaster(r); });
    } else { setLogoRaster(null); }
    return () => { active = false; };
  }, [settings.logo_url, settings.paper_width]);

  useEffect(() => { loadMenu(); loadActiveOrders(); }, [loadActiveOrders]);
  useEffect(() => { const i = setInterval(loadActiveOrders, 30000); return () => clearInterval(i); }, [loadActiveOrders]);

  const gstEnabled = settings.gst_enabled === 'true';

  const filteredItems = menuItems.filter(i => {
    if (selectedCat !== 'all' && i.category_id !== selectedCat) return false;
    if (searchQuery && !i.name.toLowerCase().includes(searchQuery.toLowerCase())) return false;
    return i.is_available;
  });

  // Cart management (newItems only)
  const addToCart = (item, variant) => {
    const cartKey = variant ? `${item.id}_${variant.id}` : item.id;
    const price = variant ? item.price + variant.price_delta : item.price;
    const label = variant ? `${item.name} (${variant.name})` : item.name;
    setNewItems(prev => {
      const existing = prev.find(c => c.cart_key === cartKey);
      if (existing) return prev.map(c => c.cart_key === cartKey ? { ...c, quantity: c.quantity + 1 } : c);
      const packChg = parseFloat(settings.packing_charges) || item.packing_charge || 0;
      return [...prev, { cart_key: cartKey, menu_item_id: item.id, variant_id: variant?.id || null, name: label, price, base_price: item.price, tax_percent: item.tax_percent, quantity: 1, is_veg: item.is_veg, price_delta: variant?.price_delta || 0, packing_charge: packChg }];
    });
    setVariantPopup(null);
  };

  const handleItemClick = (item) => {
    if (item.variants && item.variants.length > 0) setVariantPopup(item);
    else addToCart(item, null);
  };

  const updateNewQty = (cartKey, delta) => {
    setNewItems(prev => prev.map(c => c.cart_key !== cartKey ? c : { ...c, quantity: Math.max(0, c.quantity + delta) }).filter(c => c.quantity > 0));
  };

  const removeNew = (cartKey) => setNewItems(prev => prev.filter(c => c.cart_key !== cartKey));

  const updateNewPrice = (cartKey, val) => {
    // Keep raw string while typing so the user can clear and retype
    setEditingPrices(prev => ({ ...prev, [cartKey]: val }));
  };

  const commitNewPrice = (cartKey) => {
    const val = editingPrices[cartKey];
    if (val !== undefined) {
      const p = parseFloat(val);
      if (!isNaN(p) && p >= 0) {
        setNewItems(prev => prev.map(c => c.cart_key !== cartKey ? c : { ...c, price: p }));
      }
      setEditingPrices(prev => { const n = { ...prev }; delete n[cartKey]; return n; });
    }
  };

  const updateNewPacking = (cartKey, val) => {
    const p = parseFloat(val);
    setNewItems(prev => prev.map(c => c.cart_key !== cartKey ? c : { ...c, packing_charge: isNaN(p) || p < 0 ? 0 : p }));
  };

  // Existing item edit (already in kitchen)
  const updateExistingQty = async (itemId, newQty) => {
    if (!currentOrder) return;
    try {
      await api.patch(`/orders/${currentOrder.id}/items/${itemId}`, { quantity: newQty });
      await loadOrder(currentOrder.id);
      toast.success('Updated');
    } catch (err) { toast.error(err.response?.data?.error || 'Failed'); }
  };

  const removeExistingItem = async (itemId) => {
    if (!currentOrder) return;
    try {
      await api.delete(`/orders/${currentOrder.id}/items/${itemId}`);
      await loadOrder(currentOrder.id);
      toast.success('Removed');
    } catch (err) { toast.error(err.response?.data?.error || 'Failed'); }
  };

  // Load an active order
  const loadOrder = async (orderId) => {
    const { data } = await api.get(`/orders/${orderId}`);
    setCurrentOrder(data);
    setExistingItems(data.items || []);
    setCustomerName(data.customer_name || '');
    setCustomerPhone(data.customer_phone || '');
    setCustomerEmail(data.customer_email || '');
    setOrderType(data.order_type);
    setDeliveryCharge(data.delivery_charges ? String(data.delivery_charges) : '');
    setDeliveryAddress(data.delivery_address || '');
    setTableId(data.table_id || '');
    setNewItems([]);
    // If bill already printed, go straight to payment mode
    setMode(data.bill_printed ? 'payment' : 'active_order');
  };

  // Totals
  const packingEnabled = settings.packing_enabled !== 'false';
  const isTakeawayOrder = (mode === 'new_order' ? (orderType === 'takeaway' || orderType === 'delivery') : (currentOrder?.order_type === 'takeaway' || currentOrder?.order_type === 'delivery'));
  const existingSubtotal = existingItems.reduce((s, i) => s + i.unit_price * i.quantity, 0);
  const existingTax = gstEnabled ? existingItems.reduce((s, i) => s + i.tax_amount, 0) : 0;
  const existingPacking = existingItems.reduce((s, i) => s + (i.packing_charge || 0), 0);
  const newSubtotal = newItems.reduce((s, c) => s + c.price * c.quantity, 0);
  const newTax = gstEnabled ? newItems.reduce((s, c) => s + (c.price * c.quantity * c.tax_percent / 100), 0) : 0;
  const newPacking = (packingEnabled && isTakeawayOrder) ? newItems.reduce((s, c) => s + (c.packing_charge || 0) * c.quantity, 0) : 0;
  const grandSubtotal = Math.round((existingSubtotal + newSubtotal) * 100) / 100;
  const grandTax = Math.round((existingTax + newTax) * 100) / 100;
  const grandPacking = Math.round((existingPacking + newPacking) * 100) / 100;
  const grandDelivery = (() => {
    if (mode === 'new_order') return orderType === 'delivery' ? (parseFloat(deliveryCharge) || 0) : 0;
    return Math.round((parseFloat(currentOrder?.delivery_charges || 0)) * 100) / 100;
  })();
  const discountAmt = Math.round((discountType === 'percent' ? (grandSubtotal * Math.min(parseFloat(discountValue) || 0, 100) / 100) : Math.min(parseFloat(discountValue) || 0, grandSubtotal)) * 100) / 100;
  const promoAmt = appliedPromo ? (appliedPromo.discount_applied || 0) : 0;
  const totalDiscount = discountAmt + promoAmt;
  const grandTotal = Math.round((grandSubtotal + grandTax + grandPacking + grandDelivery - totalDiscount) * 100) / 100;

  // === KOT PRINT ===
  const printKot = (kotNumber, orderNumber, type, tableNum, items) => {
    if (window.electronAPI?.printRaw && settings.kot_printer) {
      const data = buildKotEscPos(kotNumber, orderNumber, type, tableNum, items, settings.paper_width);
      window.electronAPI.printRaw(data, { deviceName: settings.kot_printer });
      return;
    }
    const rows = items.map(i => `<tr><td>${i.quantity} x ${i.name}</td></tr>`).join('');
    printContent(`
      <div class="center bold big">--- KOT #${kotNumber} ---</div>
      <div class="line"></div>
      <div>Order: ${orderNumber}</div>
      <div>Type: ${type === 'dine_in' ? 'Dine-in' : type === 'delivery' ? 'Delivery' : 'Takeaway'}${tableNum ? ' ('+tableNum+')' : ''}</div>
      ${type === 'delivery' ? `
        ${(customerName || currentOrder?.customer_name) ? `<div style="font-size:11px">👤 ${customerName || currentOrder.customer_name}</div>` : ''}
        ${(customerPhone || currentOrder?.customer_phone) ? `<div style="font-size:11px">📞 ${customerPhone || currentOrder.customer_phone}</div>` : ''}
        ${(deliveryAddress || currentOrder?.delivery_address) ? `<div style="font-size:10px">📍 ${deliveryAddress || currentOrder.delivery_address}</div>` : ''}
      ` : ''}
      <div>Time: ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</div>
      <div class="line"></div>
      <table>${rows}</table>
      <div class="line"></div>
    `, { printer: settings.kot_printer, width: settings.paper_width });
  };

  // === BILL PRINT ===
  const printBill = (order, items) => {
    const s = settings;
    // Desktop with a printer selected: ALWAYS use ESC/POS (raw). Never send HTML to a
    // thermal printer — generic drivers error on HTML and jam the whole print queue.
    if (window.electronAPI?.printRaw && s.bill_printer) {
      const data = buildBillEscPos(order, items, s, gstEnabled, s.paper_width, logoRaster);
      window.electronAPI.printRaw(data, { deviceName: s.bill_printer });
      return;
    }
    const rows = items.map(i => {
      const name = i.item_name + (i.variant_name ? ` (${i.variant_name})` : '');
      const amt = (i.unit_price * i.quantity).toFixed(0);
      return `<tr><td style="max-width:120px">${name}</td><td style="text-align:center">${i.quantity}</td><td style="text-align:right">₹${i.unit_price}</td><td style="text-align:right">₹${amt}</td></tr>`;
    }).join('');

    const totalItems = items.reduce((s, i) => s + i.quantity, 0);

    const gstSection = gstEnabled ? `
      <div class="row detail"><span>CGST (${(s.gst_percent/2)}%)</span><span>₹${(order.tax_amount/2).toFixed(2)}</span></div>
      <div class="row detail"><span>SGST (${(s.gst_percent/2)}%)</span><span>₹${(order.tax_amount/2).toFixed(2)}</span></div>
    ` : '';

    printContent(`
      <!-- Logo & Header -->
      <div class="center">
        <img src="${s.logo_url || LOGO_URL}" class="logo" alt="Logo" />
      </div>
      <div class="center bold big">${s.outlet_name || 'Restaurant'}</div>
      ${s.hero_tagline ? `<div class="center sub">${s.hero_tagline}</div>` : ''}
      ${s.outlet_address ? `<div class="center sub">${s.outlet_address}</div>` : ''}
      ${s.outlet_phone ? `<div class="center sub">Ph: ${s.outlet_phone}</div>` : ''}
      <div class="dbl-line"></div>

      <!-- Tax Invoice Header -->
      <div class="center bold" style="font-size:13px">${gstEnabled ? 'TAX INVOICE' : 'BILL'}</div>
      ${s.outlet_gstin ? `<div class="center sub">GSTIN: ${s.outlet_gstin}</div>` : ''}
      ${s.outlet_fssai ? `<div class="center sub">FSSAI: ${s.outlet_fssai}</div>` : ''}
      <div class="line"></div>

      <!-- Order Details -->
      <div class="row detail"><span>Order #</span><span>${order.order_number}</span></div>
      <div class="row detail"><span>Date</span><span>${formatDate(order.created_at)}</span></div>
      <div class="row detail"><span>Type</span><span>${order.order_type === 'dine_in' ? 'Dine-in' : order.order_type === 'delivery' ? 'Delivery' : 'Takeaway'}</span></div>
      ${order.customer_name ? `<div class="row detail"><span>Customer</span><span>${order.customer_name}</span></div>` : ''}
      ${order.delivery_address ? `<div class="row detail"><span>Address</span><span style="max-width:160px;text-align:right;font-size:10px">${order.delivery_address}</span></div>` : ''}
      ${order.customer_phone ? `<div class="row detail"><span>Phone</span><span>${order.customer_phone}</span></div>` : ''}
      <div class="dbl-line"></div>

      <!-- Items Table -->
      <table>
        <tr style="font-weight:bold; border-bottom:1px solid #000; font-size:11px">
          <td>Item</td><td style="text-align:center">Qty</td><td style="text-align:right">Rate</td><td style="text-align:right">Amt</td>
        </tr>
        ${rows}
      </table>
      <div class="dbl-line"></div>

      <!-- Totals -->
      <div class="row detail"><span>Subtotal (${totalItems} items)</span><span>₹${order.subtotal.toFixed(2)}</span></div>
      ${gstSection}
      ${order.packing_charges > 0 ? `<div class="row detail"><span>Packing Charges</span><span>₹${order.packing_charges.toFixed(2)}</span></div>` : ''}
      ${(order.delivery_charges > 0) ? `<div class="row detail"><span>Delivery Charges</span><span>₹${parseFloat(order.delivery_charges).toFixed(2)}</span></div>` : ''}
      ${order.discount_amount > 0 ? `<div class="row detail" style="color:#e53935"><span>Discount${order.discount_type === 'percent' ? ` (${order.discount_value}%)` : ''}</span><span>-₹${order.discount_amount.toFixed(2)}</span></div>` : ''}
      <div class="dbl-line"></div>
      <div class="row bold xl"><span>TOTAL</span><span>₹${order.total.toFixed(2)}</span></div>
      <div class="dbl-line"></div>

      <!-- Footer -->
      <br>
      <div class="center sub">Thank you for dining with us!</div>
      <div class="center sub">Visit again — ${s.outlet_name || 'see you soon'}</div>
      <div class="center sub" style="margin-top:4px">--- * ---</div>
    `, { printer: s.bill_printer, width: s.paper_width, waitForImages: true });
  };

  // === ACTIONS ===

  // Send to Kitchen (new order)
  const sendToKitchen = async () => {
    if (kotLoading) return;
    if (!newItems.length) return toast.error('Add items first');
    if (orderType === 'dine_in' && !tableId) return toast.error('Select a table');
    setKotLoading(true);

    try {
      const { data } = await api.post('/orders', {
        order_type: orderType, table_id: orderType === 'dine_in' ? tableId : null,
        customer_name: customerName || null, customer_phone: customerPhone || null,
        delivery_charges: orderType === 'delivery' ? (parseFloat(deliveryCharge) || 0) : 0,
        delivery_address: orderType === 'delivery' ? (deliveryAddress || null) : null,
        items: newItems.map(c => ({ menu_item_id: c.menu_item_id, variant_id: c.variant_id, quantity: c.quantity, price_delta: c.price - c.base_price, packing_charge_override: c.packing_charge })),
      });
      toast.success(`Order ${data.order_number} — KOT #${data.kot_number}`);
      const table = tables.find(t => t.id === tableId);
      printKot(data.kot_number, data.order_number, orderType, table?.table_number, newItems);
      await loadOrder(data.id);
      loadActiveOrders();
      loadMenu();
    } catch (err) { toast.error(err.response?.data?.error || 'Failed'); }
    finally { setKotLoading(false); }
  };

  // Send additional KOT
  const sendAdditionalKot = async () => {
    if (!newItems.length || !currentOrder || kotLoading) return;
    setKotLoading(true);
    try {
      const { data } = await api.post(`/orders/${currentOrder.id}/kot`, {
        items: newItems.map(c => ({ menu_item_id: c.menu_item_id, variant_id: c.variant_id, quantity: c.quantity, price_delta: c.price - c.base_price, packing_charge_override: c.packing_charge })),
      });
      toast.success(`KOT #${data.kot_number} sent!`);
      const table = tables.find(t => t.id === currentOrder.table_id);
      printKot(data.kot_number, currentOrder.order_number, currentOrder.order_type, table?.table_number, newItems);
      await loadOrder(currentOrder.id);
      loadActiveOrders();
    } catch (err) { toast.error(err.response?.data?.error || 'Failed'); }
    finally { setKotLoading(false); }
  };

  // Save Order (just refresh totals, no print)
  const saveOrder = async () => {
    if (!currentOrder) return;
    toast.success('Order saved');
    await loadOrder(currentOrder.id);
    loadActiveOrders();
  };

  // Apply discount to order object for printing
  const applyDiscount = (order) => ({
    ...order,
    discount_amount: totalDiscount,
    discount_type: discountType,
    discount_value: discountValue,
    coupon_code: appliedPromo?.code || null,
    coupon_discount: promoAmt || null,
    total: grandTotal,
  });

  // Generate Bill (print bill, mark as billed, then show payment buttons)
  const generateBill = async () => {
    if (!currentOrder) return;
    if (newItems.length > 0) return toast.error('Send pending items to kitchen first');
    printBill(applyDiscount(currentOrder), existingItems);
    await api.patch(`/orders/${currentOrder.id}/bill-printed`, { discount_amount: totalDiscount, discount_type: discountType, discount_value: discountValue, coupon_code: appliedPromo?.code || null, coupon_discount: promoAmt || null });
    setCurrentOrder(prev => ({ ...prev, bill_printed: 1, discount_amount: totalDiscount, total: grandTotal }));
    setMode('payment');
    toast.success('Bill printed');
  };

  // Send loyalty email notification via cloud (best-effort, non-blocking)
  const sendLoyaltyNotify = () => {
    const phone = currentOrder?.customer_phone || customerPhone;
    if (phone && customerEmail) {
      api.post('/orders/loyalty-notify', { phone, email: customerEmail }).catch(() => {});
    }
  };

  // Bill & Paid (print bill + mark paid in one click)
  const billAndPay = async (method) => {
    if (!currentOrder) return;
    if (newItems.length > 0) return toast.error('Send pending items to kitchen first');
    printBill(applyDiscount(currentOrder), existingItems);
    try {
      await api.post(`/orders/${currentOrder.id}/quick-pay`, { method, discount_amount: totalDiscount, discount_type: discountType, discount_value: discountValue, coupon_code: appliedPromo?.code || null, coupon_discount: promoAmt || null });
      sendLoyaltyNotify();
      toast.success(`Bill printed & paid via ${method}!`);
      resetToNew();
      loadActiveOrders();
      loadMenu();
    } catch (err) { toast.error(err.response?.data?.error || 'Failed'); }
  };

  // Quick Pay (from payment screen after bill is printed)
  const quickPay = async (method) => {
    if (!currentOrder) return;
    try {
      await api.post(`/orders/${currentOrder.id}/quick-pay`, { method });
      sendLoyaltyNotify();
      toast.success(`Paid via ${method}!`);
      resetToNew();
      loadActiveOrders();
      loadMenu();
    } catch (err) { toast.error(err.response?.data?.error || 'Failed'); }
  };

  // Pay without printing bill
  const payWithoutPrint = async (method) => {
    if (!currentOrder) return;
    if (newItems.length > 0) return toast.error('Send pending items to kitchen first');
    try {
      await api.post(`/orders/${currentOrder.id}/quick-pay`, { method, discount_amount: totalDiscount, discount_type: discountType, discount_value: discountValue, coupon_code: appliedPromo?.code || null, coupon_discount: promoAmt || null });
      sendLoyaltyNotify();
      toast.success(`Order closed (no print) — paid via ${method}!`);
      resetToNew();
      loadActiveOrders();
      loadMenu();
    } catch (err) { toast.error(err.response?.data?.error || 'Failed'); }
  };

  const printDayReport = async () => {
    setDayReportLoading(true);
    try {
      const { data: orders } = await api.get('/orders');
      const paid = orders.filter(o => o.payment_status === 'paid');
      const total = paid.reduce((s, o) => s + o.total, 0);
      const tax = paid.reduce((s, o) => s + (o.tax_amount || 0), 0);
      const packing = paid.reduce((s, o) => s + (o.packing_charges || 0), 0);
      const delivery = paid.reduce((s, o) => s + (o.delivery_charges || 0), 0);
      const discount = paid.reduce((s, o) => s + (o.discount_amount || 0), 0);
      const byType = { dine_in: { count: 0, rev: 0 }, takeaway: { count: 0, rev: 0 }, delivery: { count: 0, rev: 0 } };
      const byMethod = {};
      for (const o of paid) {
        const t = byType[o.order_type] || (byType[o.order_type] = { count: 0, rev: 0 });
        t.count++; t.rev += o.total;
        const m = o.payment_method || 'unknown';
        byMethod[m] = (byMethod[m] || 0) + o.total;
      }
      const today = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
      const payRows = Object.entries(byMethod).map(([m, v]) => `<div class="row"><span style="text-transform:capitalize">${m}</span><span>₹${v.toFixed(2)}</span></div>`).join('');
      const typeRows = [['dine_in','🍽️ Dine-in'],['takeaway','🛍️ Takeaway'],['delivery','🛵 Delivery']].map(([k,l]) => byType[k]?.count > 0 ? `<div class="row"><span>${l}</span><span>${byType[k].count} orders · ₹${byType[k].rev.toFixed(2)}</span></div>` : '').join('');
      printContent(`
        <div class="center bold big">DAY END REPORT</div>
        <div class="center sub">${settings.outlet_name || 'Restaurant'}</div>
        <div class="center sub">${today}</div>
        <div class="dbl-line"></div>
        <div class="row bold"><span>Total Orders</span><span>${paid.length}</span></div>
        <div class="row bold"><span>Total Revenue</span><span>₹${total.toFixed(2)}</span></div>
        <div class="line"></div>
        <div class="bold sub" style="margin-bottom:4px">PAYMENT BREAKUP</div>
        ${payRows}
        <div class="line"></div>
        <div class="bold sub" style="margin-bottom:4px">ORDER TYPES</div>
        ${typeRows}
        <div class="line"></div>
        <div class="bold sub" style="margin-bottom:4px">CHARGES & TAX</div>
        ${gstEnabled ? `<div class="row"><span>GST</span><span>₹${tax.toFixed(2)}</span></div>` : ''}
        ${packing > 0 ? `<div class="row"><span>Packing</span><span>₹${packing.toFixed(2)}</span></div>` : ''}
        ${delivery > 0 ? `<div class="row"><span>Delivery</span><span>₹${delivery.toFixed(2)}</span></div>` : ''}
        ${discount > 0 ? `<div class="row" style="color:#e53935"><span>Discounts Given</span><span>-₹${discount.toFixed(2)}</span></div>` : ''}
        <div class="dbl-line"></div>
        <div class="center sub">--- End of Day ---</div>
      `, { printer: settings.bill_printer, width: settings.paper_width });
    } catch (err) { toast.error('Failed to generate report'); }
    finally { setDayReportLoading(false); }
  };

  const emailDayReport = async () => {
    setEmailingReport(true);
    try {
      await api.post('/reports/send-daily');
      toast.success('Day report emailed!');
    } catch (err) { toast.error(err.response?.data?.error || 'Email failed — check SMTP settings'); }
    finally { setEmailingReport(false); }
  };

  const reprintBill = async (orderId) => {
    setReprintingId(orderId);
    try {
      const { data: order } = await api.get(`/orders/${orderId}`);
      if (order?.id) {
        printBill(order, order.items || []);
      }
    } catch (err) { toast.error('Reprint failed'); }
    finally { setReprintingId(null); }
  };

  const resetToNew = () => {
    setMode('new_order');
    setCurrentOrder(null);
    setExistingItems([]);
    setNewItems([]);
    setCustomerName('');
    setCustomerPhone('');
    setCustomerEmail('');
    setTableId('');
    setOrderType('takeaway');
    setDeliveryCharge('');
    setDeliveryAddress('');
    setDiscountValue('');
    setDiscountType('flat');
    setPromoCode('');
    setAppliedPromo(null);
    setPromoError('');
    setEditingPrices({});
    setKotLoading(false);
  };

  const [mobileTab, setMobileTab] = useState('menu'); // orders | menu | cart
  const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;

  const btnStyle = (active) => ({
    padding: '7px 14px', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600,
    background: active ? '#1a1a2e' : '#e8e8e8', color: active ? '#fff' : '#555',
  });

  const cartCount = newItems.length + existingItems.length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 48px)', position: 'relative' }}>
      {/* Mobile Tab Bar */}
      <div style={{ display: 'none', background: '#1a1a2e', padding: '6px', gap: 4 }}
        className="mobile-tabs">
        {[['orders', `Orders (${activeOrders.length})`], ['menu', 'Menu'], ['cart', `Cart (${cartCount})`]].map(([key, label]) => (
          <button key={key} onClick={() => setMobileTab(key)} style={{
            flex: 1, padding: '8px', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: 700,
            background: mobileTab === key ? '#d4a853' : 'transparent', color: mobileTab === key ? '#1a1a2e' : '#fff',
          }}>{label}</button>
        ))}
      </div>
      <style>{`
        @media (max-width: 768px) {
          .mobile-tabs { display: flex !important; }
          .desktop-sidebar { display: none !important; }
          .desktop-menu { display: ${mobileTab === 'menu' ? 'flex' : 'none'} !important; }
          .desktop-cart { display: ${mobileTab === 'cart' ? 'flex' : 'none'} !important; }
          .mobile-orders { display: ${mobileTab === 'orders' ? 'block' : 'none'} !important; }
          .desktop-cart { width: 100% !important; border-left: none !important; }
          .desktop-menu { padding: 8px !important; }
        }
      `}</style>
      <div style={{ display: 'flex', flex: 1, gap: 0, overflow: 'hidden' }}>

      {/* === LEFT: Active Orders Sidebar === */}
      <div className="desktop-sidebar" style={{ width: 200, background: '#fff', borderRight: '1px solid #e8e8e8', display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
        <button onClick={resetToNew} style={{
          margin: 10, padding: '10px', background: '#4caf50', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 700
        }}>+ New Order</button>
        <div style={{ padding: '0 10px 6px', fontSize: 11, color: '#888', fontWeight: 600 }}>ACTIVE ORDERS ({activeOrders.length})</div>
        <div style={{ flex: 1, overflow: 'auto' }}>
          {activeOrders.map(o => (
            <div key={o.id} onClick={() => loadOrder(o.id)} style={{
              padding: '10px 12px', cursor: 'pointer', borderBottom: '1px solid #f0f0f0',
              background: currentOrder?.id === o.id ? '#e3f2fd' : 'transparent'
            }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: '#1a1a2e' }}>{o.order_number}</div>
              <div style={{ fontSize: 11, color: '#888' }}>
                {o.order_type === 'dine_in' ? '🍽️' : o.order_type === 'delivery' ? '🛵' : '🛍️'} {o.customer_name || 'Walk-in'} · ₹{o.total}
              </div>
              <div style={{ fontSize: 10, color: '#aaa' }}>
                {formatTime(o.created_at)} · {o.item_count} items
                {o.bill_printed ? <span style={{ color: '#ff9800', fontWeight: 700 }}> · BILLED</span> : ''}
              </div>
            </div>
          ))}
          {activeOrders.length === 0 && <p style={{ textAlign: 'center', color: '#ccc', fontSize: 12, padding: 20 }}>No active orders</p>}
        </div>
        {/* Completed orders toggle */}
        <div style={{ borderTop: '1px solid #f0f0f0', padding: '6px 10px 0' }}>
          <button onClick={() => setShowCompleted(v => !v)} style={{
            width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            background: 'none', border: 'none', cursor: 'pointer', padding: '4px 0', fontSize: 11, color: '#888', fontWeight: 600
          }}>
            <span>✅ COMPLETED ({completedOrders.length})</span>
            <span>{showCompleted ? '▲' : '▼'}</span>
          </button>
          {showCompleted && (
            <div style={{ maxHeight: 180, overflowY: 'auto', marginTop: 4 }}>
              {completedOrders.length === 0 && <p style={{ textAlign: 'center', color: '#ccc', fontSize: 11, padding: 8 }}>No completed orders</p>}
              {completedOrders.map(o => (
                <div key={o.id} style={{ padding: '6px 4px', borderBottom: '1px solid #f5f5f5', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: '#1a1a2e' }}>{o.order_number}</div>
                    <div style={{ fontSize: 10, color: '#aaa' }}>{formatTime(o.created_at)} · ₹{o.total}</div>
                  </div>
                  <button onClick={() => reprintBill(o.id)} disabled={reprintingId === o.id} style={{
                    padding: '3px 7px', background: reprintingId === o.id ? '#ccc' : '#f5f5f5', border: '1px solid #ddd',
                    borderRadius: 5, cursor: reprintingId === o.id ? 'default' : 'pointer', fontSize: 10, color: '#555', fontWeight: 600
                  }}>{reprintingId === o.id ? '...' : '🖨️'}</button>
                </div>
              ))}
            </div>
          )}
        </div>
        <div style={{ margin: '8px 10px 10px', display: 'flex', gap: 4 }}>
          <button onClick={printDayReport} disabled={dayReportLoading} style={{
            flex: 1, padding: '8px 4px', background: dayReportLoading ? '#ccc' : '#1a1a2e', color: '#fff',
            border: 'none', borderRadius: 8, cursor: dayReportLoading ? 'default' : 'pointer', fontSize: 10, fontWeight: 600
          }}>{dayReportLoading ? '⏳...' : '🖨️ Day Report'}</button>
          <button onClick={emailDayReport} disabled={emailingReport} title="Email today's report" style={{
            padding: '8px 10px', background: emailingReport ? '#ccc' : '#2196f3', color: '#fff',
            border: 'none', borderRadius: 8, cursor: emailingReport ? 'default' : 'pointer', fontSize: 13
          }}>{emailingReport ? '⏳' : '📧'}</button>
        </div>
      </div>

      {/* === Mobile: Orders Tab === */}
      <div className="mobile-orders" style={{ display: 'none', flex: 1, overflow: 'auto', background: '#fff', padding: 12 }}>
        <button onClick={() => { resetToNew(); setMobileTab('menu'); }} style={{
          width: '100%', padding: 10, background: '#4caf50', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 700, marginBottom: 10
        }}>+ New Order</button>
        <div style={{ fontSize: 11, color: '#888', fontWeight: 600, marginBottom: 8 }}>ACTIVE ORDERS ({activeOrders.length})</div>
        {activeOrders.map(o => (
          <div key={o.id} onClick={() => { loadOrder(o.id); setMobileTab('cart'); }} style={{
            padding: '10px 12px', cursor: 'pointer', borderBottom: '1px solid #f0f0f0', borderRadius: 8, marginBottom: 4,
            background: currentOrder?.id === o.id ? '#e3f2fd' : '#f8f9fa'
          }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#1a1a2e' }}>{o.order_number}</div>
            <div style={{ fontSize: 11, color: '#888' }}>{o.order_type === 'dine_in' ? '🍽️' : o.order_type === 'delivery' ? '🛵' : '🛍️'} {o.customer_name || 'Walk-in'} · ₹{o.total}</div>
          </div>
        ))}
        {activeOrders.length === 0 && <p style={{ textAlign: 'center', color: '#ccc', fontSize: 12, padding: 20 }}>No active orders</p>}
      </div>

      {/* === MIDDLE: Menu Grid === */}
      <div className="desktop-menu" style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '12px 16px', minWidth: 0 }}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          {mode === 'new_order' && <>
            {[['takeaway','🛍️ Takeaway'],['dine_in','🍽️ Dine-in'],['delivery','🛵 Delivery']].map(([t,label]) => (
              <button key={t} onClick={() => { setOrderType(t); if (t === 'delivery') { setDeliveryCharge(settings.delivery_charge_default || ''); } else { setDeliveryCharge(''); setDeliveryAddress(''); } }} style={btnStyle(orderType === t)}>
                {label}
              </button>
            ))}
            {orderType === 'dine_in' && (
              <select value={tableId} onChange={e => setTableId(e.target.value)} style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid #ddd', fontSize: 12 }}>
                <option value="">Select Table</option>
                {tables.filter(t => t.status === 'available').map(t => <option key={t.id} value={t.id}>{t.table_number} ({t.capacity})</option>)}
              </select>
            )}
          </>}
          {mode === 'active_order' && currentOrder && (
            <div style={{ fontSize: 13, fontWeight: 600, color: '#1a1a2e' }}>
              {currentOrder.order_number} · {currentOrder.order_type === 'dine_in' ? '🍽️' : '🛍️'} · {currentOrder.customer_name || 'Walk-in'}
            </div>
          )}
          {mode === 'payment' && <div style={{ fontSize: 14, fontWeight: 700, color: '#4caf50' }}>Bill printed — Select payment method</div>}
        </div>

        {mode !== 'payment' && (
          <>
            <input placeholder="Search menu..." value={searchQuery} onChange={e => setSearchQuery(e.target.value)}
              style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid #ddd', marginBottom: 10, fontSize: 13 }} />
            <div style={{ display: 'flex', gap: 4, marginBottom: 10, flexWrap: 'wrap' }}>
              <button onClick={() => setSelectedCat('all')} style={btnStyle(selectedCat === 'all')}>All</button>
              {categories.map(c => <button key={c.id} onClick={() => setSelectedCat(c.id)} style={btnStyle(selectedCat === c.id)}>{c.name}</button>)}
            </div>
            <div style={{ flex: 1, overflow: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(175px, 1fr))', gap: 10, alignContent: 'start' }}>
              {filteredItems.map(item => {
                const hasV = item.variants?.length > 0;
                const minP = hasV ? Math.min(item.price, ...item.variants.map(v => item.price + v.price_delta)) : item.price;
                const maxP = hasV ? Math.max(...item.variants.map(v => item.price + v.price_delta)) : null;
                return (
                  <div key={item.id} onClick={() => handleItemClick(item)} style={{
                    background: '#fff', borderRadius: 10, padding: '14px 12px', cursor: 'pointer', border: '2px solid transparent',
                    boxShadow: '0 1px 4px rgba(0,0,0,0.07)', transition: 'border-color 0.15s'
                  }} onMouseEnter={e => e.currentTarget.style.borderColor = '#4fc3f7'} onMouseLeave={e => e.currentTarget.style.borderColor = 'transparent'}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginBottom: 6 }}>
                      <span style={{ width: 10, height: 10, borderRadius: 2, background: item.is_veg ? '#4caf50' : '#f44336', flexShrink: 0, marginTop: 2 }} />
                      <span style={{ fontSize: 13, fontWeight: 600, color: '#1a1a2e', lineHeight: 1.3 }}>{item.name}</span>
                    </div>
                    <div style={{ fontSize: 15, fontWeight: 700, color: '#1976d2' }}>₹{minP}{maxP ? `–₹${maxP}` : ''}</div>
                    {hasV && <div style={{ fontSize: 10, color: '#ff9800', fontWeight: 600, marginTop: 2 }}>{item.variants.length} sizes</div>}
                  </div>
                );
              })}
            </div>
          </>
        )}

        {mode === 'payment' && currentOrder && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', flex: 1, gap: 20 }}>
            <div style={{ fontSize: 28, fontWeight: 700, color: '#1a1a2e' }}>₹{currentOrder.total.toFixed(2)}</div>
            <div style={{ fontSize: 14, color: '#888' }}>Order {currentOrder.order_number} — Bill printed</div>
            <div style={{ fontSize: 16, fontWeight: 600, color: '#555', marginTop: 10 }}>How did they pay?</div>
            <div style={{ display: 'flex', gap: 16 }}>
              {[['cash', '💵 Cash', '#4caf50'], ['upi', '📱 UPI', '#2196f3'], ['card', '💳 Card', '#ff9800']].map(([m, label, color]) => (
                <button key={m} onClick={() => quickPay(m)} style={{
                  padding: '20px 32px', background: color, color: '#fff', border: 'none', borderRadius: 12,
                  cursor: 'pointer', fontSize: 18, fontWeight: 700, boxShadow: '0 4px 12px rgba(0,0,0,0.15)'
                }}>{label}</button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
              {[['cash','No Print·Cash'],['upi','No Print·UPI'],['card','No Print·Card']].map(([m,label])=>(
                <button key={m} onClick={()=>quickPay(m)} style={{ padding:'8px 14px', background:'#555', color:'#fff', border:'none', borderRadius:8, cursor:'pointer', fontSize:11, fontWeight:700 }}>✓ {label}</button>
              ))}
            </div>
            <button onClick={() => setMode('active_order')} style={{ marginTop: 4, background: 'none', border: 'none', color: '#888', cursor: 'pointer', fontSize: 13 }}>
              ← Back to order
            </button>
          </div>
        )}
      </div>

      {/* === RIGHT: Order Panel === */}
      {mode !== 'payment' && (
        <div className="desktop-cart" style={{ width: 340, background: '#fff', borderLeft: '1px solid #e8e8e8', padding: 16, display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          <h3 style={{ margin: '0 0 4px', fontSize: 15, color: '#1a1a2e' }}>
            {mode === 'new_order' ? 'New Order' : `Order ${currentOrder?.order_number || ''}`}
          </h3>

          {mode === 'new_order' && (
            <>
              <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                <input placeholder="Customer name" value={customerName} onChange={e => setCustomerName(e.target.value)}
                  style={{ flex: 1, padding: '6px 8px', border: '1px solid #ddd', borderRadius: 6, fontSize: 12 }} />
                <input placeholder="Phone" value={customerPhone} onChange={e => setCustomerPhone(e.target.value)}
                  style={{ width: 100, padding: '6px 8px', border: '1px solid #ddd', borderRadius: 6, fontSize: 12 }} />
              </div>
              <input placeholder="Email (loyalty points notification)" value={customerEmail} onChange={e => setCustomerEmail(e.target.value)}
                type="email"
                style={{ width: '100%', padding: '6px 8px', border: '1px solid #9c27b0', borderRadius: 6, fontSize: 12, marginBottom: orderType === 'delivery' ? 6 : 10, boxSizing: 'border-box' }} />
              {orderType === 'delivery' && (
                <textarea placeholder="🛵 Delivery address..." value={deliveryAddress} onChange={e => setDeliveryAddress(e.target.value)}
                  rows={2} style={{ width: '100%', padding: '6px 8px', border: '1px solid #2196f3', borderRadius: 6, fontSize: 12, resize: 'none', marginBottom: 10, boxSizing: 'border-box' }} />
              )}
            </>
          )}

          <div style={{ flex: 1, overflow: 'auto' }}>
            {/* Existing items (in kitchen) */}
            {existingItems.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 10, fontWeight: 700, color: '#888', textTransform: 'uppercase', marginBottom: 6 }}>In Kitchen</div>
                {existingItems.map(item => (
                  <div key={item.id} style={{ display: 'flex', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid #f5f5f5', background: '#fafafa', borderRadius: 4, marginBottom: 2, paddingLeft: 6, paddingRight: 6 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: '#666' }}>
                        {item.is_veg ? '🟢' : '🔴'} {item.item_name}{item.variant_name ? ` (${item.variant_name})` : ''}
                      </div>
                      <div style={{ fontSize: 10, color: '#aaa' }}>₹{item.unit_price} × {item.quantity}</div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                      <button onClick={() => updateExistingQty(item.id, Math.max(1, item.quantity - 1))} style={{ width: 22, height: 22, borderRadius: '50%', border: '1px solid #ddd', background: '#fff', cursor: 'pointer', fontSize: 13 }}>−</button>
                      <span style={{ fontSize: 12, fontWeight: 600, minWidth: 16, textAlign: 'center' }}>{item.quantity}</span>
                      <button onClick={() => updateExistingQty(item.id, item.quantity + 1)} style={{ width: 22, height: 22, borderRadius: '50%', border: '1px solid #ddd', background: '#fff', cursor: 'pointer', fontSize: 13 }}>+</button>
                      <button onClick={() => removeExistingItem(item.id)} style={{ background: 'none', border: 'none', color: '#f44', cursor: 'pointer', fontSize: 12 }}>✕</button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* New items (pending KOT) */}
            {newItems.length > 0 && (
              <div>
                <div style={{ fontSize: 10, fontWeight: 700, color: '#ff9800', textTransform: 'uppercase', marginBottom: 6 }}>
                  {mode === 'active_order' ? 'New Items (pending KOT)' : 'Cart'}
                </div>
                {newItems.map(item => (
                  <div key={item.cart_key} style={{ display: 'flex', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid #f0f0f0' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: '#1a1a2e' }}>{item.is_veg ? '🟢' : '🔴'} {item.name}</div>
                      <div style={{ fontSize: 10, color: '#888', display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
                        ₹<input type="number"
                          value={editingPrices[item.cart_key] !== undefined ? editingPrices[item.cart_key] : item.price}
                          onChange={e => updateNewPrice(item.cart_key, e.target.value)}
                          onBlur={() => commitNewPrice(item.cart_key)}
                          onKeyDown={e => e.key === 'Enter' && commitNewPrice(item.cart_key)}
                          style={{ width: 52, border: '1px solid #4fc3f7', borderRadius: 3, padding: '2px 4px', fontSize: 11, textAlign: 'center', background: '#f0faff' }} />
                        × {item.quantity} = ₹{(item.price * item.quantity).toFixed(0)}
                      </div>
                      {packingEnabled && isTakeawayOrder && (
                        <div style={{ fontSize: 10, color: '#ff9800', display: 'flex', alignItems: 'center', gap: 2 }}>
                          📦₹<input type="number" value={item.packing_charge} onChange={e => updateNewPacking(item.cart_key, e.target.value)}
                            style={{ width: 36, border: '1px solid #ffcc80', borderRadius: 3, padding: '1px 3px', fontSize: 10, textAlign: 'center' }} title="Packing charge per item" />
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                      <button onClick={() => updateNewQty(item.cart_key, -1)} style={{ width: 22, height: 22, borderRadius: '50%', border: '1px solid #ddd', background: '#fff', cursor: 'pointer', fontSize: 13 }}>−</button>
                      <span style={{ fontSize: 12, fontWeight: 600, minWidth: 16, textAlign: 'center' }}>{item.quantity}</span>
                      <button onClick={() => updateNewQty(item.cart_key, 1)} style={{ width: 22, height: 22, borderRadius: '50%', border: '1px solid #ddd', background: '#fff', cursor: 'pointer', fontSize: 13 }}>+</button>
                      <button onClick={() => removeNew(item.cart_key)} style={{ background: 'none', border: 'none', color: '#f44', cursor: 'pointer', fontSize: 12 }}>✕</button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {existingItems.length === 0 && newItems.length === 0 && (
              <p style={{ textAlign: 'center', color: '#ccc', padding: 30, fontSize: 13 }}>Tap items to add</p>
            )}
          </div>

          {/* Totals */}
          <div style={{ borderTop: '2px solid #1a1a2e', paddingTop: 10, marginTop: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#666', marginBottom: 3 }}>
              <span>Subtotal</span><span>₹{grandSubtotal.toFixed(2)}</span>
            </div>
            {gstEnabled && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#666', marginBottom: 3 }}>
                <span>GST ({settings.gst_percent}%)</span><span>₹{grandTax.toFixed(2)}</span>
              </div>
            )}
            {grandPacking > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#ff9800', marginBottom: 3 }}>
                <span>Packing</span><span>₹{grandPacking.toFixed(2)}</span>
              </div>
            )}
            {(mode === 'new_order' ? orderType === 'delivery' : currentOrder?.order_type === 'delivery') && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 3 }}>
                <span style={{ fontSize: 12, color: '#2196f3', minWidth: 100 }}>🛵 Delivery</span>
                {mode === 'new_order' ? (
                  <input type="number" min="0" value={deliveryCharge} onChange={e => setDeliveryCharge(e.target.value)}
                    style={{ width: 70, fontSize: 12, padding: '2px 6px', border: '1px solid #2196f3', borderRadius: 4, textAlign: 'right' }} placeholder="0" />
                ) : (
                  <span style={{ fontSize: 12, color: '#2196f3' }}>₹{grandDelivery.toFixed(2)}</span>
                )}
              </div>
            )}
            {/* Discount Row */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 4, marginBottom: 2 }}>
              <span style={{ fontSize: 12, color: '#e53935', fontWeight: 600, minWidth: 60 }}>Discount</span>
              <select value={discountType} onChange={e => setDiscountType(e.target.value)}
                style={{ fontSize: 11, padding: '2px 4px', border: '1px solid #ccc', borderRadius: 4, background: '#fff' }}>
                <option value="flat">₹ Flat</option>
                <option value="percent">% Off</option>
              </select>
              <input type="number" min="0" value={discountValue}
                onChange={e => setDiscountValue(e.target.value)}
                style={{ width: 60, fontSize: 12, padding: '2px 6px', border: '1px solid #e53935', borderRadius: 4, textAlign: 'right' }}
                placeholder="0" />
              {discountAmt > 0 && <span style={{ fontSize: 11, color: '#e53935', marginLeft: 4 }}>-₹{discountAmt.toFixed(0)}</span>}
            </div>

            {/* Promo Code Row */}
            <div style={{ marginTop: 4, marginBottom: 4, background: '#f1faf3', border: '1px solid #c8e6c9', borderRadius: 6, padding: '6px 8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 3 }}>
                <span style={{ fontSize: 11, color: '#2e7d32', fontWeight: 700 }}>🎟 Promo Code</span>
                <button onClick={syncCoupons} disabled={promoSyncing} title="Sync coupons from cloud"
                  style={{ marginLeft: 'auto', fontSize: 10, padding: '1px 6px', border: '1px solid #81c784', borderRadius: 4, background: '#fff', color: '#388e3c', cursor: 'pointer' }}>
                  {promoSyncing ? '⏳' : '☁ Sync'}
                </button>
              </div>
              {appliedPromo ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, background: '#c8e6c9', borderRadius: 4, padding: '3px 6px' }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: '#1b5e20', flex: 1 }}>✓ {appliedPromo.code}</span>
                  <span style={{ fontSize: 11, color: '#e53935', fontWeight: 700 }}>-₹{promoAmt.toFixed(2)}</span>
                  <button onClick={() => { setAppliedPromo(null); setPromoCode(''); setPromoError(''); }}
                    style={{ background: 'none', border: 'none', fontSize: 14, color: '#888', cursor: 'pointer', padding: '0 2px', lineHeight: 1 }}>×</button>
                </div>
              ) : (
                <div style={{ display: 'flex', gap: 4 }}>
                  <input type="text" value={promoCode}
                    onChange={e => { setPromoCode(e.target.value.toUpperCase().replace(/\s/g, '')); setPromoError(''); }}
                    onKeyDown={e => e.key === 'Enter' && applyPromoCode()}
                    placeholder="Enter code"
                    style={{ flex: 1, fontSize: 12, padding: '3px 6px', border: '1px solid #81c784', borderRadius: 4, textTransform: 'uppercase' }} />
                  <button onClick={applyPromoCode} disabled={!promoCode.trim()}
                    style={{ fontSize: 11, padding: '3px 10px', background: promoCode.trim() ? '#388e3c' : '#ccc', color: '#fff', border: 'none', borderRadius: 4, cursor: promoCode.trim() ? 'pointer' : 'default', fontWeight: 700 }}>
                    Apply
                  </button>
                </div>
              )}
              {promoError && <div style={{ fontSize: 10, color: '#e53935', marginTop: 2 }}>{promoError}</div>}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 17, fontWeight: 700, color: '#1a1a2e', marginTop: 4 }}>
              <span>Total</span><span>₹{grandTotal.toFixed(2)}</span>
            </div>
          </div>

          {/* Action Buttons */}
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {mode === 'new_order' && (
              <button onClick={sendToKitchen} disabled={!newItems.length || kotLoading} style={{
                padding: 12, background: (newItems.length && !kotLoading) ? '#ff9800' : '#ccc', color: '#fff',
                border: 'none', borderRadius: 8, fontSize: 14, fontWeight: 700, cursor: (newItems.length && !kotLoading) ? 'pointer' : 'default'
              }}>{kotLoading ? '⏳ Sending...' : '🔥 Send to Kitchen (KOT)'}</button>
            )}
            {mode === 'active_order' && (
              <>
                {newItems.length > 0 && (
                  <button onClick={sendAdditionalKot} disabled={kotLoading} style={{
                    padding: 12, background: kotLoading ? '#ccc' : '#ff9800', color: '#fff', border: 'none', borderRadius: 8, fontSize: 14, fontWeight: 700, cursor: kotLoading ? 'default' : 'pointer'
                  }}>{kotLoading ? '⏳ Sending...' : `🔥 Send KOT (${newItems.length} new items)`}</button>
                )}
                <button onClick={saveOrder} style={{
                  padding: 10, background: '#1a1a2e', color: '#fff', border: 'none', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer'
                }}>💾 Save Order</button>

                {/* Dine-in: Generate Bill only (customer pays later) */}
                {(currentOrder?.order_type === 'dine_in') && (
                  <button onClick={generateBill} disabled={newItems.length > 0} style={{
                    padding: 10, background: newItems.length > 0 ? '#ccc' : '#2196f3', color: '#fff',
                    border: 'none', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: newItems.length > 0 ? 'default' : 'pointer'
                  }}>🧾 Generate Bill</button>
                )}

                {/* Takeaway: Bill & Pay one-click (customer pays at counter) */}
                {(currentOrder?.order_type !== 'dine_in') && (
                  <>
                    <button onClick={generateBill} disabled={newItems.length > 0} style={{
                      padding: 10, background: newItems.length > 0 ? '#ccc' : '#2196f3', color: '#fff',
                      border: 'none', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: newItems.length > 0 ? 'default' : 'pointer'
                    }}>🧾 Generate Bill</button>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {[['cash', '💵 Bill & Cash', '#4caf50'], ['upi', '📱 Bill & UPI', '#2196f3'], ['card', '💳 Bill & Card', '#ff9800']].map(([m, label, color]) => (
                        <button key={m} onClick={() => billAndPay(m)} disabled={newItems.length > 0} style={{
                          flex: 1, padding: '8px 4px', background: newItems.length > 0 ? '#ccc' : color, color: '#fff',
                          border: 'none', borderRadius: 6, fontSize: 10, fontWeight: 700, cursor: newItems.length > 0 ? 'default' : 'pointer'
                        }}>{label}</button>
                      ))}
                    </div>
                    {/* Close without print */}
                    <div style={{ display: 'flex', gap: 4 }}>
                      {[['cash', '✓ No Print·Cash', '#555'], ['upi', '✓ No Print·UPI', '#555'], ['card', '✓ No Print·Card', '#555']].map(([m, label, color]) => (
                        <button key={m} onClick={() => payWithoutPrint(m)} disabled={newItems.length > 0} style={{
                          flex: 1, padding: '7px 4px', background: newItems.length > 0 ? '#eee' : color, color: '#fff',
                          border: 'none', borderRadius: 6, fontSize: 9, fontWeight: 700, cursor: newItems.length > 0 ? 'default' : 'pointer'
                        }}>{label}</button>
                      ))}
                    </div>
                  </>
                )}

                {newItems.length > 0 && <div style={{ fontSize: 10, color: '#f44', textAlign: 'center' }}>Send pending items to kitchen before billing</div>}
              </>
            )}
          </div>
        </div>
      )}

      </div>{/* end flex wrapper */}

      {/* Variant Popup */}
      {variantPopup && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }} onClick={() => setVariantPopup(null)}>
          <div style={{ background: '#fff', borderRadius: 14, padding: 24, width: 340, boxShadow: '0 20px 60px rgba(0,0,0,0.25)' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <span style={{ width: 10, height: 10, borderRadius: 2, background: variantPopup.is_veg ? '#4caf50' : '#f44336' }} />
              <h3 style={{ margin: 0, fontSize: 15, color: '#1a1a2e' }}>{variantPopup.name}</h3>
            </div>
            <p style={{ fontSize: 11, color: '#888', margin: '0 0 12px' }}>Select size</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {variantPopup.variants.map(v => (
                <button key={v.id} onClick={() => addToCart(variantPopup, v)} style={{
                  display: 'flex', justifyContent: 'space-between', padding: '12px 14px', background: '#f8f9fa', border: '2px solid #e8e8e8',
                  borderRadius: 8, cursor: 'pointer', fontSize: 13, transition: 'all 0.15s'
                }} onMouseEnter={e => { e.currentTarget.style.borderColor = '#4fc3f7'; e.currentTarget.style.background = '#e3f2fd'; }}
                   onMouseLeave={e => { e.currentTarget.style.borderColor = '#e8e8e8'; e.currentTarget.style.background = '#f8f9fa'; }}>
                  <span style={{ fontWeight: 600 }}>{v.name}</span>
                  <span style={{ fontWeight: 700, color: '#4fc3f7' }}>₹{variantPopup.price + v.price_delta}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
