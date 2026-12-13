process.on('uncaughtException', (e) => console.log('Error:', e?.message || e));
process.on('unhandledRejection', (e) => console.log('Rejection:', e?.message || e));

const fs = require('fs');
const path = require('path');
const express = require('express');
const { MongoClient } = require('mongodb');
const { useMongoDBAuthState } = require('./mongoAuthState');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const config = require('./config');
const catalog = require('./catalog');

const sessions = new Map();
const pausedChats = new Set();
const SESSION_TTL_MS = (config.sessionTimeoutMinutes || 30) * 60 * 1000;
const STOCK_FILE = path.join(__dirname, 'stock.json');
const STOCK_COUNTS_FILE = path.join(__dirname, 'stock_counts.json');
const ORDERS_FILE = path.join(__dirname, 'orders.json');
const LANGS_FILE = path.join(__dirname, 'user_langs.json');
const CATALOG_OVERRIDES_FILE = path.join(__dirname, 'catalog_overrides.json');

let syncIntervalHandle = null;

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// Apply any synced supplier price/status overrides on startup
function applyCatalogOverrides() {
  const overrides = loadJson(CATALOG_OVERRIDES_FILE, {});
  for (const cat of catalog.categories) {
    for (const item of cat.items) {
      const ov = overrides[String(item.num)];
      if (ov) {
        if (typeof ov.priceNum === 'number') {
          item.priceNum = ov.priceNum;
          item.price = ov.priceNum === 0 ? 'FREE' : `Rs. ${ov.priceNum}`;
          item.bulkPriceNum = ov.priceNum >= 50 ? ov.priceNum - 10 : ov.priceNum;
        }
        if (ov.status) item.status = ov.status;
      }
    }
  }
}
applyCatalogOverrides();

function getUserLang(jid) {
  const langs = loadJson(LANGS_FILE, {});
  return langs[jid] === 'en' ? 'en' : 'ur';
}

function setUserLang(jid, lang) {
  const langs = loadJson(LANGS_FILE, {});
  langs[jid] = lang === 'en' ? 'en' : 'ur';
  saveJson(LANGS_FILE, langs);
}

function nextOrderNumber() {
  const data = loadJson(ORDERS_FILE, { lastSeq: 1000, byUser: {}, byOrderId: {} });
  if (typeof data.lastSeq !== 'number') data.lastSeq = 1000;
  data.lastSeq += 1;
  saveJson(ORDERS_FILE, data);
  return `SDH-${data.lastSeq}`;
}

function saveCustomerOrder(jid, orderObj) {
  const data = loadJson(ORDERS_FILE, { lastSeq: 1000, byUser: {}, byOrderId: {} });
  if (!data.byUser) data.byUser = {};
  if (!data.byOrderId) data.byOrderId = {};
  if (!Array.isArray(data.byUser[jid])) data.byUser[jid] = [];
  data.byUser[jid].unshift(orderObj);
  if (data.byUser[jid].length > 25) data.byUser[jid] = data.byUser[jid].slice(0, 25);
  if (orderObj.orderId) {
    data.byOrderId[orderObj.orderId] = { jid, ...orderObj };
  }
  saveJson(ORDERS_FILE, data);
}

function updateOrderStatus(orderId, newStatus) {
  const data = loadJson(ORDERS_FILE, { lastSeq: 1000, byUser: {}, byOrderId: {} });
  const rec = data.byOrderId && data.byOrderId[orderId];
  if (!rec) return null;
  rec.status = newStatus;
  const userList = data.byUser && data.byUser[rec.jid];
  if (Array.isArray(userList)) {
    const match = userList.find((o) => o.orderId === orderId);
    if (match) match.status = newStatus;
  }
  saveJson(ORDERS_FILE, data);
  return rec;
}

function getLatestPendingOrder() {
  const data = loadJson(ORDERS_FILE, { lastSeq: 1000, byUser: {}, byOrderId: {} });
  const entries = Object.values(data.byOrderId || {});
  return entries.reverse().find((o) => o.status && o.status.includes('Wait')) || null;
}

function getCustomerOrders(jid) {
  const data = loadJson(ORDERS_FILE, { lastSeq: 1000, byUser: {}, byOrderId: {} });
  return (data.byUser && data.byUser[jid]) || [];
}

function getItemStock(item) {
  const counts = loadJson(STOCK_COUNTS_FILE, {});
  const key = String(item.num);
  if (typeof counts[key] === 'number') return counts[key];
  return item.status === '🔴' ? 0 : 20;
}

function setItemStock(itemNum, qty) {
  const counts = loadJson(STOCK_COUNTS_FILE, {});
  counts[String(itemNum)] = Math.max(0, qty);
  saveJson(STOCK_COUNTS_FILE, counts);
}

function decrementItemStock(itemNum, qty) {
  const counts = loadJson(STOCK_COUNTS_FILE, {});
  const key = String(itemNum);
  const current = typeof counts[key] === 'number' ? counts[key] : 20;
  counts[key] = Math.max(0, current - qty);
  saveJson(STOCK_COUNTS_FILE, counts);
  return counts[key];
}

function addAccountStock(itemNum, lines) {
  const stock = loadJson(STOCK_FILE, {});
  const key = String(itemNum);
  if (!Array.isArray(stock[key])) stock[key] = [];
  stock[key].push(...lines);
  saveJson(STOCK_FILE, stock);

  const counts = loadJson(STOCK_COUNTS_FILE, {});
  const current = typeof counts[key] === 'number' ? counts[key] : 0;
  counts[key] = current + lines.length;
  saveJson(STOCK_COUNTS_FILE, counts);
  return counts[key];
}

function popStockItems(itemNum, qty) {
  try {
    const stock = loadJson(STOCK_FILE, {});
    const list = stock[String(itemNum)];
    if (!Array.isArray(list) || list.length < qty) return null;
    const delivered = list.splice(0, qty);
    saveJson(STOCK_FILE, stock);
    return delivered;
  } catch {
    return null;
  }
}

// Parse supplier's `all` list and apply +marginRs automatically
function syncFromSupplierText(text) {
  const lines = text.split('\n');
  const counts = loadJson(STOCK_COUNTS_FILE, {});
  const overrides = loadJson(CATALOG_OVERRIDES_FILE, {});
  const margin = typeof config.marginRs === 'number' ? config.marginRs : 50;
  let updatedCount = 0;

  for (const line of lines) {
    // Matches: 🟢 *1.* PRIME VIDEO 1M FULL — *Rs. 150*  (or FREE)
    const m = line.match(/(🟢|🟡|🔴)\s*\*?(\d+)\.\*?\s*(.+?)\s*[—–-]\s*\*?(Rs\.\s*\d+|FREE)\*?/i);
    if (!m) continue;
    const statusIcon = m[1];
    const num = parseInt(m[2], 10);
    const rawPrice = m[4].toUpperCase();
    const found = findItemByNumber(num);
    if (!found) continue;

    let newPriceNum = 0;
    if (rawPrice !== 'FREE') {
      const baseNum = parseInt(rawPrice.replace(/[^0-9]/g, ''), 10);
      if (!Number.isNaN(baseNum)) newPriceNum = baseNum + margin;
    }

    found.item.status = statusIcon;
    found.item.priceNum = newPriceNum;
    found.item.price = newPriceNum === 0 ? 'FREE' : `Rs. ${newPriceNum}`;
    found.item.bulkPriceNum = newPriceNum >= 50 ? newPriceNum - 10 : newPriceNum;

    overrides[String(num)] = { status: statusIcon, priceNum: newPriceNum };

    if (statusIcon === '🔴') {
      counts[String(num)] = 0;
    } else if (statusIcon === '🟡') {
      if (!counts[String(num)] || counts[String(num)] <= 0) counts[String(num)] = 5;
    } else {
      if (!counts[String(num)] || counts[String(num)] <= 0) counts[String(num)] = 20;
    }
    updatedCount += 1;
  }

  // Also parse single product card stock line: 📊 *Stock:* 19
  const stMatch = text.match(/🛒\s*\*([^*]+)\*[\s\S]*?📊\s*\*?Stock:\*?\s*(\d+)/i);
  if (stMatch) {
    const pName = stMatch[1].trim().toLowerCase();
    const stNum = parseInt(stMatch[2], 10);
    for (const cat of catalog.categories) {
      const it = cat.items.find((i) => i.name.toLowerCase() === pName);
      if (it && !Number.isNaN(stNum)) {
        counts[String(it.num)] = stNum;
        updatedCount += 1;
      }
    }
  }

  if (updatedCount > 0) {
    saveJson(STOCK_COUNTS_FILE, counts);
    saveJson(CATALOG_OVERRIDES_FILE, overrides);
  }
  return updatedCount;
}

function getSession(jid) {
  const now = Date.now();
  const s = sessions.get(jid);
  if (s && now - s.updatedAt < SESSION_TTL_MS) {
    s.updatedAt = now;
    return s;
  }
  const fresh = {
    state: 'MAIN_MENU',
    orderId: null,
    category: null,
    item: null,
    quantity: 1,
    unitPrice: 0,
    totalAmount: 0,
    paymentMethod: null,
    updatedAt: now
  };
  sessions.set(jid, fresh);
  return fresh;
}

function resetSession(jid) {
  sessions.set(jid, {
    state: 'MAIN_MENU',
    orderId: null,
    category: null,
    item: null,
    quantity: 1,
    unitPrice: 0,
    totalAmount: 0,
    paymentMethod: null,
    updatedAt: Date.now()
  });
}

function findItemByNumber(num) {
  for (const cat of catalog.categories) {
    const item = cat.items.find((i) => i.num === num);
    if (item) return { category: cat, item };
  }
  return null;
}

function findDirectMatch(text) {
  const lower = text.toLowerCase();
  for (const cat of catalog.categories) {
    for (const item of cat.items) {
      const words = item.name.toLowerCase().split(/[\s/()+-]+/).filter((w) => w.length >= 3);
      if (words.some((w) => lower.includes(w))) {
        return { type: 'item', category: cat, item };
      }
    }
  }
  for (const cat of catalog.categories) {
    if (cat.keywords.some((kw) => lower.includes(kw))) {
      return { type: 'category', category: cat };
    }
  }
  return null;
}

function getLiveStatusIcon(item) {
  const st = getItemStock(item);
  if (st <= 0) return '🔴';
  if (st <= 5) return '🟡';
  return '🟢';
}

function buildMainMenu(lang) {
  const isEn = lang === 'en';
  const lines = [
    isEn
      ? `Welcome to *${config.businessName}*! 🌟`
      : `Assalam-o-Alaikum! *${config.businessName}* mein khush amdeed. 🌟`,
    '',
    isEn
      ? 'Reply with a category *number* to order:'
      : 'Order karne ke liye category ka *number* reply karein:',
    ''
  ];
  for (const cat of catalog.categories) {
    lines.push(`*${cat.id}.* ${cat.emoji} *${cat.title}* (${cat.items.length})`);
  }
  lines.push(isEn ? '*8.* 🛍️ All Products & Prices (1–56)' : '*8.* 🛍️ Saare Products ki Complete List (1–56)');
  lines.push(isEn ? '*9.* 👨‍💼 Admin / Live Support' : '*9.* 👨‍💼 Admin / Live Support');
  lines.push(isEn ? '*10.* 🌐 Language: English / اردو' : '*10.* 🌐 Language: Urdu / English');
  lines.push('');
  lines.push(
    isEn
      ? '_Reply with a product number (1–56) directly or type *commands* for all options._'
      : '_Direct product number (1–56) ya *commands* likh kar saare options dekhein._'
  );
  return lines.join('\n');
}

function buildCategoryMenu(cat, lang) {
  const isEn = lang === 'en';
  const lines = [
    `${cat.emoji} *${cat.title}*`,
    '',
    isEn ? 'Reply with the product *number* to order:' : 'Order karne ke liye product ka *number* reply karein:',
    ''
  ];
  for (const item of cat.items) {
    const icon = getLiveStatusIcon(item);
    const st = getItemStock(item);
    lines.push(`${icon} *${item.num}.* ${item.name} — *${item.price}* _(Stock: ${st})_`);
  }
  lines.push('');
  lines.push('🟢 Available  |  🟡 Limited  |  🔴 Out of Stock');
  lines.push(isEn ? '_Type *menu* or *0* to go back._' : '_Main menu ke liye *menu* ya *0* likhein._');
  return lines.join('\n');
}

function buildFullProductList(lang) {
  const isEn = lang === 'en';
  const lines = [`🛍 *${config.businessName} — ${isEn ? 'All Products' : 'Saare Products'}*`, ''];
  for (const cat of catalog.categories) {
    lines.push(`${cat.emoji} *${cat.title}*`);
    for (const item of cat.items) {
      const icon = getLiveStatusIcon(item);
      lines.push(`${icon} *${item.num}.* ${item.name} — *${item.price}*`);
    }
    lines.push('');
  }
  lines.push(isEn ? '➡️ Reply with product *number (1–56)* to order or *menu*.' : '➡️ Order karne ke liye product ka *number (1–56)* reply karein ya *menu* likhein.');
  return lines.join('\n');
}

function buildStockList(lang) {
  const isEn = lang === 'en';
  const lines = [`🟢 *Available Stock — ${config.businessName}*`, ''];
  for (const cat of catalog.categories) {
    const avail = cat.items.filter((i) => getItemStock(i) > 0);
    if (!avail.length) continue;
    lines.push(`${cat.emoji} *${cat.title}*`);
    for (const item of avail) {
      const icon = getLiveStatusIcon(item);
      const st = getItemStock(item);
      lines.push(`${icon} *${item.num}.* ${item.name} — *${item.price}* _(Stock: ${st})_`);
    }
    lines.push('');
  }
  lines.push(isEn ? '➡️ Reply with product *number* to order (or *menu* / *all*).' : '➡️ Order karne ke liye product ka *number* reply karein (ya *menu* / *all* likhein).');
  return lines.join('\n');
}

function buildCommandsList(lang) {
  if (lang === 'en') {
    return [
      `📋 *${config.businessName} — Bot Commands*`,
      '',
      '🛒 *menu* — Open Shopping Main Menu',
      '🛍️ *all* — View All 56 Services & Prices',
      '🟢 *stock* — View In-Stock Products Only',
      '📦 *myorders* — View Your Order Numbers & Status',
      '🌐 *lang* — Switch Language (Urdu / English)',
      '🔢 *1 to 56* — Order Any Product Directly',
      '👨‍💼 *support* (or *9*) — Chat with Admin',
      '🔄 *0* — Cancel Order / Back to Main Menu'
    ].join('\n');
  }
  return [
    `📋 *${config.businessName} — Bot Commands*`,
    '',
    '🛒 *menu* — Shopping Main Menu & Categories',
    '🛍️ *all* — Saari 56 Services & Rates ki List',
    '🟢 *stock* — Sirf Available (In-Stock) Products',
    '📦 *myorders* — Apne Orders aur Order Numbers dekhein',
    '🌐 *lang* — Language Tabdeel Karein (Urdu / English)',
    '🔢 *1 se 56* — Direct kisi Product ko Order karne ke liye',
    '👨‍💼 *support* (ya *9*) — Admin se Live Baat karne ke liye',
    '🔄 *0* — Order Cancel / Main Menu par Wapas'
  ].join('\n');
}

function buildMyOrdersText(jid, lang) {
  const list = getCustomerOrders(jid);
  const isEn = lang === 'en';
  if (!list.length) {
    return [
      isEn ? '📦 *Your Orders*' : '📦 *Aap ke Orders*',
      '',
      isEn ? 'You have no orders yet.' : 'Abhi aap ka koi order record mein nahi hai.',
      isEn ? '🛒 Type *menu* or *all* to start shopping!' : '🛒 Shopping shuru karne ke liye *menu* ya *all* bhejein!'
    ].join('\n');
  }
  const lines = [isEn ? `📦 *Your Orders (${list.length})*` : `📦 *Aap ke Orders (${list.length})*`, ''];
  list.slice(0, 8).forEach((o) => {
    lines.push(`🆔 *Order #:* *${o.orderId || 'N/A'}*`);
    lines.push(`🛒 ${o.product} (x${o.qty})`);
    lines.push(`💰 ${o.amount} | 💳 ${o.method}`);
    lines.push(`📌 Status: *${o.status}* (${o.date})`);
    lines.push('━━━━━━━━━━━━');
  });
  lines.push(isEn ? '_Type *menu* to place a new order._' : '_Naya order karne ke liye *menu* bhejein._');
  return lines.join('\n');
}

function buildUnknownCommandReply(lang) {
  if (lang === 'en') {
    return [
      '🤔 Didn\'t understand that.',
      '',
      '🛒 For shopping send *menu*',
      '📦 For your orders send *myorders*',
      '📋 For all options send *commands*',
      '🌐 To switch language send *lang*'
    ].join('\n');
  }
  return [
    '🤔 Samajh nahi aaya.',
    '',
    '🛒 Shopping ke liye *menu* bhejein',
    '📦 Apne orders ke liye *myorders*',
    '📋 Saari options ke liye *commands*',
    '🌐 Language change ke liye *lang*'
  ].join('\n');
}

function buildLanguageMenu(lang) {
  return [
    '🌐 *Select Language / Zaban Chunein*',
    '',
    '*1.* 🇵🇰 Roman Urdu (اردو)',
    '*2.* 🇬🇧 English',
    '',
    lang === 'en' ? '_Current: English — Reply 1 or 2_' : '_Current: Roman Urdu — 1 ya 2 reply karein_'
  ].join('\n');
}

function buildPaymentMethodMenu(totalAmount, orderId, lang) {
  const isEn = lang === 'en';
  const lines = [
    '💳 *PAYMENT DETAILS*',
    `🆔 *Order #:* *${orderId}*`,
    '',
    isEn
      ? `To pay Rs. *${totalAmount}*, choose a payment method:`
      : `Rs. *${totalAmount}* ada karne ke liye, payment method chunein:`,
    ''
  ];
  for (const p of config.payments) {
    lines.push(`*${p.id}.* ${p.name}`);
  }
  lines.push('');
  lines.push(isEn ? '_Reply with number_' : '_Number reply karein_');
  return lines.join('\n');
}

function buildProductDetailCard(item, lang) {
  const isEn = lang === 'en';
  const st = getItemStock(item);
  const rules = (item.rules || []).join('\n');
  const priceLine = item.price === 'FREE' ? 'FREE' : `${item.price} ${isEn ? 'each' : 'fi adad'}`;
  const bulkLine = item.price === 'FREE'
    ? 'FREE'
    : (isEn ? `5+ units → Rs. ${item.bulkPriceNum} each` : `5+ adad → Rs. ${item.bulkPriceNum} fi adad`);

  return [
    `🛒 *${item.name}*`,
    '',
    rules,
    '',
    `💰 *${isEn ? 'Price' : 'Qeemat'}:* ${priceLine}`,
    `📦 *Bulk:* ${bulkLine}`,
    `📊 *Stock:* ${st}`,
    '',
    isEn ? 'How many do you need? *(enter a number)*' : 'Kitne chahiye? *(number likhein)*'
  ].join('\n');
}

function extractText(msg) {
  const m = msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

async function notifyAdmin(sock, text) {
  if (!config.adminJid || config.adminJid.includes('X')) return;
  try {
    await sock.sendMessage(config.adminJid, { text });
  } catch (err) {
    console.log('Admin alert note:', err.message);
  }
}

async function triggerSupplierSync(sock) {
  if (!config.supplierJid) return;
  try {
    await sock.sendMessage(config.supplierJid, { text: 'all' });
    console.log('🔄 Supplier bot se live stock/rates sync request bhej di hai...');
  } catch (err) {
    console.log('Supplier sync note:', err.message);
  }
}

async function promptQuantity(reply, session, found, lang) {
  const st = getItemStock(found.item);
  if (st <= 0) {
    await reply(
      lang === 'en'
        ? `🔴 *${found.item.name}* is currently Out of Stock. Type *support* to check restock or *stock* for available items.`
        : `🔴 *${found.item.name}* abhi Out of Stock hai (Stock: 0). Stock confirm karne ke liye *support* likhein ya *stock* se available items dekhein.`
    );
    return;
  }
  session.state = 'AWAITING_QUANTITY';
  session.category = found.category;
  session.item = found.item;
  await reply(buildProductDetailCard(found.item, lang));
}

async function handleAdminCommand(sock, rawText, reply) {
  const parts = rawText.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();

  if (cmd === '!stockhelp') {
    await reply(
      `🛠️ *Admin Commands*\n\n` +
      `• *!sync* — Supplier (+923141941969) se live stock & rates (+Rs.50) sync karein\n` +
      `• *!deliver <Order#> <details>* — Wait wale customer ko account deliver karein\n  _Misal:_ !deliver SDH-1001 email:pass\n` +
      `• *!setstock <no> <qty>* — Stock count set karein (Misal: !setstock 1 25)\n` +
      `• *!addstock <no> <acc1 | acc2>* — Auto-delivery accounts add karein\n` +
      `• *!pause* / *!resume* — Kisi chat par bot rokna/chalana`
    );
    return true;
  }

  if (cmd === '!sync') {
    await triggerSupplierSync(sock);
    await reply('🔄 Supplier bot (`+92 314 1941969`) ko `all` bhej diya hai—jaise hi reply aayega, stock aur rates (+Rs. 50) auto-update ho jayenge!');
    return true;
  }

  if (cmd === '!deliver') {
    const orderId = (parts[1] || '').toUpperCase();
    const details = rawText.replace(/^!deliver\s+\S+\s*/i, '').trim();
    if (!orderId || !details) {
      await reply('❌ Sahi tareeqa: *!deliver SDH-1001 <account details>*');
      return true;
    }
    const rec = updateOrderStatus(orderId, 'Delivered');
    if (!rec || !rec.jid) {
      await reply(`❌ Order *${orderId}* record mein nahi mila.`);
      return true;
    }
    const custLang = getUserLang(rec.jid);
    await sock.sendMessage(rec.jid, {
      text:
        `🎉 *Order Delivered! (${orderId})*\n\n` +
        `🛒 *${rec.product}* (x${rec.qty})\n` +
        `🔑 *Account / Delivery Details:*\n${details}\n\n` +
        (custLang === 'en'
          ? `Thank you for shopping with *${config.businessName}*! 🌟\n_Type *myorders* or *menu*._`
          : `Shukriya *${config.businessName}* se shopping karne ka! 🌟\n_Orders ke liye *myorders* ya shopping ke liye *menu* likhein._`)
    });
    await reply(`✅ Order *${orderId}* customer ko deliver kar diya gaya!`);
    return true;
  }

  if (cmd === '!setstock') {
    const itemNum = parseInt(parts[1], 10);
    const qty = parseInt(parts[2], 10);
    const found = findItemByNumber(itemNum);
    if (!found || Number.isNaN(qty) || qty < 0) {
      await reply('❌ Sahi tareeqa: *!setstock <product_no> <tadaad>* (Misal: !setstock 1 25)');
      return true;
    }
    setItemStock(itemNum, qty);
    await reply(`✅ *Stock Updated!*\n🛒 #${itemNum} ${found.item.name}\n📊 Naya Stock: *${qty}*`);
    return true;
  }

  if (cmd === '!addstock') {
    const itemNum = parseInt(parts[1], 10);
    const found = findItemByNumber(itemNum);
    const rest = rawText.replace(/^!addstock\s+\d+\s*/i, '').trim();
    if (!found || !rest) {
      await reply('❌ Sahi tareeqa: *!addstock <product_no> <account1 | account2>*');
      return true;
    }
    const itemsToAdd = rest.split('|').map((x) => x.trim()).filter(Boolean);
    const newTotal = addAccountStock(itemNum, itemsToAdd);
    await reply(`✅ *${itemsToAdd.length} Naya Stock Add Ho Gaya!*\n🛒 #${itemNum} ${found.item.name}\n📊 Total Stock: *${newTotal}*`);
    return true;
  }

  return false;
}

let botOnline = false;
let latestPairingCode = '';
let statusMessage = 'Starting Saqi Digital Hub Cloud Bot...';

const app = express();
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', online: botOnline });
});

app.get('/', (req, res) => {
  const refresh = botOnline ? '' : '<meta http-equiv="refresh" content="5">';
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  ${refresh}
  <title>${config.businessName} — Cloud Bot</title>
  <style>
    body{font-family:-apple-system,sans-serif;background:#0b141a;color:#e9edef;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;text-align:center}
    .card{background:#202c33;padding:28px;border-radius:16px;max-width:400px;width:100%;box-shadow:0 8px 24px rgba(0,0,0,.35)}
    .code{font-size:32px;font-weight:800;letter-spacing:4px;background:#005c4b;color:#fff;padding:14px;border-radius:12px;margin:16px 0}
    .ok{color:#25d366;font-weight:700;font-size:18px}
    p{color:#8696a0;font-size:14px;line-height:1.5}
  </style>
</head>
<body>
  <div class="card">
    <h2>🐺 ${config.businessName}</h2>
    ${botOnline
      ? '<p class="ok">✅ WhatsApp Bot Online (24/7 Cloud)</p><p>UptimeRobot ke liye <code>/health</code> active hai.</p>'
      : latestPairingCode
        ? `<p>Apne WhatsApp → Linked Devices → Link a Device → <b>Link with phone number instead</b> mein ye code dalein:</p><div class="code">${latestPairingCode}</div><p>Page khud refresh hota rahega...</p>`
        : `<p>${statusMessage}</p><p>Page 5 second mein refresh hoga...</p>`
    }
  </div>
</body>
</html>`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🌐 Web & Health server port ${PORT} par chal raha hai`));

async function startBot() {
  let state, saveCreds;
  if (process.env.MONGO_URI) {
    statusMessage = 'MongoDB Atlas se connect ho raha hai...';
    const mongoClient = new MongoClient(process.env.MONGO_URI);
    await mongoClient.connect();
    const db = mongoClient.db('saqi_digital_hub');
    const authCol = db.collection('whatsapp_auth');
    ({ state, saveCreds } = await useMongoDBAuthState(authCol));
    console.log('✅ MongoDB Auth State connected!');
  } else {
    ({ state, saveCreds } = await useMultiFileAuthState('auth_info'));
  }

  const { version } = await fetchLatestBaileysVersion();
  let pairNum = (process.env.PAIR_NUMBER || '').replace(/[^0-9]/g, '');

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    printQRInTerminal: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr && pairNum && !state.creds.registered) {
      try {
        const code = await sock.requestPairingCode(pairNum);
        latestPairingCode = code;
        console.log(`\n🔑 Aap ka WhatsApp Pairing Code: ${code}`);
        console.log('👉 WhatsApp → Linked Devices → Link a Device → Link with phone number instead par ye code dalein!\n');
        pairNum = '';
      } catch (e) {
        console.log('Pairing code error:', e?.message || e);
      }
    }
    if (connection === 'open') {
      botOnline = true;
      latestPairingCode = '';
      console.log(`✅ ${config.businessName} Cloud Bot online hai!`);
      if (syncIntervalHandle) clearInterval(syncIntervalHandle);
      setTimeout(() => triggerSupplierSync(sock), 5000);
      const mins = config.autoSyncMinutes || 30;
      syncIntervalHandle = setInterval(() => triggerSupplierSync(sock), mins * 60 * 1000);
    } else if (connection === 'close') {
      botOnline = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log('Connection band hui. Code:', code, lastDisconnect?.error?.message, 'Reconnect:', shouldReconnect);
      if (shouldReconnect) setTimeout(startBot, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;

        const rawText = extractText(msg);
        const lower = rawText.toLowerCase();
        const reply = (text) => sock.sendMessage(jid, { text }, { quoted: msg });

        // Handle messages coming FROM Supplier Bot (+92 314 1941969) — NEVER auto-reply to it!
        if (jid === config.supplierJid && !msg.key.fromMe) {
          const synced = syncFromSupplierText(rawText);
          if (synced > 0) {
            console.log(`✅ Supplier se ${synced} items ka stock & rates (+Rs.${config.marginRs}) sync ho gaye!`);
          } else if (/email|pass|login|delivered|account|key|code|http/i.test(rawText)) {
            const pending = getLatestPendingOrder();
            const hint = pending ? `\n👉 Customer ko bhejne ke liye likhein:\n*!deliver ${pending.orderId} ${rawText.replace(/\n/g, ' ')}*` : '';
            await notifyAdmin(sock, `📩 *Supplier Bot (+923141941969) ka Reply:*\n${rawText}${hint}`);
          }
          continue;
        }

        // Admin self or adminJid commands
        const isAdminSender = msg.key.fromMe || jid === config.adminJid;
        if (isAdminSender && rawText.startsWith('!')) {
          if (lower === '!pause') {
            pausedChats.add(jid);
            continue;
          }
          if (lower === '!resume') {
            pausedChats.delete(jid);
            continue;
          }
          const handled = await handleAdminCommand(sock, rawText, reply);
          if (handled) continue;
        }

        if (msg.key.fromMe) continue;

        if (pausedChats.has(jid)) {
          if (lower === 'menu') pausedChats.delete(jid);
          else continue;
        }

        const hasImage = Boolean(msg.message?.imageMessage || msg.message?.documentMessage);
        const session = getSession(jid);
        const lang = getUserLang(jid);
        const isEn = lang === 'en';
        const customerName = msg.pushName || 'Customer';
        const customerPhone = jid.split('@')[0];

        // Global shortcuts
        const resetKeys = ['0', 'menu', 'hi', 'hello', 'hey', 'salam', 'aoa', 'assalam', 'start'];
        if (resetKeys.includes(lower) || lower.startsWith('assalam')) {
          resetSession(jid);
          await reply(buildMainMenu(lang));
          continue;
        }

        if (['lang', 'language', 'zaban', 'urdu', 'english'].includes(lower)) {
          if (lower === 'urdu') {
            setUserLang(jid, 'ur');
            await reply(`✅ Language *Roman Urdu* par set ho gayi hai!\n\n${buildMainMenu('ur')}`);
            continue;
          }
          if (lower === 'english') {
            setUserLang(jid, 'en');
            await reply(`✅ Language switched to *English*!\n\n${buildMainMenu('en')}`);
            continue;
          }
          session.state = 'AWAITING_LANG';
          await reply(buildLanguageMenu(lang));
          continue;
        }

        if (session.state === 'AWAITING_LANG') {
          if (rawText === '1' || lower.includes('urdu')) {
            setUserLang(jid, 'ur');
            resetSession(jid);
            await reply(`✅ Language *Roman Urdu* par set ho gayi hai!\n\n${buildMainMenu('ur')}`);
            continue;
          }
          if (rawText === '2' || lower.includes('eng')) {
            setUserLang(jid, 'en');
            resetSession(jid);
            await reply(`✅ Language switched to *English*!\n\n${buildMainMenu('en')}`);
            continue;
          }
          await reply(buildLanguageMenu(lang));
          continue;
        }

        if (['all', 'all services', 'services', 'list', 'products', 'rates', 'price', 'prices'].includes(lower)) {
          session.state = 'MAIN_MENU';
          await reply(buildFullProductList(lang));
          continue;
        }

        if (['stock', 'available', 'in stock'].includes(lower)) {
          session.state = 'MAIN_MENU';
          await reply(buildStockList(lang));
          continue;
        }

        if (['myorders', 'my order', 'my orders', 'orders', 'order'].includes(lower)) {
          await reply(buildMyOrdersText(jid, lang));
          continue;
        }

        if (['commands', 'command', 'cmd', 'cmds', 'options'].includes(lower)) {
          await reply(buildCommandsList(lang));
          continue;
        }

        if (['support', 'admin', 'agent', 'help', 'owner'].includes(lower)) {
          pausedChats.add(jid);
          await reply(
            isEn
              ? `👨‍💼 Your request has been sent to *${config.businessName}* admin. Please type your question here.\n_Type *menu* to return to the bot._`
              : `👨‍💼 Aapki request *${config.businessName}* ke admin ko bhej di gayi hai. Apna sawal yahan likhein, team jald reply karegi.\n_Dobara bot menu ke liye *menu* likhein._`
          );
          await notifyAdmin(sock, `💬 *Live Support Request*\nCustomer: ${customerName} (+${customerPhone})\nMessage: ${rawText}`);
          continue;
        }

        // STEP 2: Quantity -> Generate Order Number & Summary
        if (session.state === 'AWAITING_QUANTITY' && session.item) {
          const qty = parseInt(rawText, 10);
          const availStock = getItemStock(session.item);
          if (Number.isNaN(qty) || qty < 1) {
            await reply(isEn ? 'Please enter a valid quantity (e.g. *1*, *2*, *3*) or *0* to cancel.' : 'Baraye meharbani sahi quantity likhein (maslan *1*, *2*, *3*) — ya cancel ke liye *0* likhein.');
            continue;
          }
          if (qty > availStock) {
            await reply(
              isEn
                ? `⚠️ Only *${availStock}* units in stock right now. Please enter between *1* and *${availStock}*.`
                : `⚠️ Maaf kijiye, is waqt sirf *${availStock}* adad stock mein available hain. Baraye meharbani *1* se *${availStock}* ke darmiyan number likhein.`
            );
            continue;
          }

          session.orderId = nextOrderNumber();
          session.quantity = qty;
          const unitRate = session.item.price === 'FREE'
            ? 0
            : (qty >= 5 ? session.item.bulkPriceNum : session.item.priceNum);
          session.unitPrice = unitRate;
          session.totalAmount = unitRate * qty;
          session.state = 'AWAITING_CONFIRM';

          const unitLabel = session.item.price === 'FREE'
            ? 'FREE'
            : `Rs. ${unitRate}${qty >= 5 ? ' _(Bulk Rate)_' : ''}`;
          const totalLabel = session.item.price === 'FREE' ? 'FREE' : `Rs. ${session.totalAmount}`;

          await reply(
            `🧾 *ORDER SUMMARY*\n` +
            `🆔 *Order #:* *${session.orderId}*\n` +
            `━━━━━━━━━━━━\n` +
            `🛒 *${session.item.name}*\n` +
            `🔢 ${isEn ? 'Quantity' : 'Tadaad'}: *${qty}*\n` +
            `💰 ${isEn ? 'Unit Price' : 'Fi adad'}: *${unitLabel}*\n` +
            `━━━━━━━━━━━━\n` +
            `💵 *Total: ${totalLabel}*\n\n` +
            (isEn ? 'Confirm order? *yes* or *no*' : 'Confirm karein? *yes* ya *no*')
          );
          continue;
        }

        // STEP 3: YES / NO
        if (session.state === 'AWAITING_CONFIRM' && session.item) {
          if (['1', 'yes', 'y', 'haan', 'han', 'ji', 'ok'].includes(lower)) {
            if (session.item.price === 'FREE') {
              const delivered = popStockItems(session.item.num, session.quantity);
              decrementItemStock(session.item.num, session.quantity);
              saveCustomerOrder(jid, {
                orderId: session.orderId,
                product: `#${session.item.num} ${session.item.name}`,
                qty: session.quantity,
                amount: 'FREE',
                method: 'Free',
                status: delivered ? 'Delivered' : 'Wait 2 mins (Processing)',
                date: new Date().toLocaleDateString()
              });
              await reply(
                `🎉 *Order Confirmed!*\n` +
                `🆔 *Order #:* *${session.orderId}*\n\n` +
                `🛒 *${session.item.name}* (x${session.quantity})\n` +
                (delivered ? `🔑 *Details:*\n${delivered.join('\n')}` : `⏳ ${isEn ? 'Please wait 2 minutes, your order is being processed.' : 'Please 2 minute wait karein, aapka order process ho raha hai.'}`)
              );
              await notifyAdmin(sock, `📦 *Free Order (${session.orderId})*\nCustomer: ${customerName} (+${customerPhone})\nProduct: ${session.item.name} x${session.quantity}`);
              resetSession(jid);
              continue;
            }
            session.state = 'AWAITING_PAYMENT_METHOD';
            await reply(buildPaymentMethodMenu(session.totalAmount, session.orderId, lang));
            continue;
          }

          if (['2', 'no', 'n', 'nahi', 'cancel'].includes(lower)) {
            const oid = session.orderId;
            resetSession(jid);
            await reply(`❌ ${isEn ? `Order *${oid}* cancelled.` : `Order *${oid}* cancel kar diya gaya hai.`}\n\n${buildMainMenu(lang)}`);
            continue;
          }

          await reply(isEn ? 'Please reply with *yes* or *no*.' : 'Baraye meharbani *yes* ya *no* reply karein.');
          continue;
        }

        // STEP 4: Payment Method Select
        if (session.state === 'AWAITING_PAYMENT_METHOD' && session.item) {
          const method = config.payments.find(
            (p) => p.id === rawText || p.name.toLowerCase().includes(lower)
          );
          if (!method) {
            await reply(buildPaymentMethodMenu(session.totalAmount, session.orderId, lang));
            continue;
          }
          session.paymentMethod = method;
          session.state = 'AWAITING_SCREENSHOT';

          await reply(
            `🆔 *Order #:* *${session.orderId}*\n\n` +
            `${method.message}\n\n` +
            `💰 *Total Amount:* *Rs. ${session.totalAmount}*\n` +
            (isEn ? '📸 Send payment *Screenshot* in this chat.' : '📸 Payment karne ke baad *Screenshot* isi chat mein send karein.')
          );
          continue;
        }

        // STEP 5: Screenshot
        if (session.state === 'AWAITING_SCREENSHOT' && session.item) {
          if (!hasImage) {
            await reply(
              isEn
                ? `📸 Please send the payment *Screenshot* for Order *${session.orderId}* (Rs. ${session.totalAmount} via ${session.paymentMethod.name}).`
                : `📸 Baraye meharbani pehle Order *${session.orderId}* (Rs. ${session.totalAmount}) ki payment ka *Screenshot* send karein (${session.paymentMethod.name}).\n_Cancel ke liye *0* likhein._`
            );
            continue;
          }
          session.state = 'AWAITING_AMOUNT';
          await reply(
            `✅ *${isEn ? 'Screenshot Received!' : 'Screenshot mil gaya hai!'}* (Order *${session.orderId}*)\n\n` +
            (isEn
              ? `Now enter the exact *amount (Rs.)* you sent (e.g. *${session.totalAmount}*):`
              : `Ab batayein aap ne *kitne paise (Rs.)* send kiye hain?\nSirf number likh kar send karein (maslan: *${session.totalAmount}*):`)
          );
          continue;
        }

        // STEP 6 & 7: Amount Verify -> Wait 2 mins (or Auto-Deliver from stock.json)
        if (session.state === 'AWAITING_AMOUNT' && session.item) {
          const cleanedNum = rawText.replace(/[^0-9.]/g, '');
          const paidAmount = parseFloat(cleanedNum);

          if (Number.isNaN(paidAmount) || paidAmount <= 0) {
            await reply(isEn ? `Please enter the amount sent (e.g. *${session.totalAmount}*).` : `Baraye meharbani sirf bheji hui raqam likhein (maslan: *${session.totalAmount}*).`);
            continue;
          }

          if (paidAmount < session.totalAmount) {
            const diff = session.totalAmount - paidAmount;
            await reply(
              `❌ *Verification Failed* (Order *${session.orderId}*)\n\n` +
              `• *Required:* Rs. ${session.totalAmount}\n` +
              `• *Entered:* Rs. ${paidAmount}\n` +
              `• *Remaining:* Rs. ${diff}\n\n` +
              (isEn ? 'Please enter the full amount or contact *support*.' : 'Baraye meharbani sahi amount dobara likhein ya Admin (*support*) se rabta karein.')
            );
            continue;
          }

          const delivered = config.autoDeliverOnAmountMatch
            ? popStockItems(session.item.num, session.quantity)
            : null;
          const remainingStock = decrementItemStock(session.item.num, session.quantity);

          saveCustomerOrder(jid, {
            orderId: session.orderId,
            product: `#${session.item.num} ${session.item.name}`,
            qty: session.quantity,
            amount: `Rs. ${paidAmount}`,
            method: session.paymentMethod.name,
            status: delivered ? 'Auto-Delivered' : 'Wait 2 mins (Processing)',
            date: new Date().toLocaleDateString()
          });

          if (delivered) {
            await reply(
              `✅ *Payment Verified! (Rs. ${paidAmount})*\n` +
              `🆔 *Order #:* *${session.orderId}*\n\n` +
              `🎉 *${isEn ? 'Product Delivered:' : 'Aap ka Product Deliver Ho Gaya Hai:'}*\n` +
              `🛒 *${session.item.name}* (x${session.quantity})\n` +
              `💳 *Method:* ${session.paymentMethod.name}\n\n` +
              `🔑 *Account / Delivery Details:*\n${delivered.join('\n')}\n\n` +
              (isEn ? `Thank you for shopping with *${config.businessName}*! 🌟\n_Type *myorders* or *menu*._` : `Shukriya *${config.businessName}* se shopping karne ka! 🌟\n_Orders ke liye *myorders* ya shopping ke liye *menu* likhein._`)
            );
          } else {
            await reply(
              `✅ *Payment Verified! (Rs. ${paidAmount})*\n` +
              `🆔 *Order #:* *${session.orderId}*\n\n` +
              `🛒 *${session.item.name}* (x${session.quantity})\n` +
              `💳 *Method:* ${session.paymentMethod.name}\n\n` +
              (isEn
                ? `⏳ *Please wait 2 minutes!* Your order *${session.orderId}* is verified and being processed. You will receive your account details here shortly.\n_Type *myorders* or *menu*._`
                : `⏳ *Please 2 minute wait karein!* Aapka order *${session.orderId}* verify ho gaya hai aur process ho raha hai — jald hi account details isi chat mein mil jayengi.\n_Orders ke liye *myorders* ya shopping ke liye *menu* likhein._`)
            );
          }

          console.log(`🔔 VERIFIED ORDER ${session.orderId} | Customer: ${customerName} (+${customerPhone}) | ${session.item.name} x${session.quantity} | Rs.${paidAmount}`);

          await notifyAdmin(
            sock,
            `🔔 *VERIFIED ORDER ${session.orderId}*\n` +
            `👤 Customer: ${customerName} (+${customerPhone})\n` +
            `🛒 Product: #${session.item.num} ${session.item.name} x${session.quantity}\n` +
            `💳 Method: ${session.paymentMethod.name} (Rs. ${paidAmount})\n` +
            `📊 Remaining Stock: ${remainingStock}\n\n` +
            (delivered
              ? `✅ Auto-Delivered from stock.json`
              : `👉 Supplier (+923141941969) ko payment bhej kar delivery ke liye likhein:\n*!deliver ${session.orderId} <account details>*`)
          );

          resetSession(jid);
          continue;
        }

        // STEP 1: Category / Product selection
        const num = parseInt(rawText, 10);

        if (session.state === 'CATEGORY_MENU' && !Number.isNaN(num)) {
          const found = findItemByNumber(num);
          if (found) {
            await promptQuantity(reply, session, found, lang);
            continue;
          }
        }

        if (rawText === '8') {
          await reply(buildFullProductList(lang));
          continue;
        }
        if (rawText === '9') {
          pausedChats.add(jid);
          await reply(isEn ? '👨‍💼 *Live Support:* Type your question here, admin will reply shortly.\n_Type *menu* to return._' : '👨‍💼 *Live Support:* Apna sawal yahan likhein, admin jald reply karega.\n_Bot menu ke liye *menu* likhein._');
          await notifyAdmin(sock, `💬 *Live Support Request*\nCustomer: ${customerName} (+${customerPhone})`);
          continue;
        }
        if (rawText === '10') {
          session.state = 'AWAITING_LANG';
          await reply(buildLanguageMenu(lang));
          continue;
        }

        const catMatch = catalog.categories.find((c) => c.id === rawText);
        if (catMatch && session.state === 'MAIN_MENU') {
          session.state = 'CATEGORY_MENU';
          session.category = catMatch;
          await reply(buildCategoryMenu(catMatch, lang));
          continue;
        }

        if (!Number.isNaN(num) && num >= 1 && num <= 56) {
          const found = findItemByNumber(num);
          if (found) {
            await promptQuantity(reply, session, found, lang);
            continue;
          }
        }

        const direct = findDirectMatch(rawText);
        if (direct && direct.type === 'item') {
          await promptQuantity(reply, session, direct, lang);
          continue;
        }
        if (direct && direct.type === 'category') {
          session.state = 'CATEGORY_MENU';
          session.category = direct.category;
          await reply(buildCategoryMenu(direct.category, lang));
          continue;
        }

        await reply(buildUnknownCommandReply(lang));
      } catch (err) {
        console.error('Message error:', err);
      }
    }
  });
}

startBot();
