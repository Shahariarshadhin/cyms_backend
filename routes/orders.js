const express = require("express");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const PDFDocument = require("pdfkit");
const Order = require("../models/Order");
const Product = require("../models/Product");
const { InventoryItem, InventoryMovement } = require("../models/InventoryItem");
const Delivery = require("../models/Delivery");
const { protect } = require("../middleware/auth");
const { generateOrderNumber } = require("../utils/ids");

const router = express.Router();
router.use(protect);

// Path to the logo used as the faint centered background watermark on
// invoices. Lives at public/assets/Cozy-Yards.png in this project.
const LOGO_PATH = path.join(__dirname, "../public/assets/Cozy-Yards.png");

// Bengali font (covers Bengali + Latin). Download "Hind Siliguri" from
// Google Fonts and put these two files in backend/public/fonts/
const FONT_DIR = path.join(__dirname, "../public/fonts");
const findFont = (re) => {
  try {
    const f = fs.readdirSync(FONT_DIR).find((n) => re.test(n));
    return f ? path.join(FONT_DIR, f) : null;
  } catch {
    return null; // folder doesn't exist
  }
};
const BN_REG = findFont(/regular\.(ttf|otf)$/i);
const BN_BOLD = findFont(/bold\.(ttf|otf)$/i) || BN_REG;
const BN_FONTS_READY = !!(BN_REG && BN_BOLD);
if (!BN_FONTS_READY) {
  console.warn(
    `[invoice] Bangla fonts not found in ${FONT_DIR} - Bangla text will not render.`,
  );
}

const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const toBnDigits = (s) => String(s).replace(/\d/g, (d) => BN_DIGITS[d]);
const hasBengali = (s) => /[\u0980-\u09FF]/.test(s);

// Note formatting: text wrapped in **double stars** is printed bold + green,
// and these phrases are highlighted automatically even without the stars.
const AUTO_HIGHLIGHT =
  /(free\s+delivery|free\s+shipping|ফ্রি\s+ডেলিভারি|ফ্রি\s+শিপিং)/gi;
function parseNote(text) {
  const segs = [];
  text.split(/\*\*([^*]+)\*\*/).forEach((part, i) => {
    if (!part) return;
    if (i % 2 === 1) {
      segs.push({ text: part, bold: true });
      return;
    }
    part.split(AUTO_HIGHLIGHT).forEach((p, j) => {
      if (p) segs.push({ text: p, bold: j % 2 === 1 });
    });
  });
  return segs;
}

const INVOICE_LABELS = {
  en: {
    invoice: "INVOICE",
    invoiceTo: "INVOICE TO",
    phone: "P :",
    email: "E :",
    address: "A :",
    invoiceNo: "Invoice No :",
    date: "Date :",
    coupon: "Coupon Code :",
    sl: "SL",
    item: "ITEM DESCRIPTION",
    price: "PRICE",
    qty: "QTY",
    total: "TOTAL",
    subTotal: "Sub Total",
    discount: "Discount",
    delivery: "Delivery",
    grandTotal: "Grand Total",
    note: "NOTE",
    thanks: "Thank you for shopping with Cozy Yards!",
    touch: "Get in Touch",
  },
  bn: {
    invoice: "ইনভয়েস",
    invoiceTo: "গ্রাহকের তথ্য",
    phone: "ফোন :",
    email: "ইমেইল :",
    address: "ঠিকানা :",
    invoiceNo: "ইনভয়েস নং :",
    date: "তারিখ :",
    coupon: "কুপন কোড :",
    sl: "ক্র.",
    item: "পণ্যের বিবরণ",
    price: "মূল্য",
    qty: "পরিমাণ",
    total: "মোট",
    subTotal: "সাব টোটাল",
    discount: "ছাড়",
    delivery: "ডেলিভারি",
    grandTotal: "সর্বমোট",
    note: "নোট",
    thanks: "কোজি ইয়ার্ডস থেকে কেনাকাটার জন্য ধন্যবাদ!",
    touch: "যোগাযোগ করুন",
  },
};

function computePaymentStatus(total, paid) {
  if (paid <= 0) return "UNPAID";
  if (paid >= total) return "PAID";
  return "PARTIAL";
}

function money(n, lang = "en") {
  const s = Number(n || 0).toLocaleString("en-BD", {
    maximumFractionDigits: 2,
  });
  return lang === "bn" ? `৳${toBnDigits(s)}` : `Tk ${s}`;
}

async function releaseOrderStock(order, note) {
  const invIds = order.items.map((i) => i.inventoryItem).filter(Boolean);
  if (!invIds.length) return;

  const units = await InventoryItem.find({
    _id: { $in: invIds },
    order: order._id,
    status: { $in: ["RESERVED", "SOLD"] },
  });
  if (!units.length) return;

  await InventoryItem.updateMany(
    { _id: { $in: units.map((u) => u._id) } },
    { $set: { status: "IN_STOCK", order: null, soldDate: null } },
  );

  await InventoryMovement.insertMany(
    units.map((u) => ({
      inventoryItem: u._id,
      product: u.product,
      type: "RETURN",
      quantity: 1,
      referenceType: "Order",
      referenceId: order._id,
      notes: note,
    })),
  );

  const productIds = [...new Set(units.map((u) => String(u.product)))];
  for (const pid of productIds) {
    const count = await InventoryItem.countDocuments({
      product: pid,
      status: "IN_STOCK",
    });
    await Product.findByIdAndUpdate(pid, { quantity: count });
  }
}

// Draws the company logo, faint and centered, behind everything else on the
// current page. Call this right after creating the doc and again after every
// doc.addPage() so multi-page invoices stay watermarked throughout.
function drawWatermark(doc) {
  const { width, height } = doc.page;
  const wmWidth = 260;
  doc.save();
  try {
    doc.opacity(0.06);
    doc.image(LOGO_PATH, (width - wmWidth) / 2, (height - wmWidth) / 2, {
      width: wmWidth,
    });
  } catch (err) {
    // Logo file missing or unreadable — skip the watermark rather than
    // failing the whole invoice.
    console.warn("Invoice watermark skipped:", err.message);
  } finally {
    // Always restore, whether the image drew successfully or threw —
    // otherwise a missing/bad image file leaves the rest of the PDF
    // stuck at 6% opacity.
    doc.restore();
  }
}

// Runs `fn` with fill/stroke opacity set to `alpha`, always resetting
// afterwards (even if `fn` throws) so one bad draw call can't leave the
// rest of the page faded — same pattern that fixed the watermark bug.
function withAlpha(doc, alpha, fn) {
  doc.save();
  try {
    doc.fillOpacity(alpha).strokeOpacity(alpha);
    fn();
  } finally {
    doc.restore();
  }
}

// A white rounded card with a soft drop shadow behind it — the base unit
// the invoice's "panels" (info block, totals block) are built from.
function drawCard(doc, x, y, w, h, radius = 10) {
  withAlpha(doc, 0.08, () => {
    doc.roundedRect(x + 3, y + 4, w, h, radius).fill("#000000");
  });
  doc.roundedRect(x, y, w, h, radius).fill("#ffffff");
  doc
    .roundedRect(x, y, w, h, radius)
    .lineWidth(0.75)
    .strokeColor("#e2e8f0")
    .stroke();
}

// Draws a simple monoline social icon (facebook/instagram/youtube) in a
// size x size box at (x, y), stroked/filled in `color`. Pure vector so it
// needs no image asset or icon-font package.
function drawSocialIcon(doc, type, x, y, size, color) {
  const r = size / 2;
  const cx = x + r;
  const cy = y + r;
  doc.lineWidth(1.2).strokeColor(color);
  if (type === "facebook") {
    doc.circle(cx, cy, r).stroke();
    doc.font("Helvetica-Bold").fontSize(size * 0.6);
    const tw = doc.widthOfString("f");
    const th = doc.currentLineHeight();
    doc
      .fillColor(color)
      .text("f", cx - tw / 2, cy - th / 2, { lineBreak: false });
  } else if (type === "instagram") {
    const rr = size * 0.28;
    doc.roundedRect(x, y, size, size, rr).stroke();
    doc.circle(cx, cy, size * 0.24).stroke();
    doc.circle(x + size * 0.78, y + size * 0.22, size * 0.06).fill(color);
  } else if (type === "youtube") {
    const rr = size * 0.28;
    doc.roundedRect(x, y, size, size, rr).stroke();
    const tw = size * 0.34;
    const th = size * 0.36;
    const tx = cx - tw * 0.35;
    const ty = cy - th / 2;
    doc
      .moveTo(tx, ty)
      .lineTo(tx, ty + th)
      .lineTo(tx + tw, ty + th / 2)
      .closePath()
      .fill(color);
  }
}

router.get("/", async (req, res, next) => {
  try {
    const {
      search,
      status,
      paymentStatus,
      deliveryStatus,
      page = 1,
      limit = 50,
    } = req.query;
    const q = {};
    if (status) q.status = status;
    if (paymentStatus) q.paymentStatus = paymentStatus;
    if (deliveryStatus) q.deliveryStatus = deliveryStatus;
    if (search) q.orderNumber = new RegExp(search, "i");

    const orders = await Order.find(q)
      .populate("customer", "name phone address")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));
    const total = await Order.countDocuments(q);
    res.json({
      orders,
      total,
      page: Number(page),
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    next(err);
  }
});

router.get("/recent", async (req, res, next) => {
  try {
    const orders = await Order.find()
      .populate("customer", "name")
      .sort({ createdAt: -1 })
      .limit(10);
    res.json(orders);
  } catch (err) {
    next(err);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate("customer")
      .populate("items.product", "modelName watchName image sku")
      .populate("items.inventoryItem", "inventoryCode");
    if (!order) return res.status(404).json({ message: "Order not found" });
    const delivery = await Delivery.findOne({ order: order._id });
    res.json({ order, delivery });
  } catch (err) {
    next(err);
  }
});

// Invoice PDF for an order, downloadable/sendable to the customer.
// Query params:
//   showCoupon=true  -> show the customer's customerCode as "Coupon Code"
//   lang=bn|en       -> invoice language (default en)
//   note=...         -> optional free-text note printed on the invoice
router.get("/:id/invoice", async (req, res, next) => {
  try {
    const includeCoupon = req.query.showCoupon === "true";
    const lang = req.query.lang === "bn" ? "bn" : "en";
    const L = INVOICE_LABELS[lang];
    const note = (req.query.note || "").toString().trim().slice(0, 500);

    const order = await Order.findById(req.params.id)
      .populate("customer")
      .populate("items.product", "modelName watchName sku")
      .populate("items.inventoryItem", "inventoryCode");
    if (!order) return res.status(404).json({ message: "Order not found" });

    // The note on the invoice = the note saved on the order itself (order
    // form) plus the optional extra note typed when downloading.
    const noteText = [order.notes, note]
      .map((x) => (x || "").toString().trim())
      .filter(Boolean)
      .join("\n\n")
      // Emoji / pictographs aren't in either font and print as garbage
      .replace(
        /[\u{1F000}-\u{1FFFF}\u{2190}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{E0000}-\u{E007F}]/gu,
        "",
      )
      .replace(/[ \t]+\n/g, "\n")
      .trim();

    const needsBengali = lang === "bn" || hasBengali(noteText);
    if (needsBengali && !BN_FONTS_READY) {
      return res.status(500).json({
        message: `Bangla font missing. Put HindSiliguri-Regular.ttf and HindSiliguri-Bold.ttf in ${FONT_DIR}`,
      });
    }

    const c = order.customer || {};

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="invoice-${order.orderNumber}.pdf"`,
    );

    const doc = new PDFDocument({ size: "A4", margin: 0 });
    if (BN_FONTS_READY) {
      doc.registerFont("Bn", BN_REG);
      doc.registerFont("Bn-Bold", BN_BOLD);
    }
    doc.pipe(res);

    const PAGE_W = doc.page.width;
    const PAGE_H = doc.page.height;
    const BRAND = "#197640"; // Cozy Yards green — swap this one value to re-theme the whole invoice
    const BRAND_DARK = "#0f4d29";
    const BRAND_LIGHT = "#e8f5ec";
    const INK = "#0f172a";
    const MUTED = "#64748b";
    const LINE = "#e2e8f0";
    const CX = 40; // left/right content margin
    const CW = PAGE_W - CX * 2;

    // Picks Hind Siliguri for any text containing Bengali characters,
    // otherwise keeps the original Helvetica look.
    const pickFont = (s, bold) =>
      hasBengali(s) && BN_FONTS_READY
        ? bold
          ? "Bn-Bold"
          : "Bn"
        : bold
          ? "Helvetica-Bold"
          : "Helvetica";

    // Letter-spacing breaks Bengali shaping, so only use it for Latin text.
    const spacing = (s, v) => (hasBengali(s) ? 0 : v);

    // Draw text with automatic font selection.
    const T = (text, x, y, o = {}) => {
      const { bold = false, size = 9, color = INK, ...opts } = o;
      const s = String(text ?? "");
      doc.font(pickFont(s, bold)).fontSize(size).fillColor(color);
      doc.text(s, x, y, opts);
    };

    const digits = (s) => (lang === "bn" ? toBnDigits(s) : String(s));
    const m = (n) => money(n, lang);
    const fmtDate = (d) =>
      new Date(d).toLocaleDateString(lang === "bn" ? "bn-BD" : undefined);

    // Background watermark, drawn first so everything else sits on top.
    drawWatermark(doc);

    // ---- Header: diagonal brand banner with translucent circle accents ----
    const bandPts = [
      [0, 0],
      [370, 0],
      [270, 150],
      [0, 150],
    ];
    doc.save();
    doc.polygon(...bandPts).fill(BRAND);
    doc.restore();
    doc.save();
    doc.polygon(...bandPts).clip();
    withAlpha(doc, 0.08, () => {
      doc.circle(330, 10, 75).fill("#ffffff");
      doc.circle(90, 145, 45).fill("#ffffff");
    });
    doc.restore();

    T(L.invoice, CX, lang === "bn" ? 48 : 55, {
      bold: true,
      size: 30,
      color: "#ffffff",
    });
    doc.rect(CX + 2, 96, 46, 3).fill("#ffffff");

    // ---- Logo + tagline, top right ----
    const LOGO_W = 100;
    try {
      doc.image(LOGO_PATH, PAGE_W - CX - LOGO_W, 28, { width: LOGO_W });
    } catch (err) {
      // Logo file missing — fall back to plain text so the invoice still
      // renders instead of throwing.
      doc
        .fillColor(BRAND)
        .font("Helvetica-Bold")
        .fontSize(16)
        .text("COZY YARDS", PAGE_W - CX - 200, 40, {
          width: 200,
          align: "right",
        });
    }
    // Tagline as a small rounded chip right under the logo.
    const tagline = "QUALITY AT YOUR DOORSTEP";
    doc.font("Helvetica-Bold").fontSize(7.5);
    const tagTextW = doc.widthOfString(tagline, { characterSpacing: 1 });
    const dotR = 2.5;
    const padX = 12;
    const gap = 6;
    const tagW = padX * 2 + dotR * 2 + gap + tagTextW;
    const tagX = PAGE_W - CX - tagW;
    const tagY = 102;
    doc.roundedRect(tagX, tagY, tagW, 18, 9).fill(BRAND_LIGHT);
    doc.circle(tagX + padX + dotR, tagY + 9, dotR).fill(BRAND);
    doc
      .fillColor(BRAND_DARK)
      .text(tagline, tagX + padX + dotR * 2 + gap, tagY + 5, {
        characterSpacing: 1,
      });

    // ---- Invoice To / Invoice No & Date — one shadowed info card ----
    const billLines = [
      c.phone && `${L.phone} ${c.phone}`,
      c.email && `${L.email} ${c.email}`,
      (c.address || c.district || c.city) &&
        `${L.address} ${[c.address, c.district, c.city].filter(Boolean).join(", ")}`,
    ].filter(Boolean);
    const infoRowCount = 2 + (includeCoupon ? 1 : 0);
    const leftBlockH = 16 + 16 + billLines.length * 13;
    const rightBlockH = infoRowCount * 15;
    const panelTop = 175;
    const panelH = Math.max(leftBlockH, rightBlockH) + 40;

    drawCard(doc, CX, panelTop, CW, panelH, 10);
    doc.rect(CX, panelTop, 4, panelH).fill(BRAND);

    let y = panelTop + 20;
    T(L.invoiceTo, CX + 22, y, {
      bold: true,
      size: 10.5,
      characterSpacing: spacing(L.invoiceTo, 0.5),
    });
    y += 16;
    T(c.name || "-", CX + 22, y, { bold: true, size: 12 });
    y += 16;
    billLines.forEach((line) => {
      T(line, CX + 22, y, { size: 9, color: MUTED, width: 260 });
      y += 13;
    });

    const RX = PAGE_W - CX - 220;
    let ry = panelTop + 20;
    const infoRow = (label, value) => {
      T(label, RX, ry, { size: 9, color: MUTED });
      T(value, RX + 75, ry, {
        bold: true,
        size: 9,
        width: 145,
        align: "right",
      });
      ry += 15;
    };
    infoRow(L.invoiceNo, digits(order.orderNumber));
    infoRow(L.date, fmtDate(order.orderDate || order.createdAt));
    if (includeCoupon) {
      infoRow(L.coupon, c.customerCode || "-");
    }

    y = panelTop + panelH + 25;

    // ---- Items table: flat brand header + zebra-striped rows ----
    const cols = {
      sl: CX,
      item: CX + 45,
      price: CX + CW - 190,
      qty: CX + CW - 110,
      total: CX + CW - 70,
    };
    doc.rect(CX, y, CW, 28).fill(BRAND);
    const hdr = { bold: true, size: 8.5, color: "#ffffff" };
    T(L.sl, cols.sl + 12, y + 10, hdr);
    T(L.item, cols.item, y + 10, {
      ...hdr,
      characterSpacing: spacing(L.item, 0.3),
    });
    T(L.price, cols.price, y + 10, { ...hdr, width: 60, align: "right" });
    T(L.qty, cols.qty, y + 10, { ...hdr, width: 30, align: "right" });
    T(L.total, cols.total, y + 10, {
      ...hdr,
      width: CX + CW - cols.total - 12,
      align: "right",
    });
    y += 28;

    // Each order item is one physical unit (quantity always 1 on the
    // record) — group by product + unit price so the invoice reads
    // naturally when someone bought more than one of the same watch.
    const grouped = new Map();
    for (const it of order.items) {
      const key = `${it.productName}__${it.unitPrice}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          name: it.productName,
          unitPrice: it.unitPrice,
          qty: 0,
        });
      }
      grouped.get(key).qty += it.quantity || 1;
    }

    let sl = 1;
    const rowH = 28;
    for (const { name, unitPrice, qty } of grouped.values()) {
      if (y + rowH > 660) {
        doc.addPage();
        drawWatermark(doc);
        y = 50;
      }
      if (sl % 2 === 0) {
        doc.rect(CX, y, CW, rowH).fill(BRAND_LIGHT);
      }
      T(digits(String(sl).padStart(2, "0")), cols.sl + 12, y + 10);
      T(name, cols.item, y + 10, { width: cols.price - cols.item - 10 });
      T(m(unitPrice), cols.price, y + 10, { width: 60, align: "right" });
      T(digits(qty), cols.qty, y + 10, { width: 30, align: "right" });
      T(m(unitPrice * qty), cols.total, y + 10, {
        width: CX + CW - cols.total - 12,
        align: "right",
      });
      doc
        .moveTo(CX, y + rowH)
        .lineTo(CX + CW, y + rowH)
        .lineWidth(0.5)
        .strokeColor(LINE)
        .stroke();
      y += rowH;
      sl++;
    }

    // ---- Totals: shadowed card + colored callout bar for the grand total ----
    y += 22;
    const cardW = 250;
    const cardX = CX + CW - cardW;
    const rowsH = 3 * 18;
    const cardH = rowsH + 24;
    drawCard(doc, cardX, y, cardW, cardH, 10);

    let ty = y + 16;
    const labelX = cardX + 20;
    const valueW = cardW - 40;
    const totalRow = (label, value) => {
      T(label, labelX, ty, { size: 9.5, color: MUTED });
      T(value, labelX, ty, {
        bold: true,
        size: 9.5,
        width: valueW,
        align: "right",
      });
      ty += 18;
    };
    totalRow(L.subTotal, m(order.subtotal));
    totalRow(L.discount, `- ${m(order.discount)}`);
    totalRow(L.delivery, `+ ${m(order.deliveryCharge)}`);

    const barY = y + cardH + 10;
    doc.roundedRect(cardX, barY, cardW, 34, 10).fill(BRAND);
    T(L.grandTotal, labelX, barY + 10, {
      bold: true,
      size: 12,
      color: "#ffffff",
    });
    T(m(order.totalAmount), labelX, barY + 10, {
      bold: true,
      size: 13,
      color: "#ffffff",
      width: valueW,
      align: "right",
    });

    // ---- Note: soft speech bubble left of the totals (no heading) ----
    if (noteText) {
      const bx = CX;
      const bw = cardX - CX - 28;
      const bTop = y;
      const padX = 22;
      const textW = bw - padX * 2;
      const maxH = Math.max(80, PAGE_H - 185 - bTop); // keep clear of footer

      const segs = parseNote(noteText);
      const plain = segs.map((sg) => sg.text).join("");
      // measure with the bold font when any bold is used (it's slightly wider)
      doc
        .font(
          pickFont(
            plain,
            segs.some((sg) => sg.bold),
          ),
        )
        .fontSize(9.5);
      const textH = doc.heightOfString(plain, { width: textW, lineGap: 2 });
      const bh = Math.min(maxH, textH + 26 + 20);

      // soft shadow + bubble body
      withAlpha(doc, 0.06, () => {
        doc.roundedRect(bx + 3, bTop + 4, bw, bh, 16).fill("#000000");
      });
      doc.roundedRect(bx, bTop, bw, bh, 16).fill(BRAND_LIGHT);

      // speech-bubble tail, bottom-left
      doc
        .polygon(
          [bx + 26, bTop + bh - 0.5],
          [bx + 48, bTop + bh - 0.5],
          [bx + 20, bTop + bh + 14],
        )
        .fill(BRAND_LIGHT);

      // dashed inner outline
      doc.save();
      doc
        .roundedRect(bx + 6, bTop + 6, bw - 12, bh - 12, 12)
        .lineWidth(0.8)
        .dash(3, { space: 3 })
        .strokeColor(BRAND)
        .strokeOpacity(0.35)
        .stroke();
      doc.restore();

      // big faded opening quote mark
      withAlpha(doc, 0.22, () => {
        doc
          .font("Helvetica-Bold")
          .fontSize(54)
          .fillColor(BRAND)
          .text("\u201C", bx + 14, bTop - 2, { lineBreak: false });
      });

      // inline rich text: normal segments in dark green, highlights bold green
      doc.save();
      doc.rect(bx, bTop, bw, bh).clip(); // never spill outside the bubble
      segs.forEach((sg, i) => {
        const last = i === segs.length - 1;
        doc
          .font(pickFont(sg.text, sg.bold))
          .fontSize(sg.bold ? 10 : 9.5)
          .fillColor(sg.bold ? BRAND : BRAND_DARK);
        if (i === 0) {
          doc.text(sg.text, bx + padX, bTop + 26, {
            width: textW,
            lineGap: 2,
            continued: !last,
          });
        } else {
          doc.text(sg.text, { continued: !last, lineGap: 2 });
        }
      });
      doc.restore();
    }

    // ---- Footer: diagonal brand banner with circle accents + accent strip ----
    T(L.thanks, CX, PAGE_H - 165, {
      size: 9,
      color: MUTED,
      width: CW - 260,
      oblique: true,
    });

    const footerH = 155;
    const footPts = [
      [PAGE_W, PAGE_H],
      [PAGE_W - 350, PAGE_H],
      [PAGE_W - 250, PAGE_H - footerH],
      [PAGE_W, PAGE_H - footerH],
    ];
    doc.save();
    doc.polygon(...footPts).fill(BRAND);
    doc.restore();
    doc.save();
    doc.polygon(...footPts).clip();
    withAlpha(doc, 0.08, () => {
      doc.circle(PAGE_W - 60, PAGE_H - 130, 60).fill("#ffffff");
      doc.circle(PAGE_W - 300, PAGE_H - 25, 40).fill("#ffffff");
    });
    doc.restore();

    T(L.touch, PAGE_W - 260, PAGE_H - footerH + 28, {
      bold: true,
      size: 12,
      color: "#ffffff",
      width: 220,
      align: "right",
    });
    let fy = PAGE_H - footerH + 52;
    ["01798982335", "01309083807", "cozyyards.com"].forEach((line) => {
      T(digits(line), PAGE_W - 260, fy, {
        size: 9.5,
        color: "#ffffff",
        width: 220,
        align: "right",
      });
      fy += 16;
    });

    // ---- Social icons, right-aligned under the contact lines ----
    const iconSize = 18;
    const iconGap = 12;
    const iconsW = iconSize * 3 + iconGap * 2;
    let iconX = PAGE_W - 40 - iconsW;
    const iconY = fy + 6;
    ["facebook", "instagram", "youtube"].forEach((type) => {
      drawSocialIcon(doc, type, iconX, iconY, iconSize, "#ffffff");
      iconX += iconSize + iconGap;
    });

    doc.rect(0, PAGE_H - 8, PAGE_W, 8).fill(BRAND_DARK);

    doc.end();
  } catch (err) {
    // If the PDF already started streaming, we can't send a JSON error —
    // just close the response instead of crashing the server.
    if (res.headersSent) {
      console.error("Invoice generation failed mid-stream:", err);
      res.end();
    } else {
      next(err);
    }
  }
});

// backend/routes/orders.js — POST "/" (create order)

router.post("/", async (req, res, next) => {
  // Track everything reserved during this request so we can undo it
  // if anything fails before the order is saved.
  const reservedIds = [];
  const movementIds = [];
  const touchedProducts = new Set();

  const releaseReserved = async () => {
    if (reservedIds.length) {
      await InventoryItem.updateMany(
        { _id: { $in: reservedIds }, status: "RESERVED" },
        { $set: { status: "IN_STOCK", order: null } },
      );
    }
    if (movementIds.length) {
      await InventoryMovement.deleteMany({ _id: { $in: movementIds } });
    }
    for (const pid of touchedProducts) {
      const count = await InventoryItem.countDocuments({
        product: pid,
        status: "IN_STOCK",
      });
      await Product.findByIdAndUpdate(pid, { quantity: count });
    }
  };

  try {
    const {
      customer,
      items,
      orderDate,
      discount = 0,
      deliveryCharge = 0,
      notes = "",
    } = req.body;

    if (!customer || !items || !items.length) {
      return res
        .status(400)
        .json({ message: "Customer and at least one item are required" });
    }

    const orderItems = [];
    let subtotal = 0;

    for (const it of items) {
      if (it.quantity < 1) {
        await releaseReserved();
        return res.status(400).json({ message: "Quantity must be at least 1" });
      }
      const product = await Product.findById(it.product);
      if (!product) {
        await releaseReserved();
        return res
          .status(404)
          .json({ message: `Product not found: ${it.product}` });
      }

      const available = await InventoryItem.find({
        product: product._id,
        status: "IN_STOCK",
      })
        .sort({ purchaseDate: 1, createdAt: 1 }) // FIFO
        .limit(it.quantity);

      if (available.length < it.quantity) {
        await releaseReserved();
        return res.status(400).json({
          message: `Insufficient stock for ${product.watchName}. Available: ${available.length}, requested: ${it.quantity}`,
        });
      }

      const unitPrice =
        it.unitPrice ?? product.estSellingMin ?? product.purchasePrice;

      for (const invItem of available) {
        const costPrice = invItem.purchasePrice;
        const additionalCost = invItem.additionalCost;
        const profitEach = unitPrice - costPrice - additionalCost;

        invItem.status = "RESERVED";
        invItem.order = null; // stamped with the real order id below
        await invItem.save();
        reservedIds.push(invItem._id);
        touchedProducts.add(String(product._id));

        const movement = await InventoryMovement.create({
          inventoryItem: invItem._id,
          product: product._id,
          type: "SALE",
          quantity: -1,
          referenceType: "Order",
          notes: "Reserved for order",
        });
        movementIds.push(movement._id);

        orderItems.push({
          product: product._id,
          inventoryItem: invItem._id,
          productName: product.watchName,
          quantity: 1,
          unitPrice,
          costPrice,
          additionalCost,
          profit: profitEach,
        });
      }

      subtotal += unitPrice * it.quantity;

      const count = await InventoryItem.countDocuments({
        product: product._id,
        status: "IN_STOCK",
      });
      await Product.findByIdAndUpdate(product._id, { quantity: count });
    }

    const totalAmount = subtotal - discount + deliveryCharge;

    const order = await Order.create({
      orderNumber: await generateOrderNumber(), // the actual fix
      customer,
      orderDate: orderDate || undefined, // falls back to Date.now
      items: orderItems,
      subtotal,
      discount,
      deliveryCharge,
      totalAmount, // was `total`, which the schema ignored
      dueAmount: totalAmount,
      paymentStatus: "UNPAID",
      notes,
      createdBy: req.user._id,
    });

    // Now that we have the real order id, stamp it onto the reserved items
    await InventoryItem.updateMany(
      { _id: { $in: orderItems.map((oi) => oi.inventoryItem) } },
      { $set: { order: order._id } },
    );

    const populated = await Order.findById(order._id)
      .populate("customer")
      .populate("items.product");

    res.status(201).json(populated);
  } catch (err) {
    // Anything failed after reserving stock: put it back, then report.
    try {
      await releaseReserved();
    } catch (releaseErr) {
      console.error("Failed to release reserved stock:", releaseErr);
    }
    next(err);
  }
});

router.put("/:id", async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: "Order not found" });

    const { discount, deliveryCharge, notes, status } = req.body;
    if (discount !== undefined) order.discount = discount;
    if (deliveryCharge !== undefined) order.deliveryCharge = deliveryCharge;
    if (notes !== undefined) order.notes = notes;

    order.totalAmount = order.subtotal - order.discount + order.deliveryCharge;
    order.dueAmount = order.totalAmount - order.paidAmount;
    order.paymentStatus = computePaymentStatus(
      order.totalAmount,
      order.paidAmount,
    );

    const previousStatus = order.status; // remember the old status

    if (status) {
      order.status = status;

      if (status === "CANCELLED" && previousStatus !== "CANCELLED") {
        await releaseOrderStock(order, "Order cancelled - stock restored");
        order.dueAmount = 0;
      }

      if (status === "DELIVERED") {
        const invIds = order.items.map((i) => i.inventoryItem).filter(Boolean);
        await InventoryItem.updateMany(
          { _id: { $in: invIds } },
          { $set: { status: "SOLD", soldDate: new Date() } },
        );
        order.deliveryStatus = "DELIVERED";
        await Delivery.findOneAndUpdate(
          { order: order._id },
          { status: "DELIVERED", deliveredDate: new Date() },
        );
      }
    }

    await order.save();
    res.json(order);
  } catch (err) {
    next(err);
  }
});

// Permanently delete an order. Any inventory items reserved for it that
// haven't already been sold are released back to IN_STOCK first (same as
// cancellation), then the order and its delivery record are removed.
router.delete("/:id", async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: "Order not found" });

    await releaseOrderStock(order, "Order deleted - stock restored");

    await Delivery.deleteOne({ order: order._id });
    await Order.findByIdAndDelete(req.params.id);

    res.json({ message: "Order deleted" });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
