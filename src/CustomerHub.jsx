import React, { useState, useMemo, useEffect, useRef } from "react";
import * as XLSX from "xlsx";
import {
  Home, ShoppingBag, Gift, Wallet, User, MessageCircle, Users, ChevronRight, ChevronLeft,
  Copy, Check, X, ArrowLeft, Menu, LogOut, TrendingUp, TrendingDown, Star,
  Clock, Package, Sparkles, ChevronDown, ChevronUp, Plus, Minus, Lock, Eye, EyeOff,
  Banknote, Landmark, MapPin, Tag, ShieldCheck,
} from "lucide-react";
import {
  registerCustomer, signInCustomer, signOutCustomer,
  getActiveSessionCustomer, findReferrerByCode, signInAdmin, signOutAdmin, hasActiveAdminSession,
} from "./supabaseAuth.js";
import { supabase } from "./supabaseClient.js";
import {
  loadMyRedemptions, loadMyTransactions, redeemReward, releaseOrderCredit,
  awardReferralIfFirstPurchase as awardReferralInDb, loadPendingRedemptions, markRedemptionFulfilled, loadMyReferrals,
} from "./supabaseRewards.js";
import { ensureClienteRow, recordSale, createPendingOrder, updateOrderStatus, loadOrdersWithCustomers, loadMyOrders, updatePendingOrderItems } from "./supabaseOrders.js";

/* ----------------------------------------------------------------------------
   CAMPANITA DE PEDIDOS NUEVOS (panel admin)
   Sonido generado con Web Audio (sin archivos). Los navegadores solo dejan
   sonar audio después de que la persona tocó algo en la página, por eso el
   contexto se "desbloquea" con el primer toque en el panel (ver unlockBell).
---------------------------------------------------------------------------- */
let _bellCtx = null;
function unlockBell() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!_bellCtx) _bellCtx = new AC();
    if (_bellCtx.state === "suspended") _bellCtx.resume();
  } catch (e) { /* sin audio, no pasa nada */ }
}
function playBell(times = 3) {
  try {
    unlockBell();
    if (!_bellCtx || _bellCtx.state !== "running") return false;
    const ctx = _bellCtx;
    for (let i = 0; i < times; i++) {
      const t0 = ctx.currentTime + i * 0.55;
      [880, 1320].forEach((freq, k) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(k === 0 ? 0.35 : 0.18, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.5);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(t0); osc.stop(t0 + 0.52);
      });
    }
    return true;
  } catch (e) { return false; }
}
const ADMIN_POLL_MS = 20000; // cada cuánto revisa pedidos nuevos el panel


/* ----------------------------------------------------------------------------
   PAUSA DEL SITIO (solo la controla el desarrollador)
   Un interruptor remoto: la fila id=1 de la tabla `site_status` en Supabase.
   No existe ningún botón, menú, texto ni pantalla de configuración para esto
   ni del lado del cliente ni del administrador: se cambia únicamente desde el
   SQL Editor de Supabase (ver site_status.sql).
   - paused = true  -> toda la app se reemplaza por una pantalla neutra.
   - Si la consulta falla (sin red, tabla ausente), el sitio sigue funcionando:
     una falla de conexión nunca debe frenar la tienda por accidente.
   Se revisa al abrir, cada minuto y al volver a la pestaña.
---------------------------------------------------------------------------- */
const SITE_STATUS_POLL_MS = 60000;
function useSitePaused() {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    let active = true;
    async function check() {
      try {
        const { data, error } = await supabase.from("site_status").select("paused").eq("id", 1).maybeSingle();
        if (!active || error || !data) return;
        setPaused(data.paused === true);
      } catch (e) { /* fail-open: ante cualquier error el sitio sigue normal */ }
    }
    check();
    const timer = window.setInterval(check, SITE_STATUS_POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, []);
  return paused;
}

function PausedScreen() {
  return (
    <div className="ch-agegate">
      <LogoMark style={{ width: 92, height: 92, fontSize: 30, margin: "0 auto 18px" }} />
      <h1 className="ch-serif" style={{ fontSize: 22, margin: "0 0 10px" }}>Volvemos en un momento</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 14, maxWidth: 300, margin: "0 auto" }}>
        Estamos haciendo unos ajustes. Intenta de nuevo en un rato.
      </p>
    </div>
  );
}


/* ============================================================================
   MODELOS DE DATOS (forma prevista para una futura API/backend)
   User, Customer, Product, Order, OrderItem, PointTransaction, Reward,
   Redemption, Referral, Promotion, Membership.
   Todo lo de abajo son DATOS DEMO — la UI nunca asume que esta es la
   economía de puntos definitiva. En producción esto vendría de servicios
   (ver /services al final de este archivo, comentado) respaldados por
   Supabase/Firebase/Postgres + Auth + CRM.
============================================================================ */

const POINTS_PER_PURCHASE_RATE = 0.2; // DEMO: 1 MXN gastado ≈ 0.2 puntos. Configurable.

// Número real de WhatsApp del negocio — el botón "Hacer pedido" abre el chat aquí.
const WHATSAPP_NUMBER = "523320465574";
function waLink(text) {
  return `https://wa.me/${WHATSAPP_NUMBER}${text ? "?text=" + encodeURIComponent(text) : ""}`;
}

// Métodos de pago disponibles al finalizar el pedido — se preguntan antes de enviar por WhatsApp.
const PAYMENT_METHODS = [
  { id: "efectivo", label: "Efectivo", description: "Pagas al recibir tu pedido.", icon: "cash" },
  { id: "transferencia", label: "Transferencia", description: "Te compartimos los datos bancarios por WhatsApp.", icon: "transfer" },
];

// Recompensas: catálogo de puntos — separado del catálogo de productos.
// `creditValue` marca las recompensas que son SALDO para gastar en la tienda:
// al canjearse no se entregan en mano, se guardan en la cuenta del cliente y
// se descuentan del total de su siguiente pedido (ver "crédito de tienda").
// AirPods y bocina quedan fuera por ahora — para reactivarlos basta volver a
// agregarlos a esta lista, nada más depende de ellos.
// Gift cards: Amazon México confirmado — su tarjeta de regalo se compra en el
// monto exacto que se necesite (no viene en denominaciones fijas), así que
// $500 y $1,000 son válidos. Mercado Libre NO tiene esta opción: su única
// oferta de "tarjetas de regalo" es para plataformas de juegos (Roblox, Xbox,
// etc.) bajo su categoría "Digital Goods", no una tarjeta genérica de saldo
// para comprar cualquier cosa en el marketplace. Por eso solo se ofrece Amazon.
export let REWARDS = [
  { id: "r5", name: "Crédito The King Shop $500", description: "Saldo de $500 que se descuenta solo al hacer tu siguiente pedido en la tienda.", pointsCost: 2500, category: "Crédito interno", active: true, stock: null, image: "credit", creditValue: 500 },
  { id: "r1", name: "Gift card Amazon México $500", description: "Código de regalo de Amazon México por $500, se envía a tu correo o WhatsApp.", pointsCost: 3000, category: "Gift card", active: true, stock: null, image: "cash", giftBrand: "Amazon México" },
  { id: "r2", name: "Gift card Amazon México $1,000", description: "Código de regalo de Amazon México por $1,000, se envía a tu correo o WhatsApp.", pointsCost: 5500, category: "Gift card", active: true, stock: null, image: "cash", giftBrand: "Amazon México" },
];

/* ----------------------------------------------------------------------------
   PROGRAMA DE REFERIDOS
   El referidor gana puntos cuando su invitado hace su PRIMERA compra
   confirmada (no al registrarse: así nadie gana puntos creando cuentas vacías).
   El invitado recibe un bono de bienvenida en esa misma compra.
---------------------------------------------------------------------------- */
const REFERRAL_POINTS_REFERRER = 200;
const REFERRAL_POINTS_REFERRED = 100;

/* ----------------------------------------------------------------------------
   TOPE DEL CRÉDITO DE TIENDA
   El crédito nunca cubre más del 30% del pedido — así, incluso en la promo con
   menos margen, nunca se pierde dinero al aplicarlo: siempre queda cubierta
   la inversión. Lo que no se usa por el tope se queda en la cuenta para el
   siguiente pedido, nunca se pierde.
---------------------------------------------------------------------------- */
/* ----------------------------------------------------------------------------
   ACCESO DE ADMINISTRADOR
   No es una cuenta de cliente ni aparece en el menú. Se entra por una
   combinación oculta (5 toques rápidos al logo, o abrir la página con
   ?staff=1 en la URL) y pide un código antes de mostrar cualquier dato.
   El código YA NO vive en este archivo: se verifica contra Supabase con
   verifyAdminCode() (ver supabaseAuth.js), comparando contra un hash
   guardado en la tabla admin_config, protegida por RLS — nadie puede leer
   ese hash desde el navegador, solo la función de la base puede compararlo.
   Para cambiar el código, se actualiza directo en Supabase (ver README).
---------------------------------------------------------------------------- */

// Logo real: pega aquí la URL pública de tu logo (Storage → tu foto → "Get
// URL", igual que hiciste con las fotos de producto). Mientras esté vacío,
// se muestra el cuadrito "TKS" como respaldo.
const LOGO_URL = "https://pavenuquzhveityppyqc.supabase.co/storage/v1/object/public/brand/lopgo.PNG";

function LogoMark({ size = 52, fontSize = 20, style }) {
  return (
    <div className="ch-logo-mark" style={{ width: size, height: size, fontSize, ...style }}>
      {LOGO_URL ? (
        <img
          src={LOGO_URL}
          alt="The King Shop"
          style={{ width: "100%", height: "100%", objectFit: "contain", borderRadius: "inherit" }}
        />
      ) : (
        "TKS"
      )}
    </div>
  );
}
const ADMIN_SESSION_KEY = "tks_admin_ok";

const CREDIT_MAX_PERCENT = 0.30;
function maxCreditForOrder(subtotal) {
  return Math.floor(subtotal * CREDIT_MAX_PERCENT);
}
function creditAppliedFor(subtotal, available) {
  return Math.max(0, Math.min(available, maxCreditForOrder(subtotal)));
}

/* ----------------------------------------------------------------------------
   GOOGLE MAPS — confirmación de dirección de entrega
   La clave es del tipo "cliente/navegador": Google la protege por dominio
   (Referentes HTTP), NO por estar oculta en el código — así funciona siempre
   este tipo de clave. Por eso está bien que esté aquí a la vista, siempre y
   cuando en Google Cloud → Credenciales esté restringida a tu dominio y solo
   a "Places API" y "Maps JavaScript API" (ver el resto de la conversación).
---------------------------------------------------------------------------- */
const GOOGLE_MAPS_API_KEY = "AIzaSyAOzc9wRV2jK58fCMFO6wwlIjPO8ZogdbM";

let _mapsLoadPromise = null;
function loadGoogleMapsPlaces() {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (window.google?.maps?.places) return Promise.resolve(true);
  if (_mapsLoadPromise) return _mapsLoadPromise;
  _mapsLoadPromise = new Promise((resolve) => {
    const existing = document.getElementById("ch-google-maps-script");
    if (existing) {
      existing.addEventListener("load", () => resolve(!!window.google?.maps?.places));
      existing.addEventListener("error", () => resolve(false));
      return;
    }
    const script = document.createElement("script");
    script.id = "ch-google-maps-script";
    script.src = `https://maps.googleapis.com/maps/api/js?key=${GOOGLE_MAPS_API_KEY}&libraries=places&language=es&region=MX`;
    script.async = true;
    script.onload = () => resolve(!!window.google?.maps?.places);
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });
  return _mapsLoadPromise;
}

/* ----------------------------------------------------------------------------
   ENVÍO POR DISTANCIA
   El cálculo se hace en Supabase (función calcular_envio): aquí solo se manda
   la latitud/longitud de la dirección del cliente y se recibe el COSTO. El
   punto de venta y la tarifa viven en una tabla privada, así que no aparecen
   en el código, ni en pantalla, ni en el mensaje de WhatsApp.
   status: "ok" (hay costo) | "fuera" (más lejos que la zona máxima) | "error"
   (no se pudo calcular: el pedido sigue y el envío se cotiza por WhatsApp).
---------------------------------------------------------------------------- */
async function cotizarEnvio(lat, lng) {
  try {
    const { data, error } = await supabase.rpc("calcular_envio", { p_lat: lat, p_lng: lng });
    if (error || !data) return { status: "error", costo: null };
    if (data.ok) return { status: "ok", costo: Number(data.costo) };
    if (data.motivo === "fuera_de_zona") return { status: "fuera", costo: null };
    return { status: "error", costo: null };
  } catch (e) {
    return { status: "error", costo: null };
  }
}

/* ----------------------------------------------------------------------------
   COMISIÓN DE SEGURO DE PRODUCTO
   Cuota fija y OBLIGATORIA por cada artículo del pedido (no es opcional, así
   que en pantalla solo se notifica). Cubre la reposición del producto en caso
   de robo por parte del repartidor o decomiso por autoridades.
   - La cuota vigente se guarda en el pedido (pedidos.insurance_per_item), así
     que si el admin cambia cantidades el seguro se recalcula solo, y si un día
     cambia la cuota los pedidos viejos conservan la que se les cobró.
   - NO se mezcla con el total de productos: no genera puntos ni se cubre con
     crédito de recompensas (igual que el envío).
   IMPORTANTE: si cambias este monto, cámbialo también en Supabase
   (tabla envio_ajustes, columna seguro_por_articulo).
---------------------------------------------------------------------------- */
const SEGURO_POR_ARTICULO = 25;
function countItems(items) {
  return (items || []).reduce((sum, i) => sum + (Number(i.qty) || 0), 0);
}
function seguroDe(items, cuota) {
  return typeof cuota === "number" && isFinite(cuota) && cuota > 0 ? cuota * countItems(items) : 0;
}

/* ----------------------------------------------------------------------------
   FECHAS EN HORA DE MÉXICO
   Antes se usaba new Date().toISOString().slice(0, 10), que da la fecha en UTC.
   México (Jalisco) va 6 horas atrás de UTC, así que desde las 6:00 pm el "día"
   ya cambiaba al siguiente y las ventas de la tarde-noche caían en el día 13.
   Estas funciones sacan siempre la fecha con la hora de México.
---------------------------------------------------------------------------- */
const BUSINESS_TZ = "America/Mexico_City";
function localDateStr(input) {
  const d = input instanceof Date ? input : input ? new Date(input) : new Date();
  if (isNaN(d.getTime())) return null;
  // "en-CA" devuelve el formato AAAA-MM-DD
  return d.toLocaleDateString("en-CA", { timeZone: BUSINESS_TZ });
}
// Hora en que se solicitó el pedido, en hora de México (ej. "8:50 p.m.")
function formatTime(input) {
  if (!input) return "";
  const d = new Date(input);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("es-MX", { timeZone: BUSINESS_TZ, hour: "numeric", minute: "2-digit", hour12: true });
}
function utcDateStr(input) {
  const d = new Date(input);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/* ----------------------------------------------------------------------------
   ENVÍO GUARDADO EN SUPABASE (columna pedidos.shipping_cost)
   El costo de envío se calcula al armar el pedido, pero antes solo vivía en la
   memoria del navegador: al recargar o confirmar se perdía. Ahora se guarda en
   la columna shipping_cost del pedido y se vuelve a leer cada vez que se cargan
   los pedidos, para que el reporte (columna REPARTIDOR) y "Mis pedidos" lo
   muestren siempre. Todo esto es "a prueba de fallas": si algo sale mal solo
   avisa en consola y el pedido sigue exactamente igual que antes.
---------------------------------------------------------------------------- */
async function saveOrderShipping(pedidoId, shippingCost) {
  if (pedidoId == null || typeof shippingCost !== "number" || !isFinite(shippingCost)) return { ok: true, skipped: true };
  try {
    // 1) Camino normal (cliente): una función de Supabase (guardar_envio_pedido)
    //    que solo deja escribir el envío del pedido PENDIENTE del propio cliente.
    //    Hace falta porque la tabla `pedidos` solo permite escribir al admin.
    const rpc = await supabase.rpc("guardar_envio_pedido", { p_pedido_id: pedidoId, p_costo: shippingCost });
    if (!rpc.error && rpc.data === true) return { ok: true };
    if (rpc.error) console.warn("saveOrderShipping (rpc):", rpc.error.message);

    // 2) Respaldo (por ejemplo, si quien guarda es el admin): escritura directa.
    const { data, error } = await supabase
      .from("pedidos")
      .update({ shipping_cost: shippingCost })
      .eq("id", pedidoId)
      .select("id");
    if (error) { console.warn("saveOrderShipping:", error.message); return { ok: false, error: error.message }; }
    if (!data || data.length === 0) {
      console.warn("saveOrderShipping: no se pudo guardar el envío (falta correr el SQL de guardar_envio_pedido en Supabase).");
      return { ok: false, error: "sin_permiso" };
    }
    return { ok: true };
  } catch (e) {
    console.warn("saveOrderShipping:", e);
    return { ok: false, error: String(e?.message || e) };
  }
}
async function saveOrderInsurance(pedidoId, cuota) {
  if (pedidoId == null || typeof cuota !== "number" || !isFinite(cuota) || cuota <= 0) return { ok: true, skipped: true };
  try {
    // La función de Supabase guarda la cuota vigente de config_envio (no confía en lo que mande el navegador).
    const rpc = await supabase.rpc("guardar_seguro_pedido", { p_pedido_id: pedidoId });
    if (!rpc.error && rpc.data === true) return { ok: true };
    if (rpc.error) console.warn("saveOrderInsurance (rpc):", rpc.error.message);
    // Respaldo (si quien guarda es el admin): escritura directa.
    const { data, error } = await supabase.from("pedidos").update({ insurance_per_item: cuota }).eq("id", pedidoId).select("id");
    if (error) { console.warn("saveOrderInsurance:", error.message); return { ok: false, error: error.message }; }
    if (!data || data.length === 0) return { ok: false, error: "sin_permiso" };
    return { ok: true };
  } catch (e) {
    console.warn("saveOrderInsurance:", e);
    return { ok: false, error: String(e?.message || e) };
  }
}
async function attachShippingCosts(orders) {
  try {
    const ids = [...new Set((orders || []).map((o) => o.dbOrderId).filter((id) => id != null))];
    if (ids.length === 0) return orders;
    const costById = {};
    const rowById = {};
    const seguroById = {};
    // Si todavía no se corrió el SQL de la columna insurance_per_item, se
    // reintenta sin ella para no perder envío ni horas (todo sigue como antes).
    let cols = "id, shipping_cost, insurance_per_item, created_at, confirmed_at";
    for (let i = 0; i < ids.length; i += 150) {
      let { data, error } = await supabase.from("pedidos").select(cols).in("id", ids.slice(i, i + 150));
      if (error && cols.includes("insurance_per_item")) {
        cols = "id, shipping_cost, created_at, confirmed_at";
        ({ data, error } = await supabase.from("pedidos").select(cols).in("id", ids.slice(i, i + 150)));
      }
      if (error) { console.warn("attachShippingCosts:", error.message); return orders; }
      for (const row of data || []) {
        if (row.shipping_cost !== null && row.shipping_cost !== undefined) costById[row.id] = Number(row.shipping_cost);
        if (row.insurance_per_item !== null && row.insurance_per_item !== undefined) seguroById[row.id] = Number(row.insurance_per_item);
        rowById[row.id] = row;
      }
    }
    return orders.map((o) => {
      let next = o;
      if (o.dbOrderId != null && rowById[o.dbOrderId]?.created_at) next = { ...next, orderTime: rowById[o.dbOrderId].created_at };
      if (o.dbOrderId != null && typeof costById[o.dbOrderId] === "number") next = { ...next, shippingCost: costById[o.dbOrderId] };
      if (o.dbOrderId != null && typeof seguroById[o.dbOrderId] === "number") next = { ...next, insuranceRate: seguroById[o.dbOrderId] };
      // La fecha del pedido es el día en que se PIDIÓ, en hora de México. Antes
      // se usaba el día de la confirmación: un pedido de ayer confirmado hoy se
      // contaba en las ventas de hoy y le faltaba a las de ayer.
      const row = o.dbOrderId != null ? rowById[o.dbOrderId] : null;
      const orderedOn = row?.created_at ? localDateStr(row.created_at) : null;
      if (orderedOn) next = { ...next, date: orderedOn };
      if (row?.confirmed_at) next = { ...next, confirmedAt: row.confirmed_at };
      return next;
    });
  } catch (e) {
    console.warn("attachShippingCosts:", e);
    return orders;
  }
}

// Dominio real de la página. De aquí cuelga el enlace personal de cada
// cliente. Se toma del navegador (window.location.origin) para que el
// enlace siempre apunte a donde de verdad está corriendo la página — sirve
// igual en localhost mientras pruebas, que en el dominio real una vez
// publicada — sin tener que acordarte de cambiar nada aquí. FALLBACK_SITE_URL
// solo se usa si por algún motivo no hay `window` (no debería pasar en el
// navegador); ajústalo aquí una sola vez si tu dominio cambia.
const FALLBACK_SITE_URL = "https://thekingshop.com.mx";
const SITE_URL = (typeof window !== "undefined" && window.location?.origin) || FALLBACK_SITE_URL;
function referralLink(code) {
  return `${SITE_URL}/?ref=${code}`;
}

/* Lee el código de referido de la URL: acepta /?ref=CODIGO y /r/CODIGO. */
function readReferralFromUrl() {
  try {
    const url = new URL(window.location.href);
    const q = url.searchParams.get("ref") || url.searchParams.get("r");
    if (q) return q.trim().toUpperCase();
    const m = url.pathname.match(/\/r\/([A-Za-z0-9]+)/);
    if (m) return m[1].toUpperCase();
  } catch (e) { /* entorno sin window/URL */ }
  return null;
}
// El código sobrevive a que la persona navegue, cierre y vuelva: se guarda
// hasta que se registra. Si el navegador bloquea el almacenamiento (modo
// incógnito estricto), el flujo sigue funcionando dentro de la misma sesión.
const REF_STORAGE_KEY = "tks_ref";
function loadStoredReferral() {
  try { return window.localStorage.getItem(REF_STORAGE_KEY); } catch (e) { return null; }
}
function storeReferral(code) {
  try { window.localStorage.setItem(REF_STORAGE_KEY, code); } catch (e) { /* ignorar */ }
}
function clearStoredReferral() {
  try { window.localStorage.removeItem(REF_STORAGE_KEY); } catch (e) { /* ignorar */ }
}

// Catálogo de productos — The King Shop, múltiples modelos.
// Cada modelo tiene su propio precio 1x/2x: la promo NO se mezcla entre modelos,
// solo entre sabores del mismo modelo (así como se ve en cada tarjeta/flyer).
export let MODELS = [
  {
    id: "m_iplaybigmax",
    name: "iPlay Big Max",
    subtitle: "5000 Puffs",
    icon: "👑",
    priceSingle: 350,
    priceDuo: 500,
    specs: [{ label: "Puffs", value: "Hasta 5000" }],
    flavors: [
      { name: "Black Mint", stock: 13 },
      { name: "Blueberry Cherry", stock: 7 },
      { name: "Blueberry Ice", stock: 23 },
      { name: "Blueberry Watermelon", stock: 21 },
      { name: "Cherry Mint", stock: 20 },
      { name: "Cool Mint", stock: 14 },
      { name: "Double Mint", stock: 12 },
      { name: "Tulum Mint", stock: 40 },
    ],
  },
  {
    id: "m_iplayxbox",
    name: "iPlay X Box",
    subtitle: "4000 Puffs",
    icon: "📦",
    priceSingle: 350,
    priceDuo: 650,
    specs: [{ label: "Puffs", value: "Hasta 4000" }],
    flavors: [
      { name: "Blueberry Cherry", stock: 11 },
      { name: "Blueberry Mint", stock: 43 },
      { name: "Blueberry Storm", stock: 33 },
      { name: "Coco Strawberry", stock: 8 },
      { name: "Cool Mint", stock: 7 },
      { name: "Grape Strawberry", stock: 11 },
      { name: "Mr. Peach Mint", stock: 19 },
      { name: "Perla Negra", stock: 20 },
      { name: "Pink Lemonade", stock: 38 },
      { name: "Strawberry Watermelon", stock: 44 },
      { name: "Tulum Mint", stock: 7 },
      { name: "Watermelon Crush", stock: 41 },
    ],
  },
  {
    id: "m_geekbarpulse15k",
    name: "Geek Bar Pulse",
    subtitle: "15000 Puffs",
    icon: "🔥",
    priceSingle: 400,
    priceDuo: 750,
    available: false,
    specs: [{ label: "Puffs", value: "Hasta 15000" }],
    flavors: [
      { name: "Berry Bliss", stock: 18 },
      { name: "Black Cherry", stock: 40 },
      { name: "Blueberry Watermelon", stock: 32 },
      { name: "Frozen Apple", stock: 20 },
      { name: "Frozen Blackberry", stock: 34 },
      { name: "Frozen White", stock: 43 },
      { name: "Juicy Peach Ice", stock: 23 },
      { name: "Mexico Mango", stock: 6 },
      { name: "Sour Strawberry", stock: 16 },
    ],
  },
  {
    id: "m_wakaburst36k",
    name: "Waka Burst",
    subtitle: "36000 Puffs",
    icon: "⚡",
    priceSingle: 500,
    priceDuo: 900,
    specs: [{ label: "Puffs", value: "Hasta 36000" }],
    flavors: [
      { name: "Blue Razz Ice", stock: 33 },
      { name: "Blueberry Splash", stock: 27 },
      { name: "Blueberry Watermelon", stock: 23 },
      { name: "Cherry Bomb", stock: 15 },
      { name: "Danonino", stock: 19 },
      { name: "Forest Berries", stock: 27 },
      { name: "Grape Ice", stock: 12 },
      { name: "Mexico Mango", stock: 11 },
      { name: "Miami Mint", stock: 30 },
      { name: "Mr. Blue", stock: 12 },
      { name: "Peach Mango", stock: 28 },
      { name: "Pink Lemonade", stock: 28 },
      { name: "Strawberry Banana", stock: 44 },
      { name: "Strawberry Kiwi", stock: 22 },
      { name: "Strawberry Watermelon", stock: 8 },
      { name: "Tulum Mint", stock: 35 },
      { name: "Watermelon Ice", stock: 40 },
      { name: "White Grape", stock: 13 },
    ],
  },
  {
    id: "m_wakasopro15k",
    name: "Waka So Pro",
    subtitle: "15000 Puffs",
    icon: "🌟",
    priceSingle: 425,
    priceDuo: 750,
    specs: [{ label: "Puffs", value: "Hasta 15000" }],
    flavors: [
      { name: "Black Blue Raz", stock: 30 },
      { name: "Cherry Berry", stock: 11 },
      { name: "Cool Mint", stock: 41 },
      { name: "Fresh Mint", stock: 24 },
      { name: "Icy Green Grape", stock: 45 },
      { name: "Kiwi Dragon Berry", stock: 29 },
      { name: "Mojito Mint", stock: 42 },
      { name: "Peach Blue Raspberry", stock: 18 },
      { name: "Peach Mango Watermelon", stock: 10 },
      { name: "Piña Colada", stock: 8 },
      { name: "Strawberry Burst", stock: 20 },
      { name: "Strawberry Grape", stock: 24 },
      { name: "Strawberry Watermelon", stock: 11 },
      { name: "Watermelon Chill", stock: 20 },
      { name: "Watermelon Kiwi", stock: 12 },
    ],
  },
  {
    id: "m_iplayxboxpromax50k",
    name: "iPlay X Box Pro Max",
    subtitle: "50000 Puffs",
    icon: "💠",
    priceSingle: 600,
    priceDuo: 1000,
    specs: [{ label: "Puffs", value: "Hasta 50000" }],
    flavors: [
      { name: "Black Mint", stock: 30 },
      { name: "Blueberry Cherry", stock: 23 },
      { name: "Blueberry Ice", stock: 35 },
      { name: "Blueberry Watermelon", stock: 29 },
      { name: "Cherry Mint", stock: 16 },
      { name: "Cool Mint", stock: 29 },
      { name: "Double Mint", stock: 28 },
      { name: "Tulum Mint", stock: 19 },
    ],
  },
  {
    id: "m_geekbarmini1500",
    name: "Geek Bar Mini",
    subtitle: "1500 Puffs",
    icon: "🔹",
    priceSingle: 250,
    priceDuo: 400,
    specs: [{ label: "Puffs", value: "Hasta 1500" }],
    flavors: [
      { name: "Alaskan Mint", stock: 23 },
      { name: "Blueberry Ice", stock: 10 },
      { name: "Clear", stock: 44 },
      { name: "Grape Jelly", stock: 16 },
      { name: "Icy Ruby", stock: 40 },
      { name: "Mexico Mango", stock: 21 },
      { name: "Peach Berry", stock: 16 },
      { name: "Piña Colada", stock: 35 },
      { name: "Sour Apple Ice", stock: 30 },
      { name: "Strawberry Banana", stock: 23 },
      { name: "Strawberry Mango", stock: 41 },
      { name: "Watermelon Ice", stock: 20 },
      { name: "White Gummy Ice", stock: 26 },
    ],
  },
  {
    id: "m_geekbarclear50k",
    name: "Geek Bar Clear",
    subtitle: "50000 Puffs",
    icon: "🍑",
    priceSingle: 650,
    priceDuo: 1100,
    specs: [{ label: "Puffs", value: "Hasta 50000" }],
    flavors: [
      { name: "Banana Ice", stock: 9 },
      { name: "Blue Rancher", stock: 20 },
      { name: "Blue Razz Ice", stock: 8 },
      { name: "Cool Mint", stock: 26 },
      { name: "Miami Mint", stock: 31 },
      { name: "Peach Berry", stock: 23 },
      { name: "Sour Gush", stock: 10 },
      { name: "Sour Strawberry", stock: 19 },
      { name: "Triple Berry Ice", stock: 42 },
      { name: "Watermelon Ice", stock: 26 },
    ],
  },
  {
    id: "m_iplayburst45k",
    name: "iPlay Burst",
    subtitle: "45000 Puffs",
    icon: "💎",
    priceSingle: 550,
    priceDuo: 950,
    specs: [{ label: "Puffs", value: "Hasta 45000" }],
    flavors: [
      { name: "Apple Pear", stock: 19 },
      { name: "Blueberry Ice", stock: 37 },
      { name: "Blueberry Mint", stock: 31 },
      { name: "Cool Mint", stock: 35 },
      { name: "Grapefruit Berry", stock: 15 },
      { name: "Juicy Grape", stock: 22 },
      { name: "Kiwi Guava Passion", stock: 14 },
      { name: "Peach Mint", stock: 21 },
      { name: "Raspberry Watermelon", stock: 41 },
      { name: "Strawberry Lychee", stock: 40 },
      { name: "Watermelon Bubble Gum", stock: 22 },
    ],
  },
  {
    id: "m_iplaymax2500",
    name: "iPlay Max",
    subtitle: "2500 Puffs",
    icon: "🌊",
    priceSingle: 250,
    priceDuo: 400,
    available: false,
    specs: [{ label: "Puffs", value: "Hasta 2500" }],
    flavors: [
      { name: "Coconut Strawberry", stock: 43 },
      { name: "Coconut Ice", stock: 33 },
      { name: "Double Mint", stock: 43 },
      { name: "Cool Mint", stock: 31 },
      { name: "Watermelon Banana", stock: 29 },
      { name: "Blue Raz Lemon", stock: 20 },
      { name: "Clear", stock: 14 },
    ],
  },
  {
    id: "m_geekbarpulsex25k",
    name: "Geek Bar Pulse X",
    subtitle: "25000 Puffs",
    icon: "🚀",
    priceSingle: 550,
    priceDuo: 900,
    specs: [{ label: "Puffs", value: "Hasta 25000" }],
    flavors: [
      { name: "Acapulcoco", stock: 38 },
      { name: "Atl Mint", stock: 37 },
      { name: "Banana Taffy Freeze", stock: 11 },
      { name: "Blackberry B-Burst", stock: 9 },
      { name: "Blackberry Blueberry", stock: 13 },
      { name: "Blue Rancher", stock: 15 },
      { name: "Blue Razz Ice", stock: 16 },
      { name: "Blueberry Jam", stock: 33 },
      { name: "Cool Mint", stock: 44 },
      { name: "Grape Slush", stock: 10 },
      { name: "Halls", stock: 30 },
      { name: "Miami Mint", stock: 30 },
      { name: "Peach Jam", stock: 44 },
      { name: "Peach Perfect Slush", stock: 35 },
      { name: "Pink Berry Lemonade", stock: 39 },
      { name: "Pinky Blue", stock: 22 },
      { name: "Raspberry Peach Lime", stock: 41 },
      { name: "Raspberry Jam", stock: 6 },
      { name: "Sour Apple Ice", stock: 13 },
      { name: "Sour Fcuking Fab", stock: 40 },
      { name: "Sour Mango Pineapple", stock: 23 },
      { name: "Sour Straws", stock: 27 },
      { name: "Strawberry B-Burst", stock: 13 },
      { name: "Strawberry Jam", stock: 24 },
      { name: "Strawberry Kiwi Ice", stock: 33 },
      { name: "Strawberry Watermelon", stock: 16 },
      { name: "Watermelon Ice", stock: 35 },
      { name: "White Peach Raspberry", stock: 6 },
      { name: "Wild Cherry Slush", stock: 22 },
    ],
  },
  {
    id: "m_iplayxboxpro15k",
    name: "iPlay X Box Pro",
    subtitle: "15000 Puffs",
    icon: "🔒",
    priceSingle: 400,
    priceDuo: 750,
    available: false,
    specs: [{ label: "Puffs", value: "Hasta 15000" }],
    flavors: [
      { name: "Boing de Mango", stock: 38 },
    ],
  },
];

/* ----------------------------------------------------------------------------
   INVERSIÓN POR MODELO (costo unitario de cada pieza)
   Es lo que nos cuesta comprar una pieza. Se usa SOLO para el reporte de
   ventas: Ganancia = Precio cobrado − Inversión. Si cambia el proveedor o el
   tipo de cambio, se edita aquí y todos los reportes futuros lo toman.
   `null` = todavía no se define el costo; en el reporte sale como "—" y esa
   línea no suma ganancia (para no inventar un número que no es real).
---------------------------------------------------------------------------- */
// La llave es NOMBRE + PUFFS del modelo, sin espacios ni símbolos (ej.
// "iplayxbox4000"). Se hace así porque el catálogo real viene de Supabase y ahí
// los ids son m_<número>, no los nombres fijos de este archivo; el nombre y los
// puffs sí son los mismos en los dos lados.
const MODEL_COST = {
  wakasopro15000: 170,        // Waka So Pro 15,000        (tabla: WAKA 15)
  wakaburst36000: 225,        // Waka Burst 36,000         (tabla: WAKA36)
  geekbarpulsex25000: 220,    // Geek Bar Pulse X 25,000   (tabla: GEEK25)
  geekbarclear50000: 240,     // Geek Bar Clear 50,000     (tabla: GEEK50)
  geekbarmini1500: 100,       // Geek Bar Mini 1,500       (tabla: MINI)
  geekbarpulse15000: 165,     // Geek Bar Pulse 15,000     (tabla: GEE15)
  iplaybigmax5000: 165,       // iPlay Big Max 5,000       (tabla: Iplay 5k)
  iplayxbox4000: 145,         // iPlay X Box 4,000         (tabla: IPLABOX)
  iplayxboxpro15000: 195,     // iPlay X Box Pro 15,000    (tabla: IPLAYBOXP)
  iplayxboxpromax50000: 240,  // iPlay X Box Pro Max 50,000 (tabla: Iplay 50)
  iplayburst45000: 215,       // iPlay Burst 45,000        (tabla: IPLAY45)
  iplaymax2500: 105,          // iPlay Max 2,500 — de OFIII.xlsx (no venía en la tabla)
};
function modelCostKey(model) {
  if (!model) return null;
  const name = String(model.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const puffs = String(model.subtitle || "").replace(/\D/g, "");
  return name + puffs;
}
function modelCost(modelId) {
  const model = MODELS.find((m) => m.id === modelId);
  const c = MODEL_COST[modelCostKey(model)];
  return typeof c === "number" ? c : null;
}

function buildProductId(modelId, flavor, index) {
  // Si el sabor viene de Supabase trae su propio id real (flavor.productId);
  // si viene del catálogo de ejemplo, se arma uno con la posición, igual que
  // siempre se hizo aquí.
  return flavor.productId || `${modelId}_f${index + 1}`;
}

export let PRODUCTS = MODELS.flatMap((m) =>
  m.flavors.map((flavor, i) => ({
    id: buildProductId(m.id, flavor, i),
    dbId: flavor.dbId ?? null, // id real en la tabla `sabores` de Supabase (null si es catálogo de ejemplo)
    modelId: m.id,
    name: flavor.name,
    description: `${m.name} · ${m.subtitle}`,
    price: m.priceSingle,
    stock: flavor.stock,
    available: m.available !== false && flavor.stock > 0,
    image: "vape",
  }))
);
export let PRODUCTS_BY_MODEL = MODELS.reduce((acc, m) => {
  acc[m.id] = PRODUCTS.filter((p) => p.modelId === m.id);
  return acc;
}, {});
// Stock real por sabor específico (productId -> unidades). Vive en estado
// (ver stockLevels en CustomerHub) para poder descontarse cuando un admin
// confirma un pedido — este objeto es solo el punto de partida.
export let INITIAL_STOCK = Object.fromEntries(PRODUCTS.map((p) => [p.id, p.stock]));

/* ----------------------------------------------------------------------------
   CONECTAR CATÁLOGO REAL DE SUPABASE
   `main.jsx` llama esta función (con los datos ya leídos de las tablas
   `modelos`, `sabores` y `rewards`) ANTES de dibujar la app por primera vez.
   Como MODELS/PRODUCTS/etc. son arreglos y objetos normales de JavaScript,
   "vaciarlos y rellenarlos" así (en vez de crear unos nuevos) hace que todo
   el resto del código — que ya los tenía referenciados desde arriba — vea
   los datos reales sin que haya que tocar cada pantalla una por una.
---------------------------------------------------------------------------- */
export function applyCatalogFromSupabase(newModels, newRewards) {
  MODELS.length = 0;
  MODELS.push(...newModels);

  const newProducts = MODELS.flatMap((m) =>
    m.flavors.map((flavor, i) => ({
      id: buildProductId(m.id, flavor, i),
      dbId: flavor.dbId ?? null,
      modelId: m.id,
      name: flavor.name,
      description: `${m.name} · ${m.subtitle}`,
      price: m.priceSingle,
      stock: flavor.stock,
      available: m.available !== false && flavor.stock > 0,
      image: "vape",
    }))
  );
  PRODUCTS.length = 0;
  PRODUCTS.push(...newProducts);

  const newByModel = MODELS.reduce((acc, m) => {
    acc[m.id] = PRODUCTS.filter((p) => p.modelId === m.id);
    return acc;
  }, {});
  Object.keys(PRODUCTS_BY_MODEL).forEach((k) => delete PRODUCTS_BY_MODEL[k]);
  Object.assign(PRODUCTS_BY_MODEL, newByModel);

  Object.keys(INITIAL_STOCK).forEach((k) => delete INITIAL_STOCK[k]);
  PRODUCTS.forEach((p) => { INITIAL_STOCK[p.id] = p.stock; });

  if (newRewards && newRewards.length) {
    REWARDS.length = 0;
    REWARDS.push(...newRewards);
  }
}

// Disponibilidad EN VIVO: combina que el modelo no esté agotado globalmente
// con el stock real restante de ese sabor (que baja cuando el admin confirma
// un pedido). product.available (el campo estático) es solo el valor inicial.
function isAvailable(product, stockLevels) {
  const model = MODELS.find((m) => m.id === product.modelId);
  if (!model || model.available === false) return false;
  const stock = stockLevels ? (stockLevels[product.id] ?? 0) : product.stock;
  return stock > 0;
}
function remainingStock(product, stockLevels) {
  return stockLevels ? (stockLevels[product.id] ?? 0) : product.stock;
}

/* ----------------------------------------------------------------------------
   UPSELLS (ventana que aparece al continuar el pedido)
   Se organizan así:   Upsell "Cereales" > producto > presentación (caja, sobre)
   Cada presentación es un modelo normal de `modelos` con un solo sabor: por eso
   usa el mismo precio, stock, pedidos y reportes que cualquier producto. No
   sale en el catálogo, en promociones ni en "Lo más vendido".
     modelos: es_upsell, upsell_activo, upsell_grupo ("Cereales"),
              upsell_presentacion ("Caja" / "Sobre"), upsell_descripcion
     sabores: upsell_producto, upsell_descripcion, upsell_imagen
   Se guarda una copia en el navegador para que, al abrir la página, un upsell
   no se asome en el catálogo mientras responde Supabase.
---------------------------------------------------------------------------- */
const UPSELL_CACHE_KEY = "king_upsells_v2";
let UPSELL_META = { models: {}, flavors: {} };
try {
  const cached = JSON.parse(window.localStorage.getItem(UPSELL_CACHE_KEY) || "null");
  if (cached && cached.models && cached.flavors) UPSELL_META = cached;
} catch (e) { /* sin copia guardada */ }
function modelDbId(model) {
  return String(model.dbId ?? String(model.id).replace(/^m_/, ""));
}
function upsellOf(model) {
  return (model && UPSELL_META.models[modelDbId(model)]) || null;
}
function isUpsellModel(model) {
  return !!upsellOf(model);
}

// Lee los upsells de Supabase y pone al día MODELS/PRODUCTS con ellos (precio,
// nombre, stock y los que se hayan creado después de abrir la página).
async function syncUpsells() {
  try {
    const m = await supabase.from("modelos")
      .select("id, name, subtitle, price_single, price_duo, active, upsell_activo, upsell_descripcion, upsell_grupo, upsell_presentacion")
      .eq("es_upsell", true);
    if (m.error) { console.warn("syncUpsells:", m.error.message); return { ok: false, error: m.error.message }; }
    const rows = m.data || [];
    let sabores = [];
    if (rows.length > 0) {
      const f = await supabase.from("sabores")
        .select("id, model_id, name, stock, upsell_producto, upsell_descripcion, upsell_imagen")
        .in("model_id", rows.map((r) => r.id));
      if (f.error) { console.warn("syncUpsells:", f.error.message); return { ok: false, error: f.error.message }; }
      sabores = (f.data || []).sort((a, b) => Number(a.id) - Number(b.id));
    }

    const next = { models: {}, flavors: {} };
    const stock = {};
    for (const r of rows.sort((a, b) => Number(a.id) - Number(b.id))) {
      next.models[String(r.id)] = {
        active: r.upsell_activo !== false, description: r.upsell_descripcion || "",
        group: r.upsell_grupo || "", presentation: r.upsell_presentacion || "",
      };
      let model = MODELS.find((x) => modelDbId(x) === String(r.id));
      if (!model) {
        model = { id: `m_${r.id}`, dbId: r.id, icon: "🎁", specs: [], flavors: [], available: r.active !== false };
        MODELS.push(model);
      }
      Object.assign(model, { name: r.name, subtitle: r.subtitle || "", priceSingle: Number(r.price_single), priceDuo: Number(r.price_duo) });
      const own = sabores.filter((f) => String(f.model_id) === String(r.id));
      model.flavors = own.map((f) => {
        next.flavors[String(f.id)] = { product: f.upsell_producto || "", description: f.upsell_descripcion || "", image: f.upsell_imagen || "" };
        const qty = Number(f.stock) || 0;
        let product = PRODUCTS.find((p) => p.dbId != null && String(p.dbId) === String(f.id));
        if (!product) { product = { id: `f_${f.id}`, dbId: f.id, image: "vape" }; PRODUCTS.push(product); }
        Object.assign(product, {
          modelId: model.id, name: f.name, description: `${model.name} · ${model.subtitle}`,
          price: model.priceSingle, stock: qty, available: model.available !== false && qty > 0,
        });
        stock[product.id] = qty;
        INITIAL_STOCK[product.id] = qty;
        return { name: f.name, stock: qty, dbId: f.id, productId: product.id };
      });
      PRODUCTS_BY_MODEL[model.id] = own.map((f) => PRODUCTS.find((p) => String(p.dbId) === String(f.id)));
    }
    UPSELL_META = next;
    try { window.localStorage.setItem(UPSELL_CACHE_KEY, JSON.stringify(next)); } catch (e) { /* sin espacio: no pasa nada */ }
    return { ok: true, stock };
  } catch (e) {
    console.warn("syncUpsells:", e);
    return { ok: false, error: String(e?.message || e) };
  }
}

// [{ name, active, products: [{ name, description, image, options: [{ label, model, product }] }] }]
// Un producto pasado del catálogo que todavía no se edita usa sus propios
// nombres: con varios sabores, cada sabor cuenta como un producto.
function upsellGroups() {
  const groups = [];
  for (const model of MODELS) {
    const meta = upsellOf(model);
    if (!meta) continue;
    const groupName = meta.group || model.name;
    let group = groups.find((g) => g.name === groupName);
    if (!group) { group = { name: groupName, active: false, models: [], products: [] }; groups.push(group); }
    group.models.push(model);
    group.active = group.active || meta.active;
    const own = PRODUCTS_BY_MODEL[model.id] || [];
    for (const product of own) {
      const info = UPSELL_META.flavors[String(product.dbId)] || {};
      const name = info.product || (own.length > 1 ? product.name : model.name);
      let entry = group.products.find((x) => x.name === name);
      if (!entry) { entry = { name, description: "", image: "", options: [] }; group.products.push(entry); }
      entry.description = entry.description || info.description || meta.description;
      entry.image = entry.image || info.image || model.referenceImage || "";
      entry.options.push({ label: meta.presentation || (/caja/i.test(`${model.name} ${product.name}`) ? "Caja" : "Pieza"), model, product });
    }
  }
  return groups;
}
// Lo que se le puede ofrecer al cliente ahora mismo: habilitado y con stock,
// descontando lo que ya lleva en el carrito.
function offerableUpsells(stockLevels, cart) {
  return upsellGroups().filter((g) => g.active).map((g) => ({
    ...g,
    products: g.products.map((pr) => ({
      ...pr,
      options: pr.options
        .filter((o) => upsellOf(o.model).active && isAvailable(o.product, stockLevels))
        .map((o) => ({ ...o, max: remainingStock(o.product, stockLevels) - (cart[o.product.id] || 0) }))
        .filter((o) => o.max > 0),
    })).filter((pr) => pr.options.length > 0),
  })).filter((g) => g.products.length > 0);
}

const PROMOTIONS = [
  // Desactivada: el 2x de puntos todavía no tiene lógica real detrás (no se
  // aplica al calcular puntos), así que se apaga aquí en vez de borrarla —
  // cuando esa lógica exista, basta con volver a poner active: true.
  { id: "pr1", title: "Puntos dobles esta semana", description: "Todas tus compras suman el doble de puntos hasta el domingo.", startDate: "2026-09-14", endDate: "2026-09-20", type: "bonus", value: "2x", active: false },
  // Desactivada a petición: ya no se ofrece envío gratis. Se deja el registro
  // (en vez de borrarlo) por si se quiere reactivar más adelante.
  { id: "pr2", title: "Envío sin costo +$600", description: "Pedidos mayores a $600 no pagan envío.", startDate: "2026-09-01", endDate: "2026-09-30", type: "shipping", value: "$0", active: false },
];

export function makeCustomer(over) {
  return {
    id: over.id, name: over.name, phone: over.phone, email: over.email,
    pointsBalance: over.pointsBalance, totalPurchases: over.totalPurchases,
    totalSpent: over.totalSpent, lastPurchase: over.lastPurchase,
    createdAt: over.createdAt, referralCode: over.referralCode,
    // referredBy: id del cliente que lo invitó (se fija al registrarse con un
    // enlace de referido y ya no cambia). referralRewarded: si ya se pagó el
    // premio por su primera compra, para no pagarlo dos veces nunca.
    referredBy: over.referredBy || null,
    referralRewarded: over.referralRewarded || false,
    membershipLevel: over.membershipLevel, status: over.status || "active", password: over.password,
    // origin: cómo se dio de alta este cliente por primera vez — "app" (se registró
    // solo) o "whatsapp" (nació de una venta manual, cuenta provisional). Solo es
    // informativo para reportes; no afecta la lógica de puntos ni de compras.
    origin: over.origin || "app",
  };
}

// Base de clientes reales: arranca vacía. Los clientes de verdad llegan por
// registro/login en Supabase (ver upsertLocalCustomer) o por una venta
// manual registrada desde el panel de admin — nunca hay datos de ejemplo
// precargados aquí.
const INITIAL_CUSTOMERS = [];

const INITIAL_TRANSACTIONS = {};

const INITIAL_ORDERS = {};

const INITIAL_REDEMPTIONS = {};

// Lo ÚNICO que se guarda aquí es cuántas veces compartió su enlace — un dato
// que nadie más puede saber. Registrados, compras y puntos ganados NO se
// guardan: se derivan de los clientes y pedidos reales (ver
// computeReferralStats), así nunca se desincronizan de la realidad.
const INITIAL_REFERRALS = {};

/* ----------------------------------------------------------------------------
   ESTADO REAL DEL PROGRAMA DE REFERIDOS DE UNA PERSONA
   Se calcula leyendo quién trae `referredBy` apuntando a esta persona y si esos
   invitados ya tienen una compra confirmada. Cero contadores que mantener.
---------------------------------------------------------------------------- */
function computeReferralStats(customers, orders, referrerId, invitedCount, dbFriends) {
  const localFriends = customers
    .filter((c) => c.referredBy === referrerId)
    .map((c) => {
      const confirmed = (orders[c.id] || [])
        .filter((o) => o.status === "Completado")
        .sort((a, b) => (a.date < b.date ? -1 : 1));
      return {
        id: c.id,
        name: c.name,
        joinedAt: c.createdAt,
        purchased: confirmed.length > 0,
        firstPurchaseAt: confirmed[0]?.date || null,
        rewarded: !!c.referralRewarded,
      };
    })
    .sort((a, b) => (a.joinedAt < b.joinedAt ? 1 : -1));
  // Lo que dice Supabase (la sesión del cliente no puede leer a los demás clientes,
  // por eso la lista local casi siempre está vacía) manda cuando está disponible.
  const friends = Array.isArray(dbFriends) ? dbFriends : localFriends;

  const purchased = friends.filter((f) => f.purchased).length;
  return {
    invited: Math.max(invitedCount || 0, friends.length),
    registered: friends.length,
    purchased,
    pointsEarned: friends.filter((f) => f.rewarded).length * REFERRAL_POINTS_REFERRER,
    friends,
  };
}

/* ----------------------------------------------------------------------------
   CRÉDITO DE TIENDA
   Cada canje de una recompensa con `creditValue` crea un saldo. La cartera del
   cliente es la suma de los saldos que todavía tienen monto disponible.
---------------------------------------------------------------------------- */
/* ----------------------------------------------------------------------------
   SUGERIDOS DE LA CASA — empuja el stock que menos se mueve
   Ordenamos los sabores por stock restante, de mayor a menor: más stock
   significa que se vende menos rápido, así que son los primeros que
   necesitan salir (misma lógica que "lo próximo a caducar va adelante" en
   una tienda de consumibles). Se le llama "Recomendados" de cara al cliente
   — nunca "más vendidos", porque sería justo lo contrario de la realidad.
---------------------------------------------------------------------------- */
function computeMerchandisingPicks(stockLevels, limit = 6) {
  return PRODUCTS
    .filter((p) => !isUpsellModel(MODELS.find((m) => m.id === p.modelId))) // los upsells solo salen en su ventana
    .map((p) => ({ product: p, remaining: stockLevels?.[p.id] ?? p.stock }))
    .filter((r) => r.remaining > 0)
    .sort((a, b) => b.remaining - a.remaining)
    .slice(0, limit)
    .map((r) => {
      const model = MODELS.find((m) => m.id === r.product.modelId);
      return { ...r, model };
    });
}

function creditWallet(redemptionList) {
  const entries = (redemptionList || []).filter(
    (r) => typeof r.creditRemaining === "number" && r.creditRemaining > 0
  );
  return {
    available: entries.reduce((s, r) => s + r.creditRemaining, 0),
    entries,
  };
}

// Siguiente hito visible en el hero del dashboard: la recompensa más barata
// del catálogo, para que la meta a la vista sea siempre la más alcanzable.
const NEXT_REWARD_TARGET = Math.min(...REWARDS.filter((r) => r.active).map((r) => r.pointsCost));

/* ============================================================================
   LÓGICA DE CARRITO / PROMOCIÓN POR CANTIDAD (por modelo)
   Regla: dentro de UN MISMO modelo, 1 pieza se cobra al precio individual y
   cada par de piezas (de cualquier sabor de ese modelo, mezclados o no) se
   cobra al precio dúo de ese modelo. Un modelo distinto arma su propio combo
   con su propio precio — las promos nunca se mezclan entre modelos.
   Esto reproduce el "1 x $X / 2 x $Y" que trae cada flyer, respetando que
   cada modelo tiene su propia promoción y su propio catálogo de sabores.
============================================================================ */
function computeCartPricing(cartList) {
  const byModel = {};
  for (const item of cartList) {
    const mid = item.product.modelId;
    (byModel[mid] = byModel[mid] || []).push(item);
  }
  const modelBreakdown = Object.keys(byModel).map((modelId) => {
    const model = MODELS.find((m) => m.id === modelId);
    const items = byModel[modelId];
    const totalQty = items.reduce((s, i) => s + i.qty, 0);
    // Sin descuento por par (2 piezas = el doble) no se anuncia ninguna promo.
    const bundles = model.priceDuo === model.priceSingle * 2 ? 0 : Math.floor(totalQty / 2);
    const remainder = totalQty - bundles * 2;
    const total = bundles * model.priceDuo + remainder * model.priceSingle;
    const naiveTotal = totalQty * model.priceSingle;
    const savings = naiveTotal - total;
    return { modelId, model, items, totalQty, bundles, remainder, total, naiveTotal, savings };
  });
  const totalQty = modelBreakdown.reduce((s, m) => s + m.totalQty, 0);
  const total = modelBreakdown.reduce((s, m) => s + m.total, 0);
  const naiveTotal = modelBreakdown.reduce((s, m) => s + m.naiveTotal, 0);
  const savings = modelBreakdown.reduce((s, m) => s + m.savings, 0);
  return { totalQty, total, naiveTotal, savings, modelBreakdown };
}
// Misma regla de promo 2x, pero para los renglones de un PEDIDO ya armado
// (items = [{ productId, modelId, name, qty, price }]). Se usa cuando el admin
// cambia cantidades de un pedido pendiente, o al aplicar la promo a un pedido
// que se calculó mal. Agrupa por MODELO (todos los sabores del mismo modelo
// suman juntos): por cada 2 piezas cobra el precio dúo, y la pieza suelta
// cobra el precio individual. Ej.: 4 -> 2 promos, 5 -> 2 promos + 1 individual.
function resolveItemModelId(item) {
  if (item.modelId) return item.modelId;
  const p = PRODUCTS.find((x) => x.id === item.productId)
    || (item.dbId != null ? PRODUCTS.find((x) => x.dbId === item.dbId) : null)
    || PRODUCTS.find((x) => x.name === item.name);
  return p ? p.modelId : null;
}
function computeItemsPricing(items) {
  const byModel = {};
  let subtotal = 0;
  let naiveTotal = 0;
  for (const it of items) {
    naiveTotal += it.price * it.qty;
    const model = MODELS.find((m) => m.id === resolveItemModelId(it));
    if (!model) { subtotal += it.price * it.qty; continue; } // sin modelo conocido: precio normal
    (byModel[model.id] = byModel[model.id] || { model, qty: 0 }).qty += it.qty;
  }
  let bundles = 0;
  for (const { model, qty } of Object.values(byModel)) {
    const b = Math.floor(qty / 2);
    bundles += b;
    subtotal += b * model.priceDuo + (qty % 2) * model.priceSingle;
  }
  return { subtotal, naiveTotal, savings: naiveTotal - subtotal, bundles };
}
function describeBundleBreakdown(pricing) {
  if (pricing.modelBreakdown.length === 0) return "";
  return pricing.modelBreakdown
    .map((mb) => {
      const parts = [];
      if (mb.bundles > 0) parts.push(`${mb.bundles} promo${mb.bundles > 1 ? "s" : ""} 2x${formatMoney(mb.model.priceDuo)}`);
      if (mb.remainder > 0) parts.push(`${mb.remainder} individual${mb.remainder > 1 ? "es" : ""} a ${formatMoney(mb.model.priceSingle)}`);
      return `${mb.model.name}: ${parts.join(" + ")}`;
    })
    .join(" · ");
}
function buildCartMessage(cartList, pricing, checkout) {
  const blocks = pricing.modelBreakdown.map((mb) => {
    const lines = mb.items.map((i) => `  - ${i.qty} x ${i.product.name}`);
    const parts = [];
    if (mb.bundles > 0) parts.push(`${mb.bundles} promo 2x${formatMoney(mb.model.priceDuo)}`);
    if (mb.remainder > 0) parts.push(`${mb.remainder} individual`);
    return `${mb.model.name}${mb.model.subtitle ? ` (${mb.model.subtitle})` : ""}:\n${lines.join("\n")}\n  Subtotal: ${formatMoney(mb.total)}${parts.length ? " (" + parts.join(" + ") + ")" : ""}`;
  });
  let message = `Hola, quiero hacer este pedido:\n\n${blocks.join("\n\n")}\n\nSubtotal: ${formatMoney(pricing.total)}`;
  const envio = checkout && typeof checkout.shippingCost === "number" ? checkout.shippingCost : null;
  const seguro = checkout && typeof checkout.insurance === "number" && checkout.insurance > 0 ? checkout.insurance : 0;
  const labelTotal = envio !== null || seguro > 0 ? "Total de productos" : "Total a pagar";
  if (checkout && checkout.creditUsed > 0) {
    // El mensaje de WhatsApp lleva el desglose para que quien atiende cobre
    // exactamente lo que el cliente vio en pantalla.
    message += `\nCrédito de recompensas aplicado (tope ${Math.round(CREDIT_MAX_PERCENT * 100)}%): -${formatMoney(checkout.creditUsed)}`;
    message += `\n${labelTotal}: ${formatMoney(checkout.toPay)}`;
  } else {
    message += `\n${labelTotal}: ${formatMoney(pricing.total)}`;
  }
  const baseProductos = checkout && checkout.creditUsed > 0 ? checkout.toPay : pricing.total;
  if (seguro > 0) {
    message += `\nComisión de seguro de producto (${checkout.insuranceQty} x ${formatMoney(checkout.insuranceRate)}): ${formatMoney(seguro)}`;
  }
  if (envio !== null) {
    message += `\nEnvío: ${formatMoney(envio)}`;
    message += `\nTOTAL A PAGAR (con envío${seguro > 0 ? " y seguro" : ""}): ${formatMoney(baseProductos + envio + seguro)}`;
  } else {
    if (seguro > 0) message += `\nTOTAL A PAGAR (con seguro, sin envío): ${formatMoney(baseProductos + seguro)}`;
    message += `\n\n(El costo de envío se cotiza aparte según la zona de entrega.)`;
  }
  if (checkout) {
    const methodLabel = PAYMENT_METHODS.find((m) => m.id === checkout.paymentMethod)?.label || checkout.paymentMethod;
    message += `\n\nMétodo de pago: ${methodLabel}`;
    message += `\n\nDirección de entrega:\n${checkout.address}`;
    if (checkout.addressConfirmed && checkout.addressMapsUrl) {
      message += `\nUbicación confirmada en Google Maps: ${checkout.addressMapsUrl}`;
    }
    if (checkout.reference && checkout.reference.trim()) {
      message += `\n\nReferencia del lugar: ${checkout.reference.trim()}`;
    }
  }
  return message;
}

/* ============================================================================
   UTILIDADES
============================================================================ */

function formatPoints(n) {
  return n.toLocaleString("es-MX");
}
// Deja solo dígitos, así "55 1234 5678", "5512345678" y "+52 55 1234 5678"
// se consideran el mismo teléfono. Es la llave que identifica a un cliente
// sin importar si compró por la página o por WhatsApp.
export function normalizePhone(phone) {
  return (phone || "").replace(/\D/g, "");
}
function findCustomerByPhone(customers, phone) {
  const norm = normalizePhone(phone);
  if (!norm) return null;
  return customers.find((c) => normalizePhone(c.phone) === norm) || null;
}
function formatMoney(n) {
  return `$${n.toLocaleString("es-MX")}`;
}
function formatDate(d) {
  const date = new Date(d + "T12:00:00");
  return date.toLocaleDateString("es-MX", { day: "numeric", month: "long" });
}
function rewardStatus(reward, balance) {
  if (!reward.active || reward.stock === 0) return "unavailable";
  if (balance >= reward.pointsCost) return "available";
  return "almost";
}

/* ============================================================================
   REPORTES PARA ADMINISTRADORES (agrega customers + orders, ambos ya en
   estado de la app). Con el estado actual (useState en memoria del navegador)
   esto solo agrega lo que ese navegador conoce — ver nota de arquitectura
   sobre backend al final del archivo para que estos números reflejen a TODOS
   los clientes reales, no solo la sesión local.
============================================================================ */
/* ============================================================================
   ESTADÍSTICAS POR DÍA + REPORTE EN EXCEL
   Se calculan agrupando los mismos pedidos confirmados por su fecha — el día
   de hoy siempre queda "al momento" porque se recalcula solo con cada pedido
   nuevo que se confirma, sin ningún cierre manual de por medio.
============================================================================ */
function computeDailyStats(customers, orders) {
  const allOrders = Object.entries(orders).flatMap(([customerId, list]) =>
    list.map((o) => ({ ...o, customerId }))
  );
  const confirmedOrders = allOrders.filter((o) => o.status === "Completado");

  const byDate = {};
  for (const o of confirmedOrders) {
    if (!byDate[o.date]) {
      byDate[o.date] = { date: o.date, orders: [], revenue: 0, units: 0, appOrders: 0, waOrders: 0, creditUsed: 0 };
    }
    const bucket = byDate[o.date];
    bucket.orders.push(o);
    bucket.revenue += o.total;
    bucket.creditUsed += o.creditUsed || 0;
    bucket.units += (o.items || []).reduce((s, i) => s + i.qty, 0);
    if (o.origin === "whatsapp") bucket.waOrders += 1; else bucket.appOrders += 1;
  }

  return Object.values(byDate).sort((a, b) => (a.date < b.date ? 1 : -1));
}

/* ----------------------------------------------------------------------------
   REPORTE DE VENTAS EN EXCEL — UNO SOLO, DE TODO EL PERIODO
   No se genera un archivo por venta: se juntan TODOS los pedidos confirmados
   del rango elegido (hoy, 7 días, mes, histórico o fechas personalizadas) en
   una sola hoja con el formato fijo del negocio:

     PEDIDO | PRODUCTO | PRECIO | REPARTIDOR | MÉTODO DE PAGO | INVERSIONES | GANANCIA | CLIENTE

   UN renglón por PEDIDO (aunque traiga varios modelos: todos van juntos en la
   celda PRODUCTO, ej. "1 IPLAY BOX + 2 GEEK 25"). Ganancia = Precio − Inversión
   (el repartidor se suma aparte en el total cobrado, no entra en la ganancia).
   Requiere la librería "xlsx" (SheetJS): npm install xlsx
---------------------------------------------------------------------------- */

const PAYMENT_LABEL = {
  efectivo: "Efectivo",
  transferencia: "Transferencia",
  terminal: "Terminal", // ya no se ofrece; se conserva solo para pedidos viejos en reportes
};
function paymentLabel(id) {
  if (!id) return "No registrado";
  return PAYMENT_LABEL[id] || id;
}

// Cómo se escribe cada método de pago en la hoja de ventas (igual que el Excel).
const PAYMENT_SHORT = { efectivo: "EFE", transferencia: "TRANSFER", terminal: "TERMINAL" };
function paymentShort(id) {
  if (!id) return "";
  return PAYMENT_SHORT[id] || String(id).toUpperCase();
}

// Nombre corto de cada modelo para la celda PRODUCTO del reporte. Si agregas
// un modelo nuevo y no está aquí, sale con su nombre completo en mayúsculas.
const MODEL_SHORT_NAME = {
  iplayxbox4000: "IPLAY BOX",
  iplayxboxpro15000: "IPLAY BOX PRO 15",
  iplayxboxpromax50000: "IPLAY 50",
  iplayburst45000: "IPLAY 45",
  iplaybigmax5000: "IPLAY 5K",
  iplaymax2500: "IPLAY MAX",
  wakasopro15000: "WAK 15",
  wakaburst36000: "WAK 36",
  geekbarpulse15000: "GEEK 15",
  geekbarpulsex25000: "GEEK 25",
  geekbarclear50000: "GEEK 50",
  geekbarmini1500: "MINI",
};
function modelShortKey(model, fallbackId) {
  return model ? modelCostKey(model) : fallbackId;
}

// Texto de la celda PRODUCTO. Un solo modelo: "2 WAK 15" (sin número si es 1).
// Varios modelos en el mismo pedido: "1 IPLAY BOX + 2 GEEK 25", todo en la misma
// celda para que siga contando como UN pedido. Los sabores se suman por modelo.
function productCellText(order) {
  const groups = [];
  for (const it of order.items || []) {
    const mid = resolveItemModelId(it);
    const key = mid || it.name;
    let g = groups.find((x) => x.key === key);
    if (!g) {
      const model = MODELS.find((m) => m.id === mid);
      const label = MODEL_SHORT_NAME[modelShortKey(model, mid)]
        || (model ? `${model.name} ${model.subtitle || ""}`.trim().toUpperCase() : String(it.name || "").toUpperCase());
      g = { key, label, qty: 0 };
      groups.push(g);
    }
    g.qty += it.qty;
  }
  if (groups.length === 0) return "";
  if (groups.length === 1) return groups[0].qty > 1 ? `${groups[0].qty} ${groups[0].label}` : groups[0].label;
  return groups.map((g) => `${g.qty} ${g.label}`).join(" + ");
}

// Un renglón del reporte = un pedido completo.
function reportRowForOrder(order, lines) {
  const productLines = lines.filter((l) => !l.isCredit);
  // El crédito de recompensas ya viene como renglón negativo: Precio = lo que
  // de verdad entró por los productos.
  const precio = lines.reduce((sum, l) => sum + l.charged, 0);
  const missingCost = productLines.some((l) => l.invest === null);
  const inversion = missingCost ? null : productLines.reduce((sum, l) => sum + l.invest, 0);
  return {
    producto: productCellText(order),
    precio,
    repartidor: typeof order.shippingCost === "number" ? order.shippingCost : null,
    metodo: paymentShort(order.paymentMethod),
    inversion,
    ganancia: inversion === null ? null : precio - inversion,
  };
}

// El total del pedido puede traer promo 2x, así que no siempre es la suma de
// precio × cantidad. Repartimos el total real entre los renglones en la misma
// proporción, para que la columna "Precio" sume exactamente lo que se cobró.
function orderLines(order) {
  const items = order.items || [];
  const gross = items.reduce((s, i) => s + i.price * i.qty, 0);
  // Se reparte el SUBTOTAL (antes del crédito de recompensas) para que el
  // precio de cada producto sea el precio real de venta. El crédito baja
  // aparte, en su propio renglón, para que se vea de dónde salió el descuento.
  const base = typeof order.subtotal === "number" ? order.subtotal : order.total;
  const factor = gross > 0 && typeof base === "number" ? base / gross : 1;
  let assigned = 0;
  return items.map((it, idx) => {
    const raw = it.price * it.qty * factor;
    // El último renglón absorbe el redondeo para que cuadre al peso.
    const charged = idx === items.length - 1
      ? Math.round((base ?? gross) - assigned)
      : Math.round(raw);
    assigned += charged;
    const mid = resolveItemModelId(it);
    const model = MODELS.find((m) => m.id === mid);
    const unitCost = modelCost(mid);
    const invest = unitCost === null ? null : unitCost * it.qty;
    return {
      product: model ? `${`${model.name} ${model.subtitle || ""}`.trim()} — ${it.name}` : it.name,
      qty: it.qty,
      charged,
      invest,
      profit: invest === null ? null : charged - invest,
      modelId: mid,
      modelName: model ? `${model.name} ${model.subtitle || ""}`.trim() : "Otro",
    };
  });
}

// Junta los pedidos confirmados del rango y devuelve todo lo que necesita el Excel.
function buildSalesReport(customers, orders, { from, to } = {}) {
  const all = Object.entries(orders).flatMap(([customerId, list]) =>
    list.map((o) => ({ ...o, customerId }))
  );
  const rows = all
    .filter((o) => o.status === "Completado")
    .filter((o) => (!from || o.date >= from) && (!to || o.date <= to))
    .sort((a, b) => (a.date === b.date ? (a.id > b.id ? 1 : -1) : a.date < b.date ? -1 : 1));

  const customerById = (id) => customers.find((c) => c.id === id);
  const report = rows.map((o, i) => {
    const lines = orderLines(o);
    if (o.creditUsed > 0) {
      // Renglón negativo: así la columna Precio sigue sumando exactamente lo
      // que entró a caja, y queda documentado que se usó una recompensa.
      lines.push({
        product: "Crédito de recompensas aplicado",
        qty: "",
        charged: -o.creditUsed,
        invest: null,
        profit: -o.creditUsed,
        modelId: null,
        modelName: "Crédito de recompensas",
        isCredit: true,
      });
    }
    return { label: `Pedido ${i + 1}`, order: o, customer: customerById(o.customerId), lines, row: reportRowForOrder(o, lines) };
  });

  const totals = report.reduce(
    (acc, r) => {
      for (const l of r.lines) {
        if (l.isCredit) { acc.revenue += l.charged; acc.credit += -l.charged; acc.profit += l.profit; continue; }
        acc.units += l.qty;
        acc.revenue += l.charged;
        if (l.invest !== null) { acc.invest += l.invest; acc.profit += l.profit; }
        else acc.missingCost = true;
      }
      return acc;
    },
    { units: 0, revenue: 0, invest: 0, profit: 0, credit: 0, missingCost: false }
  );

  return { report, totals, count: report.length };
}

function exportSalesReport(customers, orders, { from, to, rangeLabel } = {}) {
  const { report, totals } = buildSalesReport(customers, orders, { from, to });
  const generated = new Date();

  // ---- Hoja principal: formato fijo del negocio, un renglón por PEDIDO ----
  const HEADERS = ["PEDIDO", "PRODUCTO", "PRECIO", "REPARTIDOR", "MÉTODO DE PAGO", "INVERSIONES", "GANANCIA", "CLIENTE"];
  const sumOf = (arr) => arr.reduce((acc, v) => acc + (typeof v === "number" ? v : 0), 0);
  const tPrecio = sumOf(report.map((r) => r.row.precio));
  const tRepartidor = sumOf(report.map((r) => r.row.repartidor));
  const tInversion = sumOf(report.map((r) => r.row.inversion));
  const tGanancia = sumOf(report.map((r) => r.row.ganancia));
  const anyMissingCost = report.some((r) => r.row.inversion === null);

  const aoa = [
    HEADERS,
    ...report.map((r) => [
      r.label.toUpperCase(),
      r.row.producto,
      r.row.precio,
      r.row.repartidor === null ? "" : r.row.repartidor,
      r.row.metodo,
      r.row.inversion === null ? "—" : r.row.inversion,
      r.row.ganancia === null ? "—" : r.row.ganancia,
      r.customer?.name || "", // nombre del cliente, alineado con su pedido
    ]),
    ["", "", tPrecio, tRepartidor, "", tInversion, tGanancia, ""], // totales de cada columna
    ["", "", tPrecio + tRepartidor],                            // total cobrado: productos + repartidor
  ];
  if (anyMissingCost) {
    aoa.push([]);
    aoa.push(["NOTA", "Hay modelos sin inversión capturada (—). No suman en INVERSIONES ni en GANANCIA."]);
  }

  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  sheet["!cols"] = [{ wch: 12 }, { wch: 40 }, { wch: 11 }, { wch: 13 }, { wch: 17 }, { wch: 14 }, { wch: 13 }, { wch: 26 }];
  sheet["!rows"] = [{ hpt: 34 }];

  // Colores del Excel original (encabezado verde, columna de pedido amarilla,
  // renglones en azul claro alternado). Los estilos de celda solo se escriben
  // con "xlsx-js-style" (misma librería, con estilos); con "xlsx" a secas el
  // archivo sale igual de ordenado pero sin colores.
  const thin = { style: "thin", color: { rgb: "8EA9DB" } };
  const border = { top: thin, bottom: thin, left: thin, right: thin };
  const nOrders = report.length;
  for (let r = 0; r < Math.min(aoa.length, nOrders + 3); r++) {
    for (let c = 0; c < 8; c++) {
      const ref = XLSX.utils.encode_cell({ r, c });
      if (!sheet[ref]) sheet[ref] = { t: "s", v: "" };
      const cell = sheet[ref];
      const isNum = c === 2 || c === 3 || c === 5 || c === 6;
      if (r === 0) {
        cell.s = {
          fill: { patternType: "solid", fgColor: { rgb: "70AD47" } },
          font: { bold: true, sz: 12, color: { rgb: "FFFFFF" } },
          alignment: { horizontal: "center", vertical: "center", wrapText: true },
          border,
        };
      } else if (r <= nOrders) {
        cell.s = {
          fill: { patternType: "solid", fgColor: { rgb: c === 0 ? "FFFF00" : r % 2 === 1 ? "D9E1F2" : "FFFFFF" } },
          font: { sz: 11 },
          alignment: { horizontal: isNum ? "right" : "left", vertical: "center" },
          border,
        };
      } else {
        cell.s = {
          fill: { patternType: "solid", fgColor: { rgb: "D9E1F2" } },
          font: { bold: true, sz: 11 },
          alignment: { horizontal: isNum ? "right" : "left", vertical: "center" },
          border,
        };
      }
    }
  }

  // Segunda hoja: resumen por modelo y por método de pago, para ver de un
  // vistazo qué se movió y cómo pagó la gente.
  const byModel = {};
  const byPayment = {};
  for (const r of report) {
    const pm = paymentLabel(r.order.paymentMethod);
    for (const l of r.lines) {
      if (l.isCredit) { (byPayment[pm] ||= { orders: 0, revenue: 0 }).revenue += l.charged; continue; }
      const m = (byModel[l.modelName] ||= { units: 0, revenue: 0, invest: 0, profit: 0 });
      m.units += l.qty; m.revenue += l.charged;
      if (l.invest !== null) { m.invest += l.invest; m.profit += l.profit; }
      const p = (byPayment[pm] ||= { orders: 0, revenue: 0 });
      p.revenue += l.charged;
    }
    (byPayment[pm] ||= { orders: 0, revenue: 0 }).orders += 1;
  }

  const summary = XLSX.utils.aoa_to_sheet([
    ["Resumen del periodo"],
    ["Periodo", rangeLabel || "Histórico completo"],
    [],
    ["Pedidos", report.length],
    ["Piezas vendidas", totals.units],
    ["Venta total (lo que entró)", totals.revenue],
    ["Repartidor (envíos cobrados)", tRepartidor],
    ["Total cobrado (productos + repartidor)", totals.revenue + tRepartidor],
    ["Crédito de recompensas aplicado", totals.credit],
    ["Inversión total", totals.invest],
    ["Ganancia total", totals.profit],
    ["Ticket promedio", report.length ? Math.round(totals.revenue / report.length) : 0],
    [],
    ["Por modelo", "Piezas", "Venta", "Inversión", "Ganancia"],
    ...Object.entries(byModel)
      .sort((a, b) => b[1].revenue - a[1].revenue)
      .map(([name, v]) => [name, v.units, v.revenue, v.invest, v.profit]),
    [],
    ["Por método de pago", "Pedidos", "Venta"],
    ...Object.entries(byPayment).map(([name, v]) => [name, v.orders, v.revenue]),
  ]);
  summary["!cols"] = [{ wch: 30 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 12 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, "Ventas");
  XLSX.utils.book_append_sheet(wb, summary, "Resumen");

  const stamp = to && from === to ? from : `${from || "inicio"}_a_${to || localDateStr(generated)}`;
  XLSX.writeFile(wb, `reporte-ventas-${stamp}.xlsx`);
  return report.length;
}

function computeAdminStats(customers, orders) {
  const allOrders = Object.entries(orders).flatMap(([customerId, list]) =>
    list.map((o) => ({ ...o, customerId }))
  );
  // Solo lo confirmado cuenta como venta real — un pedido "Pendiente" todavía
  // puede cambiar o cancelarse en WhatsApp, así que no debe inflar ingresos,
  // ticket promedio ni popularidad de modelos/sabores.
  const confirmedOrders = allOrders.filter((o) => o.status === "Completado");
  const pendingOrders = allOrders.filter((o) => o.status === "Pendiente");
  const customerById = (id) => customers.find((c) => c.id === id);

  const totalRevenue = customers.reduce((s, c) => s + (c.totalSpent || 0), 0);
  const totalOrders = confirmedOrders.length;
  const avgOrderValue = totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;
  const pointsOutstanding = customers.reduce((s, c) => s + (c.pointsBalance || 0), 0);
  const avgPurchasesPerCustomer = customers.length > 0
    ? (customers.reduce((s, c) => s + (c.totalPurchases || 0), 0) / customers.length)
    : 0;
  const avgLTV = customers.length > 0 ? Math.round(totalRevenue / customers.length) : 0;
  const totalUnitsSold = confirmedOrders.reduce((s, o) => s + (o.items || []).reduce((s2, it) => s2 + it.qty, 0), 0);
  const avgUnitsPerOrder = totalOrders > 0 ? (totalUnitsSold / totalOrders) : 0;

  const topCustomers = [...customers]
    .sort((a, b) => (b.totalSpent || 0) - (a.totalSpent || 0))
    .slice(0, 5);

  const membershipBreakdown = customers.reduce((acc, c) => {
    acc[c.membershipLevel] = (acc[c.membershipLevel] || 0) + 1;
    return acc;
  }, {});

  const modelQty = {};
  const flavorQty = {};
  const modelBuyers = {}; // modelId -> [{ customerName, date, qty, flavor }]
  const flavorBuyers = {}; // flavorName -> [{ customerName, date, qty }]
  for (const o of confirmedOrders) {
    const customerName = customerById(o.customerId)?.name || "Cliente";
    for (const item of o.items || []) {
      if (item.modelId) {
        modelQty[item.modelId] = (modelQty[item.modelId] || 0) + item.qty;
        (modelBuyers[item.modelId] ||= []).push({ customerName, date: o.date, qty: item.qty, flavor: item.name });
      }
      flavorQty[item.name] = (flavorQty[item.name] || 0) + item.qty;
      (flavorBuyers[item.name] ||= []).push({ customerName, date: o.date, qty: item.qty });
    }
  }
  const modelPopularity = Object.entries(modelQty)
    .map(([modelId, qty]) => ({ model: MODELS.find((m) => m.id === modelId), qty, buyers: modelBuyers[modelId] }))
    .filter((r) => r.model)
    .sort((a, b) => b.qty - a.qty);
  const flavorPopularity = Object.entries(flavorQty)
    .map(([name, qty]) => ({ name, qty, buyers: flavorBuyers[name] }))
    .sort((a, b) => b.qty - a.qty);

  const maxModelQty = modelPopularity.length > 0 ? modelPopularity[0].qty : 0;
  const maxFlavorQty = flavorPopularity.length > 0 ? flavorPopularity[0].qty : 0;

  // Canal de venta: pedidos sin "origin" son de antes de tener este campo y
  // se cuentan como "app" (nacieron del carrito de la página).
  const appOrders = confirmedOrders.filter((o) => (o.origin || "app") === "app");
  const whatsappOrders = confirmedOrders.filter((o) => o.origin === "whatsapp");
  const channelBreakdown = {
    app: { orders: appOrders.length, revenue: appOrders.reduce((s, o) => s + o.total, 0) },
    whatsapp: { orders: whatsappOrders.length, revenue: whatsappOrders.reduce((s, o) => s + o.total, 0) },
  };

  // Clientes "Sin registrar": nacieron de una venta manual y todavía no
  // reclaman su cuenta en la página. Es la cola de trabajo de migración.
  const provisionalCustomers = customers
    .filter((c) => c.status === "provisional")
    .sort((a, b) => (b.totalSpent || 0) - (a.totalSpent || 0));

  return {
    totalCustomers: customers.length,
    totalRevenue, totalOrders, avgOrderValue, pointsOutstanding, avgPurchasesPerCustomer,
    avgLTV, totalUnitsSold, avgUnitsPerOrder,
    topCustomers, membershipBreakdown, modelPopularity, flavorPopularity, maxModelQty, maxFlavorQty,
    pendingOrders, allOrders, channelBreakdown, provisionalCustomers,
  };
}

/* ============================================================================
   ÍCONOS DE PRODUCTO/RECOMPENSA (ilustraciones simples en SVG, sin dependencias)
============================================================================ */
function ArtIcon({ kind, className }) {
  const common = { className, strokeWidth: 1.5 };
  switch (kind) {
    case "cash": return <Sparkles {...common} />;
    case "headphones": return <div className={className} style={{ fontSize: 28 }}>🎧</div>;
    case "airpods": return <div className={className} style={{ fontSize: 28 }}>🎧</div>;
    case "speaker": return <div className={className} style={{ fontSize: 28 }}>🔊</div>;
    case "credit": return <div className={className} style={{ fontSize: 28 }}>💳</div>;
    case "thermos": return <div className={className} style={{ fontSize: 28 }}>🧴</div>;
    case "kit": return <div className={className} style={{ fontSize: 28 }}>🎁</div>;
    case "vape": return null;
    case "bag": return <div className={className} style={{ fontSize: 28 }}>☕</div>;
    case "box": return <div className={className} style={{ fontSize: 28 }}>📦</div>;
    case "mug": return <div className={className} style={{ fontSize: 28 }}>🍵</div>;
    case "sub": return <div className={className} style={{ fontSize: 28 }}>📬</div>;
    default: return <Gift {...common} />;
  }
}

/* ============================================================================
   COMPONENTE PRINCIPAL
============================================================================ */

export default function CustomerHub() {
  const sitePaused = useSitePaused();
  const [customers, setCustomers] = useState(INITIAL_CUSTOMERS);
  const [transactions, setTransactions] = useState(INITIAL_TRANSACTIONS);
  const [orders, setOrders] = useState(INITIAL_ORDERS);
  const [redemptions, setRedemptions] = useState(INITIAL_REDEMPTIONS);
  const [referrals, setReferrals] = useState(INITIAL_REFERRALS);
  const [referralFriends, setReferralFriends] = useState({}); // invitados reales, por cliente (desde Supabase)
  const [stockLevels, setStockLevels] = useState(INITIAL_STOCK);
  // MODELS/PRODUCTS son arreglos de módulo (no estado de React), así que
  // mutarlos (agregar/renombrar/borrar un modelo o un sabor) no dispara un
  // repintado por sí solo. Este contador es la señal: cada vez que sube,
  // los componentes que leen MODELS/PRODUCTS (el editor de productos, el
  // catálogo, stock, venta manual) se vuelven a dibujar con los datos ya
  // actualizados.
  const [catalogVersion, setCatalogVersion] = useState(0);
  const bumpCatalog = () => setCatalogVersion((v) => v + 1);

  // Upsells: se leen al abrir la página y otra vez al entrar al carrito, para
  // respetar lo último que se habilitó o deshabilitó en el panel.
  const [upsellError, setUpsellError] = useState(null);
  const [upsellOffer, setUpsellOffer] = useState(null); // upsells de la ventana abierta
  const upsellSeenRef = useRef(false); // ya se mostró en ESTA compra
  async function refreshUpsells() {
    const r = await syncUpsells();
    setUpsellError(r.ok ? null : r.error);
    if (r.ok) {
      setStockLevels((s) => ({ ...s, ...r.stock }));
      bumpCatalog();
    }
    return r;
  }

  // Código de referido con el que llegó la visita (de la URL o de una visita
  // anterior guardada). Se "gasta" al registrarse: ahí se convierte en el
  // vínculo permanente `referredBy` del cliente nuevo.
  const [pendingReferral, setPendingReferral] = useState(null);

  // Sesión de administrador: separada por completo de currentUser (un cliente
  // logueado NUNCA es automáticamente administrador). Vive en sessionStorage
  // para no pedir el código en cada clic, pero se pierde al cerrar la pestaña.
  const [adminAuthed, setAdminAuthed] = useState(() => {
    try { return sessionStorage.getItem(ADMIN_SESSION_KEY) === "1"; } catch (e) { return false; }
  });
  function grantAdminAccess() {
    setAdminAuthed(true);
    try { sessionStorage.setItem(ADMIN_SESSION_KEY, "1"); } catch (e) { /* ignorar */ }
  }
  function revokeAdminAccess() {
    setAdminAuthed(false);
    try { sessionStorage.removeItem(ADMIN_SESSION_KEY); } catch (e) { /* ignorar */ }
    signOutAdmin();
    navigate("landing");
  }

  const [currentUserId, setCurrentUserId] = useState(null);
  const [view, setView] = useState("landing");
  const [history, setHistory] = useState([]);
  const [selectedProductId, setSelectedProductId] = useState(null);
  const [redeemModal, setRedeemModal] = useState(null); // { rewardId, step: 'confirm'|'success', code }
  const [toast, setToast] = useState(null);
  const [pointsFilter, setPointsFilter] = useState("all");
  const [menuOpen, setMenuOpen] = useState(false);
  const [authIntent, setAuthIntent] = useState(null); // where to go after login
  const [cart, setCart] = useState({}); // { productId: qty }
  const [checkoutInfo, setCheckoutInfo] = useState({ paymentMethod: "", address: "", addressPlaceId: "", addressLat: null, addressLng: null, addressMapsUrl: "", addressConfirmed: false, reference: "", useCredit: true });
  const [lastOrder, setLastOrder] = useState(null);
  const [catalogTab, setCatalogTab] = useState(MODELS[0].id);
  const [ageVerified, setAgeVerified] = useState(() => {
    try { return localStorage.getItem("ch_age_verified") === "1"; } catch { return false; }
  });
  const [ageDenied, setAgeDenied] = useState(false);

  function confirmAge(isAdult) {
    if (isAdult) {
      try { localStorage.setItem("ch_age_verified", "1"); } catch {}
      setAgeDenied(false);
      setAgeVerified(true);
    } else {
      setAgeDenied(true);
    }
  }

  const currentUser = customers.find((c) => c.id === currentUserId) || null;

  function navigate(next) {
    setHistory((h) => [...h, view]);
    setView(next);
    setMenuOpen(false);
    window.scrollTo?.(0, 0);
  }
  function goBack() {
    setHistory((h) => {
      if (h.length === 0) { setView("dashboard"); return h; }
      const copy = [...h];
      const prev = copy.pop();
      setView(prev);
      return copy;
    });
  }

  function showToast(msg, ms = 2200) {
    setToast(msg);
    window.clearTimeout(showToast._t);
    showToast._t = window.setTimeout(() => setToast(null), ms);
  }

  const PROTECTED = ["dashboard", "pointsHistory", "orders", "referrals", "profile", "myRewards"];

  function requireAuth(target) {
    if (currentUser) { navigate(target); return; }
    setAuthIntent(target);
    navigate("login");
  }

  /* ------------------------------------------------------------------
     SEGUIMIENTO DE REFERIDOS — paso 1: detectar con quién llegó la visita.
     Corre una sola vez al abrir la página. Si la URL trae ?ref=CODIGO
     (o /r/CODIGO) lo guarda; si no, recupera el de una visita anterior.
     A partir de aquí el código viaja con la persona hasta que se registra,
     aunque navegue por el catálogo, cierre la pestaña y vuelva mañana.
  ------------------------------------------------------------------ */
  useEffect(() => {
    const fromUrl = readReferralFromUrl();
    if (fromUrl) { storeReferral(fromUrl); setPendingReferral(fromUrl); return; }
    const stored = loadStoredReferral();
    if (stored) setPendingReferral(stored);
  }, []);

  // Segunda puerta oculta, para quien prefiera un enlace directo en vez del
  // toque en el logo: abrir la página con ?staff=1 lleva a pedir el código,
  // sin pasar por el menú ni por ninguna pantalla de cliente.
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get("staff") === "1") setView("adminGate");
    } catch (e) { /* entorno sin window/URL */ }
  }, []);

  // Recargar el panel de admin no debe pedir correo y contraseña otra vez: la
  // sesión real de Supabase ya está guardada en el navegador. Si venías del
  // panel (o abres el enlace ?staff=1) y esa sesión sigue siendo de un
  // administrador, se abre directo el panel. Si ya no es válida, se limpia la
  // marca local para no mostrar un panel sin permisos reales.
  useEffect(() => {
    let wantsAdmin = false;
    try {
      wantsAdmin = sessionStorage.getItem(ADMIN_SESSION_KEY) === "1" ||
        new URL(window.location.href).searchParams.get("staff") === "1";
    } catch (e) { /* sin window/URL */ }
    if (!wantsAdmin) return;
    let active = true;
    hasActiveAdminSession().then((ok) => {
      if (!active) return;
      if (ok) {
        grantAdminAccess();
        setView("admin");
      } else {
        setAdminAuthed(false);
        try { sessionStorage.removeItem(ADMIN_SESSION_KEY); } catch (e) { /* ignorar */ }
      }
    });
    return () => { active = false; };
  }, []);

  // El dueño del código, si existe y es una cuenta activa. Antes esto se
  // buscaba solo entre los clientes de ejemplo ya cargados en memoria; ahora
  // se pregunta de verdad a Supabase, porque el dueño del código puede ser
  // cualquier cliente real, no solo uno que ya hayamos cargado en esta sesión.
  const [referrer, setReferrer] = useState(null);
  useEffect(() => {
    let active = true;
    if (!pendingReferral) { setReferrer(null); return; }
    findReferrerByCode(pendingReferral).then((r) => { if (active) setReferrer(r); });
    return () => { active = false; };
  }, [pendingReferral]);

  /* ------------------------------------------------------------------
     SEGUIMIENTO DE REFERIDOS — paso 3: pagar el premio.
     Se dispara en la PRIMERA compra confirmada del invitado, venga de la
     página o de una venta manual por WhatsApp. `referralRewarded` garantiza
     que se pague una sola vez en la vida de esa cuenta.
  ------------------------------------------------------------------ */
  async function awardReferralIfFirstPurchase(customerId, dbId) {
    const invitee = customers.find((c) => c.id === customerId);
    if (!invitee || !invitee.referredBy || invitee.referralRewarded) return;
    const clienteDbId = dbId ?? invitee.dbId;
    if (clienteDbId == null) return;

    // La regla real vive en la base (primera compra confirmada, una sola vez):
    // así el premio se guarda de verdad para los dos y no se puede repetir.
    const result = await awardReferralInDb(clienteDbId, REFERRAL_POINTS_REFERRER, REFERRAL_POINTS_REFERRED);
    if (result.error) { console.warn("awardReferral:", result.error); showToast("⚠️ " + result.error, 7000); return; }
    if (!result.awarded) return;

    setCustomers((cs) => cs.map((c) => {
      if (c.dbId != null && c.dbId === result.referrerId) return { ...c, pointsBalance: c.pointsBalance + REFERRAL_POINTS_REFERRER };
      if (c.id === customerId) return { ...c, pointsBalance: c.pointsBalance + REFERRAL_POINTS_REFERRED, referralRewarded: true };
      return c;
    }));
    showToast(`Referido acreditado: +${REFERRAL_POINTS_REFERRER} pts para ${result.referrerName || "el referidor"}`, 4000);
  }

  // Mete (o actualiza) un cliente real de Supabase dentro del mismo arreglo
  // `customers` que ya usaba toda la app — así el resto del código (puntos,
  // pedidos, referidos) no nota ninguna diferencia entre un cliente de
  // ejemplo y uno real.
  function upsertLocalCustomer(customer) {
    setCustomers((cs) => {
      const idx = cs.findIndex((c) => c.id === customer.id);
      if (idx === -1) return [...cs, customer];
      const copy = [...cs];
      copy[idx] = { ...copy[idx], ...customer };
      return copy;
    });
    setTransactions((t) => ({ ...t, [customer.id]: t[customer.id] || [] }));
    setOrders((o) => ({ ...o, [customer.id]: o[customer.id] || [] }));
    setRedemptions((r) => ({ ...r, [customer.id]: r[customer.id] || [] }));
    setReferrals((r) => ({ ...r, [customer.id]: r[customer.id] || { invited: 0 } }));
  }

  // Trae TODOS los pedidos reales (pendientes y completados, de cualquier
  // cliente, hechos desde cualquier dispositivo) directo de Supabase y los
  // mete al mismo estado `orders`/`customers` que ya usaba toda la app. Sin
  // esto, "Pedidos por confirmar", el historial y las estadísticas del panel
  // solo mostraban lo que había pasado en la pestaña donde se confirmó cada
  // pedido — vacío en cualquier otro dispositivo o después de recargar.
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [rewardsToDeliver, setRewardsToDeliver] = useState([]);
  const [adminSoundOn, setAdminSoundOn] = useState(() => {
    try { return window.localStorage.getItem("king_admin_sound") !== "off"; } catch (e) { return true; }
  });
  const adminSoundRef = useRef(adminSoundOn);
  adminSoundRef.current = adminSoundOn;
  function toggleAdminSound() {
    const next = !adminSoundOn;
    setAdminSoundOn(next);
    try { window.localStorage.setItem("king_admin_sound", next ? "on" : "off"); } catch (e) { /* ok */ }
    if (next) { unlockBell(); playBell(1); }
  }
  const seenPendingRef = useRef(null);      // ids de pedidos pendientes ya vistos (null = aún no se ha cargado nada)
  const seenRewardsRef = useRef(null);      // ídem para recompensas por entregar
  const refreshingRef = useRef(false);      // evita dos lecturas al mismo tiempo
  const [newOrdersBadge, setNewOrdersBadge] = useState(0);
  async function refreshOrdersFromSupabase({ silent = false } = {}) {
    if (refreshingRef.current) return { ok: true, skipped: true };
    refreshingRef.current = true;
    if (!silent) setOrdersLoading(true);
    const result = await loadOrdersWithCustomers();
    const pendingRewards = await loadPendingRedemptions();
    if (pendingRewards.ok) setRewardsToDeliver(pendingRewards.items);
    if (!silent) setOrdersLoading(false);
    refreshingRef.current = false;
    if (result.error) { console.warn("refreshOrdersFromSupabase:", result.error); return result; }
    result.orders = await attachShippingCosts(result.orders); // trae pedidos.shipping_cost

    // Aviso de pedidos nuevos: compara contra lo ya visto. La primera lectura
    // solo memoriza (no suena por pedidos que ya estaban ahí).
    const pendingNow = new Set(result.orders.filter((o) => o.status === "Pendiente").map((o) => o.dbOrderId));
    const rewardsNow = new Set((pendingRewards.ok ? pendingRewards.items : []).map((r) => r.dbId));
    if (seenPendingRef.current !== null) {
      const freshOrders = [...pendingNow].filter((id) => !seenPendingRef.current.has(id)).length;
      const freshRewards = seenRewardsRef.current ? [...rewardsNow].filter((id) => !seenRewardsRef.current.has(id)).length : 0;
      if (freshOrders + freshRewards > 0) {
        setNewOrdersBadge((n) => n + freshOrders + freshRewards);
        if (adminSoundRef.current) playBell(3);
        showToast(freshOrders > 0
          ? `🔔 ${freshOrders === 1 ? "Pedido nuevo" : freshOrders + " pedidos nuevos"} por confirmar`
          : "🔔 Nueva recompensa por entregar", 6000);
      }
    }
    seenPendingRef.current = pendingNow;
    seenRewardsRef.current = rewardsNow;

    for (const customer of result.customers) upsertLocalCustomer(customer);

    setOrders((prev) => {
      const next = { ...prev };
      const byCustomer = {};
      for (const order of result.orders) (byCustomer[order.customerId] ||= []).push(order);
      for (const [customerId, dbOrders] of Object.entries(byCustomer)) {
        const dbIds = new Set(dbOrders.map((o) => o.dbOrderId));
        // Conserva cualquier pedido que solo exista en esta pestaña (por
        // ejemplo, uno que se intentó guardar en Supabase y falló) — nunca lo
        // borra, solo evita duplicarlo una vez que ya se sincronizó.
        const localOnly = (prev[customerId] || []).filter((o) => o.dbOrderId == null ? !o.synced : !dbIds.has(o.dbOrderId));
        next[customerId] = [...dbOrders, ...localOnly];
      }
      return next;
    });
    return { ok: true, diag: result.diag };
  }

  async function markRewardDelivered(canjeDbId) {
    const r = await markRedemptionFulfilled(canjeDbId);
    if (r.error) return r;
    setRewardsToDeliver((list) => list.filter((x) => x.dbId !== canjeDbId));
    showToast("Recompensa marcada como entregada");
    return { ok: true };
  }

  // Se carga sola apenas se entra al panel de admin (incluyendo cuando la
  // sesión de admin ya venía guardada de antes y la pantalla abre directo en
  // "admin" tras recargar) — así el admin nunca tiene que adivinar si lo que
  // ve es la realidad o solo lo que pasó en su propia pestaña.
  useEffect(() => {
    if (adminAuthed) refreshOrdersFromSupabase();
  }, [adminAuthed]);

  // Refresco automático del panel: cada ADMIN_POLL_MS revisa Supabase sin
  // mostrar "Actualizando…", y al volver a la pestaña revisa de inmediato.
  useEffect(() => {
    if (!adminAuthed) { seenPendingRef.current = null; seenRewardsRef.current = null; return; }
    const unlock = () => unlockBell();
    window.addEventListener("pointerdown", unlock, { once: true });
    const timer = window.setInterval(() => refreshOrdersFromSupabase({ silent: true }), ADMIN_POLL_MS);
    const onVisible = () => { if (!document.hidden) refreshOrdersFromSupabase({ silent: true }); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pointerdown", unlock);
    };
  }, [adminAuthed]);

  // Número de pedidos nuevos en el título de la pestaña (se limpia al mirar el panel).
  useEffect(() => {
    const base = "The King Shop";
    document.title = newOrdersBadge > 0 ? `(${newOrdersBadge}) 🔔 ${base}` : base;
  }, [newOrdersBadge]);
  useEffect(() => {
    if (view === "admin" && newOrdersBadge > 0 && !document.hidden) {
      const t = window.setTimeout(() => setNewOrdersBadge(0), 4000);
      return () => window.clearTimeout(t);
    }
  }, [view, newOrdersBadge]);

  // Al abrir la app: si el navegador ya tenía una sesión iniciada (no cerró
  // sesión la última vez), la recuperamos solos, sin que tenga que volver a
  // escribir su correo y contraseña.
  useEffect(() => {
    let active = true;
    getActiveSessionCustomer().then((customer) => {
      if (!active || !customer) return;
      upsertLocalCustomer(customer);
      setCurrentUserId(customer.id);
      // Antes solo se guardaba el id y la vista se quedaba en "landing" (la
      // pantalla de invitado con Iniciar sesión / Crear cuenta), aunque la
      // sesión sí estuviera restaurada — por eso el saludo del header salía
      // bien pero el contenido se veía como si no hubiera sesión. Si al
      // restaurar la sesión seguimos en esa pantalla de bienvenida, mandamos
      // directo al panel del cliente.
      setView((v) => (v === "landing" ? "dashboard" : v));
    });
    return () => { active = false; };
  }, []);

  // Historial real del cliente: al abrir la app con sesión, al iniciar sesión
  // y justo después de guardar un pedido nuevo. Sin esto "Mis pedidos" solo
  // mostraba lo hecho en esa misma pestaña y quedaba vacío al recargar.
  async function refreshMyOrders(customerId) {
    const result = await loadMyOrders();
    if (result.error) { console.warn("refreshMyOrders:", result.error); return; }
    const myOrders = await attachShippingCosts(result.orders); // trae pedidos.shipping_cost
    setOrders((prev) => {
      const dbIds = new Set(myOrders.map((o) => o.dbOrderId));
      const localOnly = (prev[customerId] || []).filter((o) => o.dbOrderId == null ? !o.synced : !dbIds.has(o.dbOrderId));
      return { ...prev, [customerId]: [...myOrders, ...localOnly] };
    });
  }

  // Movimientos de puntos y canjes/crédito reales del cliente, más su perfil
  // (puntos actuales). Todo viene de Supabase: lo local solo es un reflejo.
  async function refreshMyAccount(customerId) {
    const [rd, tx, profile, rf] = await Promise.all([loadMyRedemptions(), loadMyTransactions(), getActiveSessionCustomer(), loadMyReferrals()]);
    if (rf.error) console.warn("refreshMyAccount:", rf.error);
    else setReferralFriends((f) => ({ ...f, [customerId]: rf.friends }));
    if (rd.error) console.warn("refreshMyAccount:", rd.error);
    else setRedemptions((r) => ({ ...r, [customerId]: rd.redemptions }));
    if (tx.error) console.warn("refreshMyAccount:", tx.error);
    else setTransactions((t) => ({ ...t, [customerId]: tx.transactions }));
    if (profile && profile.id === customerId) upsertLocalCustomer(profile);
  }

  useEffect(() => {
    if (currentUser?.dbId) { refreshMyOrders(currentUser.id); refreshMyAccount(currentUser.id); }
  }, [currentUser?.id, currentUser?.dbId]);

  useEffect(() => {
    if (view === "checkout" && !currentUser) requireAuth("checkout");
  }, [view, currentUser]);

  function handleLogin(customerId) {
    setCurrentUserId(customerId);
    showToast(`Bienvenido, ${customers.find((c) => c.id === customerId)?.name}`);
    setHistory([]);
    setView(authIntent || "dashboard");
    setAuthIntent(null);
  }

  // Login real: verifica correo y contraseña contra Supabase Auth. Regresa
  // { error } si algo falla, para que la pantalla de login lo muestre.
  async function handleAuthLogin({ email, password }) {
    const result = await signInCustomer({ email, password });
    if (result.error) return { error: result.error };
    upsertLocalCustomer(result.customer);
    handleLogin(result.customer.id);
  }

  async function handleLogout() {
    await signOutCustomer();
    setCurrentUserId(null);
    setHistory([]);
    setView("landing");
  }

  // Registro real: crea la cuenta en Supabase Auth y su renglón en
  // `clientes` (o reclama uno provisional que ya existía por una venta
  // manual con ese mismo teléfono). Regresa { error } si algo falla.
  async function handleRegister(form) {
    const referrerCode = referrer?.code || null;
    const result = await registerCustomer({
      name: form.name, phone: form.phone, email: form.email, password: form.password,
      referrerCode,
    });
    if (result.error) return { error: result.error };

    if (result.needsEmailConfirmation) {
      showToast("Cuenta creada. Revisa tu correo para confirmarla antes de iniciar sesión.");
      navigate("login");
      return;
    }

    upsertLocalCustomer(result.customer);
    if (referrerCode) {
      clearStoredReferral();
      setPendingReferral(null);
      showToast(`Te invitó ${referrer?.name || ""} — sus puntos se acreditan con tu primera compra`);
    }
    setCurrentUserId(result.customer.id);
    setHistory([]);
    const backTo = authIntent;
    setAuthIntent(null);
    setView(backTo || "onboarding");
  }


  function changeCartQty(productId, delta) {
    setCart((c) => {
      const current = c[productId] || 0;
      const cap = stockLevels[productId] ?? 0;
      const next = delta > 0 ? Math.min(cap, current + delta) : Math.max(0, current + delta);
      const copy = { ...c };
      if (next === 0) delete copy[productId]; else copy[productId] = next;
      return copy;
    });
  }
  // Igual que changeCartQty pero con confirmación visual — se usa en el catálogo,
  // donde se puede sumar cantidad de varios sabores sin entrar al detalle de cada uno.
  function changeCartQtyWithToast(productId, delta) {
    changeCartQty(productId, delta);
    if (delta > 0) {
      const product = PRODUCTS.find((p) => p.id === productId);
      const newQty = (cart[productId] || 0) + delta;
      showToast(`Añadiste ${product?.name} · ahora llevas ${newQty} en tu pedido`);
    }
  }
  const cartList = useMemo(
    () => Object.entries(cart).map(([id, qty]) => ({ product: PRODUCTS.find((p) => p.id === id), qty })).filter((i) => i.product && i.qty > 0),
    [cart, catalogVersion]
  );
  const cartCount = cartList.reduce((s, i) => s + i.qty, 0);
  const cartPricing = useMemo(() => computeCartPricing(cartList), [cartList]);

  useEffect(() => {
    if (view === "landing" || view === "cart" || view === "admin") refreshUpsells();
  }, [view]);
  // Carrito vacío = compra terminada (o empezada de cero): la siguiente compra
  // vuelve a ofrecer los upsells, sin importar lo que eligió antes.
  useEffect(() => { if (cartCount === 0) upsellSeenRef.current = false; }, [cartCount]);

  function startCheckout() {
    const offer = upsellSeenRef.current ? [] : offerableUpsells(stockLevels, cart);
    if (offer.length > 0) { setUpsellOffer(offer); return; }
    requireAuth("checkout");
  }
  // selection = { productId: cantidad }, vacío si a todo dijo "Por ahora no".
  function finishUpsell(selection) {
    const chosen = Object.entries(selection).filter(([, qty]) => qty > 0);
    for (const [productId, qty] of chosen) changeCartQty(productId, qty);
    upsellSeenRef.current = true;
    setUpsellOffer(null);
    if (chosen.length > 0) showToast("Agregado a tu carrito");
    requireAuth("checkout");
  }

  function confirmCartOrder(checkout) {
    if (cartList.length === 0) return;
    if (!currentUser) { requireAuth("checkout"); return; }
    const pricing = computeCartPricing(cartList);
    const today = localDateStr();
    const delivery = {
      paymentMethod: checkout?.paymentMethod || "",
      address: checkout?.address || "",
      reference: checkout?.reference || "",
      shippingCost: typeof checkout?.shippingCost === "number" ? checkout.shippingCost : null,
      insuranceRate: typeof checkout?.insuranceRate === "number" ? checkout.insuranceRate : null,
    };
    if (currentUser) {
      // CRÉDITO DE TIENDA: se aplica completo (el cliente no elige el monto),
      // hasta donde alcance el pedido. El saldo se aparta en este momento —
      // no al confirmar el pago — para que no se pueda gastar el mismo
      // crédito en dos pedidos abiertos a la vez. Si el pedido se cancela,
      // el saldo regresa intacto (ver cancelOrder).
      const wallet = creditWallet(redemptions[currentUser.id]);
      const subtotal = pricing.total;
      const creditUsed = checkout?.useCredit ? creditAppliedFor(subtotal, wallet.available) : 0;
      const total = subtotal - creditUsed;
      // Los puntos se ganan sobre lo que realmente se paga, no sobre el
      // subtotal: si no, el crédito se convertiría en una fábrica de puntos.
      const pointsEarned = Math.round(total * POINTS_PER_PURCHASE_RATE);
      const orderId = "o_" + Date.now();
      const items = cartList.map((i) => ({ productId: i.product.id, name: i.product.name, qty: i.qty, modelId: i.product.modelId, price: i.product.price }));
      if (creditUsed > 0) spendCredit(currentUser.id, creditUsed, orderId);
      // El pedido nace "Pendiente": todavía no se descuenta stock ni se otorgan
      // puntos/gasto — eso solo pasa cuando un administrador confirma que el
      // pago se realizó (ver confirmOrder), porque el cliente puede cambiar
      // cantidades/sabores al negociar por WhatsApp.
      setOrders((o) => ({
        ...o,
        [currentUser.id]: [{ id: orderId, date: today, orderTime: new Date().toISOString(), subtotal, creditUsed, total, status: "Pendiente", pointsEarned, items, origin: "app", dbOrderId: null, ...delivery }, ...(o[currentUser.id] || [])],
      }));
      setLastOrder({ items, pricing, subtotal, creditUsed, total, pointsEarned, date: today, ...delivery });
      // Guarda el pedido en Supabase en segundo plano — sin bloquear la
      // redirección a WhatsApp que sigue justo después de esto. Así, aunque
      // el cliente nunca vuelva a abrir esta pestaña, el pedido ya le
      // aparece al admin en "Pedidos por confirmar" desde cualquier
      // dispositivo (antes solo vivía en la memoria del navegador del
      // cliente). Si falla, el pedido sigue visible aquí igual — solo se
      // avisa en consola para depurar, no se le muestra un error al cliente
      // porque su pedido de todas formas ya se mandó por WhatsApp.
      savePendingOrderToSupabase(currentUser, orderId, { items, subtotal, creditUsed, total, pointsEarned, delivery });
    } else {
      setLastOrder({ items: cartList.map((i) => ({ name: i.product.name, qty: i.qty })), pricing, subtotal: pricing.total, creditUsed: 0, total: pricing.total, pointsEarned: null, date: today, guest: true, ...delivery });
    }
    setCart({});
    setCheckoutInfo({ paymentMethod: "", address: "", addressPlaceId: "", addressLat: null, addressLng: null, addressMapsUrl: "", addressConfirmed: false, reference: "", useCredit: true });
  }

  // Actualiza campos de sincronización (dbOrderId / syncError) de un pedido
  // local, sin tocar nada más de lo que el cliente ya está viendo.
  function setOrderSyncState(customerId, localOrderId, patch) {
    setOrders((o) => ({
      ...o,
      [customerId]: (o[customerId] || []).map((ord) => ord.id === localOrderId ? { ...ord, ...patch } : ord),
    }));
  }

  async function savePendingOrderToSupabase(customer, localOrderId, { items, subtotal, creditUsed, total, pointsEarned, delivery }) {
    // Cualquier falla (incluso una excepción inesperada) deja el motivo
    // guardado EN el pedido, para verlo en "Mis pedidos" aunque el aviso
    // flotante ya haya desaparecido.
    const fail = (msg) => {
      console.warn("No se pudo guardar el pedido pendiente en Supabase:", msg);
      setOrderSyncState(customer.id, localOrderId, { syncError: msg });
      showToast("⚠️ El pedido se envió por WhatsApp pero no se sincronizó con el panel. Revisa Mis pedidos.");
    };
    try {
      const clienteResult = await ensureClienteRow({
        dbId: customer.dbId, phone: customer.phone, name: customer.name, origin: customer.origin,
      });
      if (clienteResult.error) return fail(clienteResult.error);
      if (clienteResult.dbId && clienteResult.dbId !== customer.dbId) {
        setCustomers((cs) => cs.map((c) => c.id === customer.id ? { ...c, dbId: clienteResult.dbId } : c));
      }

      const resolvedItems = items.map((item) => ({
        ...item,
        dbId: PRODUCTS.find((p) => p.id === item.productId)?.dbId ?? null,
      }));

      const result = await createPendingOrder({
        clienteDbId: clienteResult.dbId,
        items: resolvedItems,
        subtotal, creditUsed, total, pointsEarned,
        paymentMethod: delivery.paymentMethod, address: delivery.address, reference: delivery.reference,
      });
      if (result.error) return fail(result.error);

      // Guarda el costo de envío en el pedido (no bloquea ni cancela nada si falla).
      await saveOrderShipping(result.pedidoId, delivery.shippingCost);
      // Guarda la cuota del seguro de producto (igual: no bloquea nada si falla).
      await saveOrderInsurance(result.pedidoId, delivery.insuranceRate);

      setOrderSyncState(customer.id, localOrderId, { dbOrderId: result.pedidoId, syncError: null, synced: true });
      refreshMyOrders(customer.id); // trae el id real y deja el historial igual al de Supabase
      refreshMyAccount(customer.id); // crédito apartado real
    } catch (err) {
      fail("Error inesperado: " + (err?.message || String(err)));
    }
  }

  // Botón "Reintentar" de Mis pedidos: vuelve a mandar al panel un pedido que
  // no se pudo sincronizar la primera vez.
  function retryOrderSync(order) {
    if (!currentUser) return;
    setOrderSyncState(currentUser.id, order.id, { syncError: null });
    showToast("Reintentando sincronizar el pedido…");
    savePendingOrderToSupabase(currentUser, order.id, {
      items: order.items, subtotal: order.subtotal, creditUsed: order.creditUsed || 0,
      total: order.total, pointsEarned: order.pointsEarned,
      delivery: { paymentMethod: order.paymentMethod, address: order.address, reference: order.reference, shippingCost: order.shippingCost, insuranceRate: order.insuranceRate },
    });
  }

  /* ------------------------------------------------------------------
     MOVIMIENTOS DEL CRÉDITO DE TIENDA
     El saldo vive dentro del canje que lo generó, no en un campo suelto del
     cliente: así siempre se sabe de qué recompensa salió cada peso y cuándo
     se usó. Se consume en orden de antigüedad.
  ------------------------------------------------------------------ */
  function spendCredit(customerId, amount, orderId) {
    setRedemptions((all) => {
      let left = amount;
      const list = (all[customerId] || []).map((r) => {
        if (left <= 0 || !r.creditRemaining) return r;
        const take = Math.min(r.creditRemaining, left);
        left -= take;
        const remaining = r.creditRemaining - take;
        return {
          ...r,
          creditRemaining: remaining,
          status: remaining === 0 ? "USADA" : "DISPONIBLE",
          usedOn: [...(r.usedOn || []), { orderId, amount: take, date: localDateStr() }],
        };
      });
      return { ...all, [customerId]: list };
    });
  }

  // Devuelve a la cuenta lo que ese pedido había apartado (pedido cancelado).
  function releaseCredit(customerId, orderId) {
    setRedemptions((all) => ({
      ...all,
      [customerId]: (all[customerId] || []).map((r) => {
        const used = (r.usedOn || []).filter((u) => u.orderId === orderId);
        if (used.length === 0) return r;
        const back = used.reduce((sm, u) => sm + u.amount, 0);
        return {
          ...r,
          creditRemaining: (r.creditRemaining || 0) + back,
          status: "DISPONIBLE",
          usedOn: (r.usedOn || []).filter((u) => u.orderId !== orderId),
        };
      }),
    }));
  }

  /* -------------------- Acciones del panel de administrador -------------------- */

  // Guarda en Supabase (con pequeña espera para agrupar clics seguidos en +/–)
  // el estado más reciente del pedido pendiente que el admin está ajustando.
  const orderEditTimers = useRef({});
  const ordersLatest = useRef(orders);
  ordersLatest.current = orders;
  function persistOrderEdit(customerId, orderId) {
    window.clearTimeout(orderEditTimers.current[orderId]);
    orderEditTimers.current[orderId] = window.setTimeout(async () => {
      const ord = (ordersLatest.current[customerId] || []).find((o) => o.id === orderId);
      if (!ord || ord.dbOrderId == null || ord.status !== "Pendiente") return;
      const r = await updatePendingOrderItems(ord.dbOrderId, {
        items: ord.items, subtotal: ord.subtotal, creditUsed: ord.creditUsed, total: ord.total, pointsEarned: ord.pointsEarned,
      });
      if (r.error) { console.warn("persistOrderEdit:", r.error); showToast("⚠️ " + r.error, 6000); }
    }, 600);
  }

  function updateOrderItemQty(customerId, orderId, itemIndex, newQty) {
    persistOrderEdit(customerId, orderId);
    setOrders((o) => ({
      ...o,
      [customerId]: (o[customerId] || []).map((ord) => {
        if (ord.id !== orderId) return ord;
        const items = ord.items.map((it, idx) => idx === itemIndex ? { ...it, qty: Math.max(0, newQty) } : it)
          .filter((it) => it.qty > 0);
        // Antes: suma simple precio x cantidad (cobraba todo a precio
        // individual y se perdía la promo 2x). Ahora recalcula con promo.
        const subtotal = computeItemsPricing(items).subtotal;
        const creditUsed = Math.min(ord.creditUsed || 0, subtotal);
        const total = subtotal - creditUsed;
        return { ...ord, items, subtotal, creditUsed, total, pointsEarned: Math.round(total * POINTS_PER_PURCHASE_RATE) };
      }),
    }));
  }

  // Recalcula un pedido PENDIENTE ya hecho con la promoción 2x por modelo y
  // guarda el nuevo total en Supabase. Sirve para corregir pedidos que se
  // cobraron a precio individual.
  function applyPromoToOrder(customerId, orderId) {
    const ord = (orders[customerId] || []).find((o) => o.id === orderId);
    if (!ord || ord.status !== "Pendiente") return;
    persistOrderEdit(customerId, orderId);
    setOrders((o) => ({
      ...o,
      [customerId]: (o[customerId] || []).map((x) => {
        if (x.id !== orderId) return x;
        const subtotal = computeItemsPricing(x.items).subtotal;
        const creditUsed = Math.min(x.creditUsed || 0, subtotal);
        const total = subtotal - creditUsed;
        return { ...x, subtotal, creditUsed, total, pointsEarned: Math.round(total * POINTS_PER_PURCHASE_RATE) };
      }),
    }));
    showToast("✅ Promoción aplicada al pedido");
  }

  // Confirma un pedido: primero lo guarda de verdad en Supabase (pedido +
  // stock + totales del cliente + movimiento de puntos, ver recordSale) y
  // SOLO si eso funciona lo refleja en pantalla — así nunca se otorgan
  // puntos ni se descuenta stock por un pedido que en realidad no se guardó.
  async function confirmOrder(customerId, orderId) {
    const order = (orders[customerId] || []).find((o) => o.id === orderId);
    if (!order || order.status !== "Pendiente") return { ok: false, error: "Este pedido ya no está pendiente." };
    const customer = customers.find((c) => c.id === customerId);
    if (!customer) return { ok: false, error: "No se encontró al cliente." };

    const resolvedItems = order.items.map((item) => {
      const pid = item.productId ?? PRODUCTS.find((p) => p.modelId === item.modelId && p.name === item.name)?.id;
      const product = PRODUCTS.find((p) => p.id === pid);
      return { ...item, productId: pid, dbId: product?.dbId ?? null };
    });

    const clienteResult = await ensureClienteRow({
      dbId: customer.dbId, phone: customer.phone, name: customer.name, origin: customer.origin,
    });
    if (clienteResult.error) return { ok: false, error: clienteResult.error };

    const saleResult = await recordSale({
      pedidoId: order.dbOrderId ?? null,
      clienteDbId: clienteResult.dbId,
      items: resolvedItems,
      subtotal: order.subtotal,
      creditUsed: order.creditUsed,
      total: order.total,
      pointsEarned: order.pointsEarned,
      origin: "app",
      paymentMethod: order.paymentMethod,
      address: order.address,
      reference: order.reference,
      currentPoints: customer.pointsBalance,
      currentPurchases: customer.totalPurchases,
      currentSpent: customer.totalSpent,
    });
    if (saleResult.error) return { ok: false, error: saleResult.error };
    window.clearTimeout(orderEditTimers.current[orderId]);

    const today = localDateStr();

    // Descuenta stock real por sabor específico, sin bajar de 0 (reflejo en
    // pantalla del mismo descuento que recordSale ya guardó en Supabase).
    setStockLevels((s) => {
      const next = { ...s };
      for (const item of resolvedItems) {
        if (item.productId != null) next[item.productId] = Math.max(0, (next[item.productId] ?? 0) - item.qty);
      }
      return next;
    });

    setOrders((o) => ({
      ...o,
      [customerId]: (o[customerId] || []).map((ord) => ord.id === orderId ? { ...ord, status: "Completado", confirmedAt: new Date().toISOString(), dbOrderId: saleResult.pedidoId ?? ord.dbOrderId } : ord),
    }));

    setCustomers((cs) => cs.map((c) => c.id === customerId
      ? {
          ...c,
          dbId: clienteResult.dbId,
          pointsBalance: c.pointsBalance + order.pointsEarned,
          totalPurchases: c.totalPurchases + 1,
          totalSpent: c.totalSpent + order.total,
          lastPurchase: today,
        }
      : c));

    setTransactions((t) => ({
      ...t,
      [customerId]: [{ id: "t_" + Date.now(), type: "purchase", amount: order.pointsEarned, description: `Pedido confirmado — ${order.items.reduce((s, i) => s + i.qty, 0)} producto${order.items.reduce((s, i) => s + i.qty, 0) > 1 ? "s" : ""}`, relatedOrderId: orderId, createdAt: today }, ...(t[customerId] || [])],
    }));

    // Si era la primera compra de un invitado, aquí se le pagan los puntos
    // a quien lo trajo. Funciona igual si el pedido tardó semanas en cerrarse.
    awardReferralIfFirstPurchase(customerId, clienteResult.dbId);

    // Si algo secundario no se pudo guardar (stock, puntos, movimiento), se
    // avisa claro en vez de dejar la pantalla mostrando algo que no es real.
    if (saleResult.warnings && saleResult.warnings.length > 0) {
      showToast("⚠️ Pedido confirmado, pero " + saleResult.warnings.join("; ") + ". Revisa los permisos en Supabase.", 9000);
    }
    return { ok: true };
  }

  // Registra una venta que se cerró fuera de la página (típicamente por
  // WhatsApp). Es el punto único de control del que hablamos: pasa por el
  // MISMO stockLevels y las MISMAS reglas de puntos que confirmOrder, así que
  // nunca hay "stock de la página" contra "stock de WhatsApp" — hay un solo
  // número. El teléfono es la llave: si ya existe un cliente con ese
  // teléfono (activo o provisional), la venta se suma a esa cuenta; si no
  // existe, se crea una cuenta provisional ("Sin registrar") que empieza a
  // acumular puntos e historial desde ya, lista para que el cliente la
  // reclame cuando se registre en la página con el mismo número.
  async function registerManualSale({ phone, name, cartList, paymentMethod }) {
    const cleanPhone = (phone || "").trim();
    if (!cleanPhone) return { ok: false, error: "Captura el teléfono del cliente." };
    if (!cartList || cartList.length === 0) return { ok: false, error: "Agrega al menos un producto." };

    const pricing = computeCartPricing(cartList);
    const today = localDateStr();
    const pointsEarned = Math.round(pricing.total * POINTS_PER_PURCHASE_RATE);
    const items = cartList.map((i) => ({ productId: i.product.id, name: i.product.name, qty: i.qty, modelId: i.product.modelId, price: i.product.price, dbId: i.product.dbId ?? null }));
    const orderId = "o_wa_" + Date.now();

    // El teléfono es la llave real: se busca primero en Supabase (no solo en
    // el estado local, que se pierde si la página se recargó) para no crear
    // una cuenta duplicada de alguien que ya existe.
    const existingLocal = findCustomerByPhone(customers, cleanPhone);
    const clienteResult = await ensureClienteRow({
      dbId: existingLocal?.dbId, phone: cleanPhone, name: name?.trim(), origin: "whatsapp",
    });
    if (clienteResult.error) return { ok: false, error: clienteResult.error };

    const existing = existingLocal || (clienteResult.existing ? customers.find((c) => c.dbId === clienteResult.dbId) : null);
    const customerId = existing ? existing.id : "c_prov_" + Date.now();
    const isNew = !clienteResult.existing;

    if (!existing) {
      const provisionalCustomer = {
        ...makeCustomer({
          id: customerId, name: name?.trim() || "Cliente sin registrar", phone: cleanPhone, email: null,
          pointsBalance: 0, totalPurchases: 0, totalSpent: 0, lastPurchase: null,
          createdAt: today, referralCode: null, membershipLevel: "Bienvenida",
          password: null, status: "provisional", origin: "whatsapp",
        }),
        dbId: clienteResult.dbId,
      };
      setCustomers((cs) => [...cs, provisionalCustomer]);
      setTransactions((t) => ({ ...t, [customerId]: [] }));
      setOrders((o) => ({ ...o, [customerId]: [] }));
      setRedemptions((r) => ({ ...r, [customerId]: [] }));
      setReferrals((r) => ({ ...r, [customerId]: { invited: 0 } }));
    }

    const currentCustomer = existing || { pointsBalance: 0, totalPurchases: 0, totalSpent: 0 };
    const saleResult = await recordSale({
      clienteDbId: clienteResult.dbId,
      items,
      subtotal: pricing.total,
      creditUsed: 0,
      total: pricing.total,
      pointsEarned,
      origin: "whatsapp",
      paymentMethod,
      currentPoints: currentCustomer.pointsBalance,
      currentPurchases: currentCustomer.totalPurchases,
      currentSpent: currentCustomer.totalSpent,
    });
    if (saleResult.error) return { ok: false, error: saleResult.error };
    if (saleResult.warnings && saleResult.warnings.length > 0) {
      showToast("⚠️ Venta guardada, pero " + saleResult.warnings.join("; ") + ". Revisa los permisos en Supabase.", 9000);
    }

    // Mismo punto único de control que confirmOrder: descuenta del mismo stock real.
    setStockLevels((s) => {
      const next = { ...s };
      for (const item of items) next[item.productId] = Math.max(0, (next[item.productId] ?? 0) - item.qty);
      return next;
    });

    // La venta manual nace ya "Completado" — a diferencia de un pedido de la
    // página, aquí el pago ya se recibió al momento de registrarla.
    setOrders((o) => ({
      ...o,
      [customerId]: [{ id: orderId, date: today, orderTime: new Date().toISOString(), total: pricing.total, status: "Completado", pointsEarned, items, origin: "whatsapp", paymentMethod: paymentMethod || "" }, ...(o[customerId] || [])],
    }));

    setCustomers((cs) => cs.map((c) => c.id === customerId
      ? { ...c, dbId: clienteResult.dbId, pointsBalance: c.pointsBalance + pointsEarned, totalPurchases: c.totalPurchases + 1, totalSpent: c.totalSpent + pricing.total, lastPurchase: today }
      : c));

    const unitCount = items.reduce((s, i) => s + i.qty, 0);
    setTransactions((t) => ({
      ...t,
      [customerId]: [{ id: "t_" + Date.now(), type: "purchase", amount: pointsEarned, description: `Venta manual (WhatsApp) — ${unitCount} producto${unitCount > 1 ? "s" : ""}`, relatedOrderId: orderId, createdAt: today }, ...(t[customerId] || [])],
    }));

    // Misma regla que en la página: si es la primera compra de alguien que
    // llegó por invitación, el referidor cobra sus puntos aunque la venta se
    // haya cerrado por WhatsApp.
    if (existing) awardReferralIfFirstPurchase(customerId, clienteResult.dbId);

    return { ok: true, isNew, customerId, pointsEarned, total: pricing.total };
  }

  // Único punto de escritura de stock "de catálogo" (reposiciones y
  // correcciones manuales del admin) — a diferencia de confirmOrder y
  // registerManualSale, que SOLO restan por una venta real, esta función deja
  // que el admin ponga el número exacto que hay físicamente (subir o bajar).
  // Guarda primero en Supabase (tabla `sabores`, columna `stock`) y solo si
  // eso funciona lo refleja en pantalla — así la página nunca muestra un
  // número que en realidad no se guardó, y cualquier otra persona que abra
  // la página (o la vuelva a cargar) ve el mismo stock real, no el de su
  // propia sesión.
  async function setProductStock(productId, newStock) {
    const product = PRODUCTS.find((p) => p.id === productId);
    if (!product) return { ok: false, error: "Producto no encontrado." };
    const clean = Math.max(0, Math.round(Number(newStock) || 0));

    if (product.dbId != null) {
      try {
        // .select() al final hace que Supabase regrese los renglones que de
        // verdad tocó. Si regresa vacío, el UPDATE "funcionó" (sin error)
        // pero no encontró ningún renglón con ese id — eso es justo lo que
        // antes se veía como "Guardado" aunque nada cambiara en la base.
        const { data, error } = await supabase
          .from("sabores")
          .update({ stock: clean })
          .eq("id", product.dbId)
          .select("id, stock");

        if (error) return { ok: false, error: "No se pudo guardar en Supabase: " + error.message };
        if (!data || data.length === 0) {
          return {
            ok: false,
            error: `No se guardó el stock de "${product.name}". Puede que tu sesión de administrador haya caducado (sal del panel y vuelve a entrar) o que ese sabor ya no exista en Supabase.`,
          };
        }
      } catch (err) {
        return { ok: false, error: "Sin conexión con Supabase. Revisa tu internet e intenta de nuevo." };
      }
    } else {
      // Este sabor no trae un id real de Supabase (viene del catálogo de
      // ejemplo) — el cambio solo puede quedar en esta sesión del navegador.
      console.warn(`setProductStock: "${product.name}" no tiene dbId, el cambio no se guarda en Supabase.`);
    }

    // Mantiene PRODUCTS/INITIAL_STOCK (los arreglos "de catálogo") en el
    // mismo número, para que si se recarga la página antes del próximo
    // fetch, no se vea un valor viejo por un instante.
    product.stock = clean;
    setStockLevels((s) => ({ ...s, [productId]: clean }));
    return { ok: true, offline: product.dbId == null };
  }

  /* --------------------------------------------------------------------
     EDITOR DE PRODUCTOS (modelos y sabores)
     Mismo criterio que setProductStock: si el modelo/sabor tiene dbId
     (viene de Supabase), la escritura va primero a la tabla real
     (`modelos` / `sabores`) y solo si eso funciona se refleja en pantalla.
     Si es catálogo de ejemplo (sin dbId), el cambio queda solo en esta
     sesión del navegador y se avisa con offline:true, igual que el stock.
  -------------------------------------------------------------------- */
  async function addModel({ name, subtitle, priceSingle, priceDuo }) {
    const clean = {
      name: (name || "").trim(),
      subtitle: (subtitle || "").trim(),
      priceSingle: Math.max(0, Math.round(Number(priceSingle) || 0)),
      priceDuo: Math.max(0, Math.round(Number(priceDuo) || 0)),
    };
    if (!clean.name) return { ok: false, error: "Ponle un nombre al modelo." };

    let dbId = null;
    try {
      const { data, error } = await supabase
        .from("modelos")
        .insert({ name: clean.name, subtitle: clean.subtitle, price_single: clean.priceSingle, price_duo: clean.priceDuo, active: true, sort_order: MODELS.length })
        .select("id")
        .single();
      if (error) throw error;
      dbId = data.id;
    } catch (err) {
      console.warn("addModel: no se pudo guardar en Supabase, se agrega solo en esta sesión.", err);
    }

    MODELS.push({
      id: dbId != null ? `m_${dbId}` : `m_local_${Date.now()}`,
      dbId,
      name: clean.name,
      subtitle: clean.subtitle,
      icon: "💨",
      priceSingle: clean.priceSingle,
      priceDuo: clean.priceDuo,
      specs: [],
      flavors: [],
    });
    PRODUCTS_BY_MODEL[MODELS[MODELS.length - 1].id] = [];
    bumpCatalog();
    return { ok: true, offline: dbId == null };
  }

  async function updateModel(modelId, changes) {
    const model = MODELS.find((m) => m.id === modelId);
    if (!model) return { ok: false, error: "Modelo no encontrado." };
    const clean = {};
    if (changes.name != null) clean.name = String(changes.name).trim();
    if (changes.subtitle != null) clean.subtitle = String(changes.subtitle).trim();
    if (changes.priceSingle != null) clean.priceSingle = Math.max(0, Math.round(Number(changes.priceSingle) || 0));
    if (changes.priceDuo != null) clean.priceDuo = Math.max(0, Math.round(Number(changes.priceDuo) || 0));
    if (clean.name === "") return { ok: false, error: "El nombre no puede quedar vacío." };

    if (model.dbId != null) {
      try {
        const dbChanges = {};
        if (clean.name != null) dbChanges.name = clean.name;
        if (clean.subtitle != null) dbChanges.subtitle = clean.subtitle;
        if (clean.priceSingle != null) dbChanges.price_single = clean.priceSingle;
        if (clean.priceDuo != null) dbChanges.price_duo = clean.priceDuo;
        const { data, error } = await supabase.from("modelos").update(dbChanges).eq("id", model.dbId).select("id");
        if (error) return { ok: false, error: "No se pudo guardar en Supabase: " + error.message };
        if (!data || data.length === 0) return { ok: false, error: `No existe en Supabase el modelo id=${model.dbId}.` };
      } catch (err) {
        return { ok: false, error: "Sin conexión con Supabase. Intenta de nuevo." };
      }
    }

    Object.assign(model, clean);
    // El precio vive en el modelo, así que los productos ya armados
    // (PRODUCTS/PRODUCTS_BY_MODEL) traen su propia copia de `price` y hay
    // que refrescarla para que el carrito y el catálogo cobren lo nuevo.
    if (clean.priceSingle != null) {
      PRODUCTS.filter((p) => p.modelId === modelId).forEach((p) => { p.price = clean.priceSingle; });
    }
    bumpCatalog();
    return { ok: true, offline: model.dbId == null };
  }

  async function deleteModel(modelId) {
    const model = MODELS.find((m) => m.id === modelId);
    if (!model) return { ok: false, error: "Modelo no encontrado." };

    if (model.dbId != null) {
      try {
        // Borra primero los sabores del modelo (llave foránea) y luego el modelo.
        const { error: errSabores } = await supabase.from("sabores").delete().eq("model_id", model.dbId);
        if (errSabores) return { ok: false, error: "No se pudo borrar en Supabase: " + errSabores.message };
        const { error: errModelo } = await supabase.from("modelos").delete().eq("id", model.dbId);
        if (errModelo) return { ok: false, error: "No se pudo borrar en Supabase: " + errModelo.message };
      } catch (err) {
        return { ok: false, error: "Sin conexión con Supabase. Intenta de nuevo." };
      }
    }

    const idx = MODELS.findIndex((m) => m.id === modelId);
    if (idx !== -1) MODELS.splice(idx, 1);
    for (let i = PRODUCTS.length - 1; i >= 0; i--) {
      if (PRODUCTS[i].modelId === modelId) PRODUCTS.splice(i, 1);
    }
    delete PRODUCTS_BY_MODEL[modelId];
    bumpCatalog();
    return { ok: true, offline: model.dbId == null };
  }

  async function addFlavor(modelId, { name, stock }) {
    const model = MODELS.find((m) => m.id === modelId);
    if (!model) return { ok: false, error: "Modelo no encontrado." };
    const cleanName = (name || "").trim();
    if (!cleanName) return { ok: false, error: "Ponle un nombre al sabor." };
    const cleanStock = Math.max(0, Math.round(Number(stock) || 0));

    let dbId = null;
    if (model.dbId != null) {
      try {
        const { data, error } = await supabase.from("sabores").insert({ model_id: model.dbId, name: cleanName, stock: cleanStock }).select("id").single();
        if (error) throw error;
        dbId = data.id;
      } catch (err) {
        console.warn("addFlavor: no se pudo guardar en Supabase, se agrega solo en esta sesión.", err);
      }
    }

    const flavor = { name: cleanName, stock: cleanStock, dbId, productId: dbId != null ? `f_${dbId}` : undefined };
    model.flavors.push(flavor);
    const newProduct = {
      id: buildProductId(model.id, flavor, model.flavors.length - 1),
      dbId,
      modelId: model.id,
      name: cleanName,
      description: `${model.name} · ${model.subtitle}`,
      price: model.priceSingle,
      stock: cleanStock,
      available: model.available !== false && cleanStock > 0,
      image: "vape",
    };
    PRODUCTS.push(newProduct);
    (PRODUCTS_BY_MODEL[model.id] = PRODUCTS_BY_MODEL[model.id] || []).push(newProduct);
    INITIAL_STOCK[newProduct.id] = cleanStock;
    setStockLevels((s) => ({ ...s, [newProduct.id]: cleanStock }));
    bumpCatalog();
    return { ok: true, offline: dbId == null };
  }

  async function deleteFlavor(productId) {
    const product = PRODUCTS.find((p) => p.id === productId);
    if (!product) return { ok: false, error: "Sabor no encontrado." };

    if (product.dbId != null) {
      try {
        const { error } = await supabase.from("sabores").delete().eq("id", product.dbId);
        if (error) return { ok: false, error: "No se pudo borrar en Supabase: " + error.message };
      } catch (err) {
        return { ok: false, error: "Sin conexión con Supabase. Intenta de nuevo." };
      }
    }

    const model = MODELS.find((m) => m.id === product.modelId);
    if (model) {
      const fIdx = model.flavors.findIndex((f) => (f.dbId != null ? f.dbId === product.dbId : f.name === product.name));
      if (fIdx !== -1) model.flavors.splice(fIdx, 1);
    }
    const pIdx = PRODUCTS.findIndex((p) => p.id === productId);
    if (pIdx !== -1) PRODUCTS.splice(pIdx, 1);
    if (PRODUCTS_BY_MODEL[product.modelId]) {
      PRODUCTS_BY_MODEL[product.modelId] = PRODUCTS_BY_MODEL[product.modelId].filter((p) => p.id !== productId);
    }
    delete INITIAL_STOCK[productId];
    setStockLevels((s) => { const next = { ...s }; delete next[productId]; return next; });
    bumpCatalog();
    return { ok: true, offline: product.dbId == null };
  }

  /* --------------------------------------------------------------------
     EDITOR DE UPSELLS
     Todo se escribe en Supabase y después se vuelve a leer de ahí, así el
     panel siempre muestra lo que de verdad quedó guardado.
  -------------------------------------------------------------------- */
  async function upsellWrite(work) {
    let result = { ok: true };
    try {
      await work();
    } catch (err) {
      const msg = err?.message || String(err);
      result = { ok: false, error: /es_upsell|upsell_/.test(msg) ? "Falta correr el archivo upsells.sql en Supabase." : msg };
    }
    await refreshUpsells();
    return result;
  }
  async function dbUpdate(table, id, changes) {
    const { data, error } = await supabase.from(table).update(changes).eq("id", id).select("id");
    if (error) throw new Error("No se pudo guardar en Supabase: " + error.message);
    if (!data || data.length === 0) throw new Error("No se guardó. Puede que tu sesión de administrador haya caducado: sal del panel y vuelve a entrar.");
  }
  async function dbInsert(table, row) {
    const { data, error } = await supabase.from(table).insert(row).select("id").single();
    if (error) throw new Error("No se pudo guardar en Supabase: " + error.message);
    return data.id;
  }
  async function removeUpsellOption({ product }) {
    const model = MODELS.find((m) => m.id === product.modelId);
    if (!model) return; // ya no existe
    const alone = (PRODUCTS_BY_MODEL[model.id] || []).length <= 1;
    const r = alone ? await deleteModel(model.id) : await deleteFlavor(product.id);
    if (!r.ok) throw new Error(r.error);
  }
  const upsellAdmin = {
    // Pasa un producto del catálogo a upsells.
    addFromCatalog: (modelId) => upsellWrite(() =>
      dbUpdate("modelos", modelDbId(MODELS.find((m) => m.id === modelId)), { es_upsell: true, upsell_activo: true })),
    backToCatalog: (group) => upsellWrite(async () => {
      const models = [...group.models];
      for (const m of models) {
        await dbUpdate("modelos", modelDbId(m), { es_upsell: false });
        delete UPSELL_META.models[modelDbId(m)];
      }
    }),
    setActive: (group, active) => upsellWrite(async () => {
      for (const m of group.models) await dbUpdate("modelos", modelDbId(m), { upsell_activo: active });
    }),
    // Ponerle a dos upsells el mismo nombre los junta en una sola ventana.
    renameGroup: (group, name) => upsellWrite(async () => {
      const target = upsellGroups().find((g) => g.name === name.trim());
      for (const m of group.models) {
        await dbUpdate("modelos", modelDbId(m), { upsell_grupo: name.trim(), ...(target ? { upsell_activo: target.active } : {}) });
      }
    }),
    deleteProducts: (products) => upsellWrite(async () => {
      for (const pr of products) for (const o of pr.options) await removeUpsellOption(o);
    }),
    // form = { name, description, image, options: [{ option?, label, priceSingle, priceDuo, stock }] }
    saveProduct: ({ groupName, active, original, form }) => upsellWrite(async () => {
      const name = form.name.trim();
      for (const row of form.options) {
        const label = row.label.trim();
        const price = cleanUpsellPrices(row.priceSingle, row.priceDuo);
        const modelo = {
          name, subtitle: label, price_single: price.single, price_duo: price.duo,
          es_upsell: true, upsell_activo: active, upsell_grupo: groupName.trim(), upsell_presentacion: label,
        };
        const sabor = {
          name: `${name} (${label})`, upsell_producto: name,
          upsell_descripcion: form.description.trim() || null, upsell_imagen: form.image || null,
        };
        const newModel = () => dbInsert("modelos", { ...modelo, active: true, sort_order: MODELS.length });
        // Si un intento anterior se quedó a medias, usa lo que sí alcanzó a
        // guardarse en vez de duplicarlo.
        const option = row.option || upsellGroups().find((g) => g.name === groupName.trim())
          ?.products.find((pr) => pr.name === name)?.options.find((o) => o.label === label);
        const current = option && MODELS.find((m) => m.id === option.product.modelId);
        if (!current) {
          const id = await newModel();
          try {
            await dbInsert("sabores", { ...sabor, model_id: id, stock: Math.max(0, Math.round(Number(row.stock) || 0)) });
          } catch (err) {
            await supabase.from("modelos").delete().eq("id", id); // no dejar una presentación a medias
            throw err;
          }
        } else if ((PRODUCTS_BY_MODEL[current.id] || []).length > 1) {
          // Comparte precio con otros sabores del mismo modelo: se separa en el
          // suyo para que tenga su propio precio. Conserva su stock.
          const id = await newModel();
          await dbUpdate("sabores", option.product.dbId, { ...sabor, model_id: id });
        } else {
          await dbUpdate("modelos", modelDbId(current), modelo);
          await dbUpdate("sabores", option.product.dbId, sabor);
        }
      }
      const kept = form.options.map((r) => r.option?.product.id);
      for (const o of original?.options || []) if (!kept.includes(o.product.id)) await removeUpsellOption(o);
    }),
  };

  // Cancela un pedido pendiente. Primero se guarda en Supabase y SOLO si eso
  // funciona se refleja en pantalla — así nunca se ve "Cancelado" algo que
  // en la base sigue pendiente (y reaparece al actualizar).
  async function cancelOrder(customerId, orderId) {
    const order = (orders[customerId] || []).find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "No se encontró el pedido." };
    if (order.status !== "Pendiente") return { ok: false, error: "Este pedido ya no está pendiente." };

    if (order.dbOrderId != null) {
      const r = await updateOrderStatus(order.dbOrderId, "Cancelado");
      if (r.error) {
        console.warn("cancelOrder:", r.error);
        return { ok: false, error: r.error };
      }
    }
    window.clearTimeout(orderEditTimers.current[orderId]);
    if (order.creditUsed > 0) {
      releaseCredit(customerId, orderId);
      const rel = await releaseOrderCredit(order.dbOrderId);
      if (rel.error) showToast("⚠️ Pedido cancelado, pero " + rel.error, 8000);
    }
    setOrders((o) => ({
      ...o,
      [customerId]: (o[customerId] || []).map((ord) => ord.id === orderId ? { ...ord, status: "Cancelado" } : ord),
    }));
    showToast("Pedido cancelado");
    return { ok: true };
  }

  function openRedeem(reward) {
    if (!currentUser) { setAuthIntent("rewards"); navigate("login"); return; }
    setRedeemModal({ rewardId: reward.id, step: "confirm" });
  }
  // Canje real: la base descuenta los puntos, crea el canje y el movimiento en
  // una sola operación. Solo si funciona se muestra el éxito — antes solo
  // cambiaba la pantalla y al recargar los puntos "regresaban".
  const [redeeming, setRedeeming] = useState(false);
  async function confirmRedeem() {
    const reward = REWARDS.find((r) => r.id === redeemModal.rewardId);
    if (!reward || !currentUser || redeeming) return;
    setRedeeming(true);
    const result = await redeemReward({ rewardId: reward.id, pointsCost: reward.pointsCost, creditValue: reward.creditValue });
    setRedeeming(false);
    if (result.error) {
      showToast("⚠️ No se pudo canjear: " + result.error, 6000);
      return;
    }
    await refreshMyAccount(currentUser.id);
    setRedeemModal({ rewardId: reward.id, step: "success", code: result.redemption.code });
  }

  const myTransactions = currentUser ? (transactions[currentUser.id] || []) : [];
  const myOrders = currentUser ? (orders[currentUser.id] || []) : [];
  const myRedemptions = currentUser ? (redemptions[currentUser.id] || []) : [];
  const myWallet = useMemo(() => creditWallet(myRedemptions), [myRedemptions]);
  const merchandisingPicks = useMemo(() => computeMerchandisingPicks(stockLevels), [stockLevels, catalogVersion]);
  const myReferralStats = useMemo(
    () => currentUser ? computeReferralStats(customers, orders, currentUser.id, referrals[currentUser.id]?.invited, referralFriends[currentUser.id]) : null,
    [currentUser, customers, orders, referrals, referralFriends]
  );

  const filteredTx = useMemo(() => {
    if (pointsFilter === "all") return myTransactions;
    if (pointsFilter === "earned") return myTransactions.filter((t) => t.amount > 0);
    if (pointsFilter === "used") return myTransactions.filter((t) => t.amount < 0);
    if (pointsFilter === "bonus") return myTransactions.filter((t) => t.type === "bonus" || t.type === "referral");
    return myTransactions;
  }, [myTransactions, pointsFilter]);

  const showChrome = view !== "login" && view !== "register" && view !== "onboarding" && view !== "adminGate" && view !== "admin";
  const showBottomNav = showChrome;

  return (
    <div className="ch-root">
      <GlobalStyle />

      {sitePaused ? (
        <PausedScreen />
      ) : !ageVerified ? (
        <AgeGate denied={ageDenied} onConfirm={confirmAge} />
      ) : (
      <>
      {showChrome && (
        <>
          <Header
            currentUser={currentUser}
            onNav={(v) => (PROTECTED.includes(v) ? requireAuth(v) : navigate(v))}
            onLogin={() => navigate("login")}
            setMenuOpen={setMenuOpen}
            onSecretAdmin={() => navigate("adminGate")}
          />
          <SideMenu
            open={menuOpen}
            currentUser={currentUser}
            onNav={(v) => (PROTECTED.includes(v) ? requireAuth(v) : navigate(v))}
            onLogout={handleLogout}
            onClose={() => setMenuOpen(false)}
          />
        </>
      )}

      <main className="ch-main">
        {/* Confirmación visible de que el enlace de referido se detectó. Sin
            esto, el cliente invitado no tiene forma de saber que su registro
            va a acreditarle puntos a quien lo invitó. */}
        {referrer && !currentUser && showChrome && (
          <div style={{ marginTop: 14, background: "rgba(212,175,106,0.10)", border: "1px solid var(--gold-dim)", borderRadius: 12, padding: "11px 14px", display: "flex", gap: 10, alignItems: "flex-start" }}>
            <Users size={16} color="var(--gold)" style={{ flexShrink: 0, marginTop: 1 }} />
            <div style={{ fontSize: 12.5, lineHeight: 1.45 }}>
              Te invitó <strong>{referrer.name}</strong>. Crea tu cuenta para empezar con {formatPoints(REFERRAL_POINTS_REFERRED)} puntos de bienvenida en tu primera compra.
            </div>
          </div>
        )}
        {view === "landing" && (
          <Landing
            onNav={(v) => (PROTECTED.includes(v) ? requireAuth(v) : navigate(v))}
            merchandisingPicks={merchandisingPicks}
            onGoToModel={(id) => { setCatalogTab(id); navigate("catalog"); }}
          />
        )}
        {(view === "login" || view === "register") && authIntent === "checkout" && (
          <div className="ch-card" style={{ marginTop: 14, fontSize: 13, lineHeight: 1.5, color: "var(--text-dim)" }}>
            🛒 Tu pedido te está esperando. Inicia sesión o crea tu cuenta para terminarlo: así ganas puntos
            con cada compra y puedes darle seguimiento a tu pedido.
          </div>
        )}
        {view === "login" && (
          <LoginView
            onAuthLogin={handleAuthLogin}
            onGoRegister={() => navigate("register")}
            onCancel={() => { setAuthIntent(null); navigate("landing"); }}
          />
        )}
        {view === "register" && (
          <RegisterView referrerName={referrer?.name || null} onRegister={handleRegister} onCancel={() => navigate("login")} />
        )}
        {view === "onboarding" && (
          <OnboardingView onFinish={() => { setHistory([]); navigate("dashboard"); }} />
        )}
        {view === "dashboard" && currentUser && (
          <Dashboard
            customer={currentUser}
            transactions={myTransactions}
            wallet={myWallet}
            merchandisingPicks={merchandisingPicks}
            onGoToModel={(id) => { setCatalogTab(id); navigate("catalog"); }}
            onNav={(v) => navigate(v)}
          />
        )}
        {view === "rewards" && (
          <RewardsView
            balance={currentUser?.pointsBalance ?? null}
            redemptions={myRedemptions}
            onOpenRedeem={openRedeem}
            onGoMyRewards={() => (currentUser ? navigate("myRewards") : requireAuth("myRewards"))}
          />
        )}
        {view === "promotions" && (
          <PromotionsView onGoToModel={(id) => { setCatalogTab(id); navigate("catalog"); }} />
        )}
        {view === "catalog" && (
          <CatalogView
            activeModelId={catalogTab}
            onChangeModel={setCatalogTab}
            cart={cart}
            onChangeQty={changeCartQtyWithToast}
            stockLevels={stockLevels}
          />
        )}
        {view === "productDetail" && (
          <ProductDetailView
            product={PRODUCTS.find((p) => p.id === selectedProductId)}
            onBack={goBack}
            qty={cart[selectedProductId] || 0}
            onChangeQty={changeCartQty}
            onAdd={(product, qty) => { changeCartQty(product.id, qty); showToast(`${qty} x ${product.name} añadido al pedido`); }}
            stockLevels={stockLevels}
          />
        )}
        {view === "cart" && (
          <CartView
            cartList={cartList}
            pricing={cartPricing}
            onChangeQty={changeCartQty}
            onBack={() => navigate("catalog")}
            onGoToCheckout={startCheckout}
          />
        )}
        {view === "checkout" && (
          <CheckoutView
            cartList={cartList}
            pricing={cartPricing}
            checkoutInfo={checkoutInfo}
            setCheckoutInfo={setCheckoutInfo}
            creditAvailable={currentUser ? myWallet.available : 0}
            onBack={() => navigate("cart")}
            waLink={waLink}
            buildCartMessage={buildCartMessage}
            onConfirm={confirmCartOrder}
            navigateAfterConfirm={() => navigate(currentUser ? "orderSuccess" : "catalog")}
          />
        )}
        {view === "orderSuccess" && lastOrder && (
          <OrderSuccessView order={lastOrder} onDone={() => navigate(lastOrder.guest ? "catalog" : "orders")} />
        )}
        {view === "orders" && currentUser && (
          <OrdersView orders={myOrders} transactions={myTransactions} onGoHistory={() => navigate("pointsHistory")} onRetrySync={retryOrderSync} />
        )}
        {view === "referrals" && currentUser && myReferralStats && (
          <ReferralsView
            customer={currentUser}
            stats={myReferralStats}
            onShared={() => setReferrals((r) => ({ ...r, [currentUser.id]: { invited: (r[currentUser.id]?.invited || 0) + 1 } }))}
            onCopy={() => showToast("Enlace copiado.")}
          />
        )}
        {view === "myRewards" && currentUser && (
          <MyRewardsView
            redemptions={myRedemptions}
            wallet={myWallet}
            onGoCatalog={() => navigate("catalog")}
            onGoRewards={() => navigate("rewards")}
          />
        )}
        {view === "profile" && currentUser && (
          <ProfileView customer={currentUser} onSave={(patch) => {
            setCustomers((cs) => cs.map((c) => c.id === currentUser.id ? { ...c, ...patch } : c));
            showToast("Perfil actualizado.");
          }} onLogout={handleLogout} />
        )}
        {view === "pointsHistory" && currentUser && (
          <PointsHistoryView
            customer={currentUser}
            transactions={filteredTx}
            filter={pointsFilter}
            setFilter={setPointsFilter}
          />
        )}
        {view === "adminGate" && (
          <AdminGateView onSuccess={() => { grantAdminAccess(); navigate("admin"); }} onCancel={() => navigate("landing")} />
        )}
        {view === "admin" && (
          adminAuthed ? (
            <AdminView
              customers={customers}
              orders={orders}
              stockLevels={stockLevels}
              onConfirmOrder={confirmOrder}
              onCancelOrder={cancelOrder}
              onUpdateOrderItemQty={updateOrderItemQty}
              onApplyPromoToOrder={applyPromoToOrder}
              onRegisterManualSale={registerManualSale}
              onSetStock={setProductStock}
              catalogVersion={catalogVersion}
              onAddModel={addModel}
              onUpdateModel={updateModel}
              onDeleteModel={deleteModel}
              onAddFlavor={addFlavor}
              onDeleteFlavor={deleteFlavor}
              upsellError={upsellError}
              upsellAdmin={upsellAdmin}
              onExit={revokeAdminAccess}
              onRefreshOrders={() => refreshOrdersFromSupabase()}
              soundOn={adminSoundOn}
              onToggleSound={toggleAdminSound}
              ordersLoading={ordersLoading}
              rewardsToDeliver={rewardsToDeliver}
              onMarkRewardDelivered={markRewardDelivered}
            />
          ) : (
            // Alguien llegó a la vista "admin" sin haber pasado el código —
            // por ejemplo, con un enlace guardado de antes. Se le manda
            // directo a la puerta, nunca se le muestra el panel de reojo.
            <AdminGateView onSuccess={() => { grantAdminAccess(); navigate("admin"); }} onCancel={() => navigate("landing")} />
          )
        )}
        {(PROTECTED.includes(view) && !currentUser && view !== "login") && (
          <LockedState onLogin={() => requireAuth(view)} />
        )}
      </main>

      {["catalog", "productDetail"].includes(view) && cartCount > 0 && (
        <CartBar count={cartCount} total={cartPricing.total} onView={() => navigate("cart")} />
      )}

      {showBottomNav && (
        <BottomNav
          view={view}
          onNav={(v) => (PROTECTED.includes(v) ? requireAuth(v) : navigate(v))}
        />
      )}

      {redeemModal && (
        <RedeemModal
          reward={REWARDS.find((r) => r.id === redeemModal.rewardId)}
          balance={currentUser?.pointsBalance ?? 0}
          step={redeemModal.step}
          code={redeemModal.code}
          onCancel={() => setRedeemModal(null)}
          onConfirm={confirmRedeem}
          onClose={() => { setRedeemModal(null); navigate("rewards"); }}
          onGoMyRewards={() => { setRedeemModal(null); navigate("myRewards"); }}
        />
      )}

      {upsellOffer && view === "cart" && (
        <UpsellModal groups={upsellOffer} cartList={cartList} onClose={() => setUpsellOffer(null)} onFinish={finishUpsell} />
      )}

      {toast && <div className="ch-toast">{toast}</div>}
      </>
      )}
    </div>
  );
}

/* ============================================================================
   TEMPORADA: NAVIDAD
   Tema completo, solo CSS (no cambia lógica ni componentes). El fondo de TODA
   la página es una sala navideña (ventana con nieve, árbol, regalos, gato
   dormido, chimenea encendida y mantas), ligeramente desenfocada para que la
   interfaz siempre se lea. La interfaz (encabezado, barra de navegación, menú
   lateral, tarjetas y ventanas) va en rojo vino con texto crema y dorado.

   FOTO REAL (opcional): para usar una fotografía en lugar de la ilustración,
   sube la imagen al proyecto (por ejemplo /public/fondo-navidad.jpg) y pon su
   ruta en CHRISTMAS_BG_PHOTO = "/fondo-navidad.jpg". Todo lo demás se adapta solo.
   Para quitar el tema después de Reyes: CHRISTMAS_THEME = false.
============================================================================ */
const CHRISTMAS_THEME = true;
const CHRISTMAS_BG_PHOTO = ""; // ej. "/fondo-navidad.jpg" — vacío = escena ilustrada incluida abajo
const CHRISTMAS_SCENE_PORTRAIT = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 900 1600' width='900' height='1600' preserveAspectRatio='xMidYMax slice'><defs><linearGradient id='wall' gradientUnits='userSpaceOnUse' x1='0' y1='0' x2='0' y2='885'><stop offset='0' stop-color='#4A3319'/><stop offset='.35' stop-color='#86663A'/><stop offset='1' stop-color='#6A4B27'/></linearGradient><linearGradient id='crown' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#C9A877'/><stop offset='1' stop-color='#7C5E36'/></linearGradient><radialGradient id='fireGlow' cx='600' cy='760' r='700' gradientUnits='userSpaceOnUse'><stop offset='0' stop-color='#FF9A3A' stop-opacity='.50'/><stop offset='.4' stop-color='#FF8A2A' stop-opacity='.18'/><stop offset='1' stop-color='#FF8A2A' stop-opacity='0'/></radialGradient><radialGradient id='treeGlow' cx='255' cy='590' r='480' gradientUnits='userSpaceOnUse'><stop offset='0' stop-color='#FFD27A' stop-opacity='.34'/><stop offset='1' stop-color='#FFD27A' stop-opacity='0'/></radialGradient><linearGradient id='floorG' gradientUnits='userSpaceOnUse' x1='0' y1='884' x2='0' y2='1450'><stop offset='0' stop-color='#8A5224'/><stop offset='.4' stop-color='#5E3416'/><stop offset='1' stop-color='#341A09'/></linearGradient><linearGradient id='night' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#0E2358'/><stop offset='1' stop-color='#21509C'/></linearGradient><linearGradient id='curt' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#8C7048'/><stop offset='.5' stop-color='#C2A574'/><stop offset='1' stop-color='#8F7448'/></linearGradient><linearGradient id='art' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#D9CBA8'/><stop offset='1' stop-color='#8E8466'/></linearGradient><linearGradient id='brickG' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#9A5A3E'/><stop offset='1' stop-color='#6E3A27'/></linearGradient><pattern id='brick' width='40' height='20' patternUnits='userSpaceOnUse'><g stroke='#2A140C' stroke-width='2' opacity='.6'><path d='M0 0H40M0 10H40M0 20H40M20 0V10M0 10V20M40 10V20'/></g></pattern><linearGradient id='glass' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#4E2410'/><stop offset='1' stop-color='#8A4614'/></linearGradient><linearGradient id='pillar' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#BBAE96'/><stop offset='.5' stop-color='#F1E8D6'/><stop offset='1' stop-color='#CDBE9F'/></linearGradient><linearGradient id='rugTan' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#7E5F3B'/><stop offset='1' stop-color='#5B4228'/></linearGradient><radialGradient id='cat' cx='.4' cy='.3' r='.9'><stop offset='0' stop-color='#F0A862'/><stop offset='1' stop-color='#B8702E'/></radialGradient><linearGradient id='chairG' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#4B4037'/><stop offset='1' stop-color='#7C6A58'/></linearGradient><linearGradient id='knit1' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#7A5638'/><stop offset='1' stop-color='#4A301C'/></linearGradient><linearGradient id='knit2' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#8A6B52'/><stop offset='1' stop-color='#4C3623'/></linearGradient><linearGradient id='tG' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#0F3A22'/><stop offset='.55' stop-color='#1C5A33'/><stop offset='1' stop-color='#33804A'/></linearGradient><linearGradient id='tShade' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#000' stop-opacity='0'/><stop offset='.7' stop-color='#000' stop-opacity='.04'/><stop offset='1' stop-color='#000' stop-opacity='.5'/></linearGradient><linearGradient id='shadeR' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#000' stop-opacity='.4'/><stop offset='1' stop-color='#000' stop-opacity='0'/></linearGradient><linearGradient id='fl1' x1='0' y1='1' x2='0' y2='0'><stop offset='0' stop-color='#FFE9A0'/><stop offset='.35' stop-color='#FFA938'/><stop offset='1' stop-color='#E03A12'/></linearGradient><linearGradient id='fl2' x1='0' y1='1' x2='0' y2='0'><stop offset='0' stop-color='#FFF6CC'/><stop offset='.6' stop-color='#FFD068'/><stop offset='1' stop-color='#FF9230'/></linearGradient><radialGradient id='bb0' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#F26B6B'/><stop offset='1' stop-color='#6E0D14'/></radialGradient><radialGradient id='bb1' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#F7E3A0'/><stop offset='1' stop-color='#8A6A24'/></radialGradient><radialGradient id='bb2' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#C73A3A'/><stop offset='1' stop-color='#4F0A10'/></radialGradient><radialGradient id='bb3' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#F2D9A0'/><stop offset='1' stop-color='#9A7226'/></radialGradient><radialGradient id='vig' cx='.5' cy='.5' r='.75'><stop offset='.55' stop-color='#000' stop-opacity='0'/><stop offset='1' stop-color='#000' stop-opacity='.62'/></radialGradient><filter id='b1' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='1'/></filter><filter id='b2' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='2'/></filter><filter id='b6' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='6'/></filter><filter id='b14' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='14'/></filter><filter id='b40' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='40'/></filter><filter id='soft'><feGaussianBlur stdDeviation='0.9'/></filter><filter id='fol' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='0.3' numOctaves='2' seed='4' result='n1'/><feColorMatrix in='n1' type='matrix' values='0 0 0 0 .5  0 0 0 0 .85  0 0 0 0 .5  0 0 0 2.2 -1.15' result='lt'/><feComposite in='lt' in2='SourceAlpha' operator='in' result='ltc'/><feTurbulence type='fractalNoise' baseFrequency='0.5' numOctaves='1' seed='9' result='n2'/><feColorMatrix in='n2' type='matrix' values='0 0 0 0 0  0 0 0 0 0.03  0 0 0 0 0  0 0 0 2.2 -1.05' result='dk'/><feComposite in='dk' in2='SourceAlpha' operator='in' result='dkc'/><feMerge><feMergeNode in='SourceGraphic'/><feMergeNode in='ltc'/><feMergeNode in='dkc'/></feMerge></filter><filter id='woodT' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='0.004 0.25' numOctaves='3' seed='6'/><feColorMatrix type='matrix' values='0 0 0 0 .35  0 0 0 0 .18  0 0 0 0 .08  0 0 0 .55 -.12'/></filter><filter id='fabric' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='0.8' numOctaves='2' seed='3'/><feColorMatrix type='matrix' values='0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 .9 -.35'/></filter></defs><g filter='url(#soft)'><g transform='translate(0 -22) scale(1.223)'><rect x='-1400' y='-500' width='3600' height='1385' fill='url(#wall)'/><rect x='-1400' y='-500' width='3600' height='545' fill='#2E1F10'/><rect x='-1400' y='45' width='3600' height='56' fill='url(#crown)'/><rect x='-1400' y='45' width='3600' height='4' fill='#E9CFA0' opacity='.35'/><rect x='-1400' y='99' width='3600' height='10' fill='#000' opacity='.28' filter='url(#b6)'/><rect x='-1400' y='-500' width='3600' height='1385' fill='url(#fireGlow)'/><rect x='-1400' y='-500' width='3600' height='1385' fill='url(#treeGlow)'/><rect x='-1400' y='846' width='3600' height='38' fill='#D9C7A3' opacity='.55'/><rect x='-1400' y='846' width='3600' height='4' fill='#fff' opacity='.15'/><rect x='-1400' y='884' width='3600' height='700' fill='url(#floorG)'/><path d='M-1492.0 884L-5026.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1489.0 884L-5018.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1430.0 884L-4846.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1427.0 884L-4838.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1368.0 884L-4666.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1365.0 884L-4658.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1306.0 884L-4486.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1303.0 884L-4478.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1244.0 884L-4306.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1241.0 884L-4298.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1182.0 884L-4127.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1179.0 884L-4119.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1120.0 884L-3947.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1117.0 884L-3939.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1058.0 884L-3767.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1055.0 884L-3759.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-996.0 884L-3587.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-993.0 884L-3579.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-934.0 884L-3407.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-931.0 884L-3399.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-872.0 884L-3228.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-869.0 884L-3220.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-810.0 884L-3048.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-807.0 884L-3040.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-748.0 884L-2868.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-745.0 884L-2860.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-686.0 884L-2688.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-683.0 884L-2680.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-624.0 884L-2508.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-621.0 884L-2500.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-562.0 884L-2329.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-559.0 884L-2321.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-500.0 884L-2149.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-497.0 884L-2141.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-438.0 884L-1969.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-435.0 884L-1961.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-376.0 884L-1789.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-373.0 884L-1781.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-314.0 884L-1609.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-311.0 884L-1601.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-252.0 884L-1430.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-249.0 884L-1422.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-190.0 884L-1250.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-187.0 884L-1242.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-128.0 884L-1070.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-125.0 884L-1062.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-66.0 884L-890.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-63.0 884L-882.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-4.0 884L-710.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1.0 884L-702.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M58.0 884L-531.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M61.0 884L-523.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M120.0 884L-351.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M123.0 884L-343.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M182.0 884L-171.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M185.0 884L-163.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M244.0 884L8.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M247.0 884L16.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M306.0 884L188.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M309.0 884L196.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M368.0 884L368.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M371.0 884L376.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M430.0 884L547.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M433.0 884L555.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M492.0 884L727.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M495.0 884L735.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M554.0 884L907.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M557.0 884L915.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M616.0 884L1087.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M619.0 884L1095.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M678.0 884L1267.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M681.0 884L1275.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M740.0 884L1446.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M743.0 884L1454.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M802.0 884L1626.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M805.0 884L1634.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M864.0 884L1806.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M867.0 884L1814.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M926.0 884L1986.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M929.0 884L1994.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M988.0 884L2166.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M991.0 884L2174.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1050.0 884L2345.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1053.0 884L2353.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1112.0 884L2525.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1115.0 884L2533.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1174.0 884L2705.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1177.0 884L2713.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1236.0 884L2885.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1239.0 884L2893.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1298.0 884L3065.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1301.0 884L3073.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1360.0 884L3244.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1363.0 884L3252.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1422.0 884L3424.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1425.0 884L3432.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1484.0 884L3604.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1487.0 884L3612.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1546.0 884L3784.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1549.0 884L3792.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1608.0 884L3964.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1611.0 884L3972.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1670.0 884L4143.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1673.0 884L4151.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1732.0 884L4323.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1735.0 884L4331.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1794.0 884L4503.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1797.0 884L4511.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1856.0 884L4683.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1859.0 884L4691.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1918.0 884L4863.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1921.0 884L4871.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1980.0 884L5042.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1983.0 884L5050.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M2042.0 884L5222.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M2045.0 884L5230.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M2104.0 884L5402.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M2107.0 884L5410.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M2166.0 884L5582.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M2169.0 884L5590.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M2228.0 884L5762.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M2231.0 884L5770.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1400 884.0H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 906.0H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 929.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 954.7H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 981.7H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1010.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1041.4H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1074.4H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1109.7H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1147.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1188.0H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1231.2H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1277.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1327.1H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1380.1H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1436.8H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1497.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><rect x='-1400' y='884' width='3600' height='700' filter='url(#woodT)' opacity='.55'/><ellipse cx='570' cy='965' rx='260' ry='70' fill='#FF8A2A' opacity='.40' filter='url(#b40)'/><ellipse cx='255' cy='905' rx='230' ry='60' fill='#FFC864' opacity='.30' filter='url(#b40)'/><rect x='-10' y='100' width='147' height='640' fill='#D8C6A4'/><rect x='0.0' y='115' width='59.5' height='185' fill='url(#night)'/><rect x='65.5' y='115' width='59.5' height='185' fill='url(#night)'/><rect x='0.0' y='306' width='59.5' height='134' fill='url(#night)'/><rect x='65.5' y='306' width='59.5' height='134' fill='url(#night)'/><rect x='0.0' y='446' width='59.5' height='270' fill='url(#night)'/><rect x='65.5' y='446' width='59.5' height='270' fill='url(#night)'/><g filter='url(#b1)'><circle cx='77.9' cy='560.8' r='1.3' fill='#fff' opacity='0.7'/><circle cx='97.0' cy='264.7' r='1.3' fill='#fff' opacity='0.5'/><circle cx='14.2' cy='396.9' r='1.8' fill='#fff' opacity='0.7'/><circle cx='68.0' cy='459.9' r='1.3' fill='#fff' opacity='0.9'/><circle cx='27.1' cy='283.0' r='3.6' fill='#fff' opacity='0.5'/><circle cx='95.2' cy='158.2' r='3.6' fill='#fff' opacity='0.5'/><circle cx='16.5' cy='699.4' r='1.3' fill='#fff' opacity='0.5'/><circle cx='96.7' cy='692.0' r='1.8' fill='#fff' opacity='0.5'/><circle cx='36.2' cy='692.8' r='1.8' fill='#fff' opacity='0.5'/><circle cx='117.6' cy='530.1' r='3.6' fill='#fff' opacity='0.7'/><circle cx='2.7' cy='364.4' r='1.8' fill='#fff' opacity='0.7'/><circle cx='8.1' cy='296.1' r='1.3' fill='#fff' opacity='0.9'/><circle cx='84.7' cy='318.1' r='2.6' fill='#fff' opacity='0.7'/><circle cx='102.3' cy='403.9' r='2.6' fill='#fff' opacity='0.5'/><circle cx='60.2' cy='538.5' r='1.3' fill='#fff' opacity='0.7'/><circle cx='121.9' cy='128.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='2.3' cy='588.4' r='2.6' fill='#fff' opacity='0.7'/><circle cx='72.3' cy='120.5' r='1.3' fill='#fff' opacity='0.9'/><circle cx='22.6' cy='689.1' r='1.8' fill='#fff' opacity='0.5'/><circle cx='94.5' cy='673.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='64.1' cy='651.5' r='2.6' fill='#fff' opacity='0.7'/><circle cx='13.5' cy='564.8' r='2.6' fill='#fff' opacity='0.7'/><circle cx='4.6' cy='683.4' r='1.3' fill='#fff' opacity='0.5'/><circle cx='42.6' cy='482.1' r='1.8' fill='#fff' opacity='0.7'/><circle cx='34.5' cy='537.3' r='1.3' fill='#fff' opacity='0.7'/><circle cx='85.7' cy='299.0' r='1.3' fill='#fff' opacity='0.9'/><circle cx='18.6' cy='529.2' r='3.6' fill='#fff' opacity='0.5'/><circle cx='90.0' cy='163.7' r='3.6' fill='#fff' opacity='0.5'/><circle cx='29.7' cy='472.0' r='2.6' fill='#fff' opacity='0.7'/><circle cx='81.4' cy='202.5' r='1.3' fill='#fff' opacity='0.7'/><circle cx='41.8' cy='239.4' r='1.8' fill='#fff' opacity='0.9'/><circle cx='112.1' cy='363.7' r='1.8' fill='#fff' opacity='0.7'/><circle cx='46.6' cy='150.3' r='3.6' fill='#fff' opacity='0.7'/><circle cx='17.7' cy='669.1' r='1.8' fill='#fff' opacity='0.9'/><circle cx='56.7' cy='408.4' r='2.6' fill='#fff' opacity='0.7'/><circle cx='34.3' cy='397.5' r='1.8' fill='#fff' opacity='0.5'/><circle cx='47.1' cy='709.0' r='1.8' fill='#fff' opacity='0.9'/><circle cx='117.1' cy='636.5' r='1.8' fill='#fff' opacity='0.5'/><circle cx='61.5' cy='424.6' r='2.6' fill='#fff' opacity='0.5'/><circle cx='98.3' cy='580.7' r='1.3' fill='#fff' opacity='0.7'/><circle cx='45.4' cy='538.4' r='2.6' fill='#fff' opacity='0.7'/><circle cx='33.1' cy='704.6' r='2.6' fill='#fff' opacity='0.7'/><circle cx='81.2' cy='464.0' r='1.3' fill='#fff' opacity='0.7'/><circle cx='68.4' cy='265.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='36.1' cy='415.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='34.2' cy='322.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='115.3' cy='218.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='119.6' cy='426.4' r='1.8' fill='#fff' opacity='0.5'/><circle cx='104.6' cy='678.4' r='3.6' fill='#fff' opacity='0.7'/><circle cx='86.4' cy='547.5' r='3.6' fill='#fff' opacity='0.5'/><circle cx='77.1' cy='677.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='78.0' cy='580.6' r='2.6' fill='#fff' opacity='0.9'/><circle cx='124.5' cy='232.6' r='3.6' fill='#fff' opacity='0.9'/><circle cx='81.3' cy='246.6' r='1.8' fill='#fff' opacity='0.9'/><circle cx='89.8' cy='707.9' r='1.8' fill='#fff' opacity='0.5'/><circle cx='6.8' cy='195.2' r='2.6' fill='#fff' opacity='0.5'/><circle cx='60.3' cy='444.5' r='3.6' fill='#fff' opacity='0.7'/><circle cx='43.9' cy='513.2' r='1.3' fill='#fff' opacity='0.9'/><circle cx='25.5' cy='546.5' r='2.6' fill='#fff' opacity='0.5'/><circle cx='43.8' cy='687.2' r='3.6' fill='#fff' opacity='0.5'/><circle cx='86.1' cy='443.9' r='1.3' fill='#fff' opacity='0.9'/><circle cx='76.7' cy='172.0' r='2.6' fill='#fff' opacity='0.9'/><circle cx='36.6' cy='326.3' r='1.8' fill='#fff' opacity='0.7'/><circle cx='51.2' cy='453.9' r='2.6' fill='#fff' opacity='0.7'/><circle cx='17.8' cy='473.2' r='3.6' fill='#fff' opacity='0.5'/><circle cx='121.0' cy='480.8' r='2.6' fill='#fff' opacity='0.9'/><circle cx='0.1' cy='179.9' r='1.8' fill='#fff' opacity='0.7'/><circle cx='78.7' cy='650.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='54.0' cy='251.0' r='2.6' fill='#fff' opacity='0.7'/><circle cx='121.6' cy='343.2' r='1.8' fill='#fff' opacity='0.9'/></g><g filter='url(#b2)'><circle cx='73.1' cy='640.1' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='34.4' cy='445.3' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='111.0' cy='478.7' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='80.6' cy='699.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='10.5' cy='476.8' r='6' fill='#FFD27A' opacity='0.25'/><circle cx='60.3' cy='591.3' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='94.4' cy='506.3' r='6' fill='#FFD27A' opacity='0.25'/><circle cx='87.5' cy='517.1' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='118.2' cy='579.9' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='107.1' cy='444.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='37.9' cy='631.2' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='88.6' cy='447.2' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='83.0' cy='659.4' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='6.3' cy='589.4' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='106.3' cy='587.3' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='94.0' cy='555.5' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='86.0' cy='610.7' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='59.8' cy='624.2' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='107.6' cy='565.6' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='100.5' cy='627.5' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='38.4' cy='650.8' r='6' fill='#FFD27A' opacity='0.25'/><circle cx='24.7' cy='627.7' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='66.8' cy='554.9' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='13.7' cy='502.1' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='81.0' cy='446.9' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='116.6' cy='709.6' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='11.5' cy='667.4' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='79.0' cy='697.1' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='118.3' cy='630.6' r='6' fill='#FFD27A' opacity='0.25'/><circle cx='26.7' cy='490.0' r='4' fill='#FFD27A' opacity='0.25'/></g><rect x='-14' y='716' width='155' height='22' fill='#E6D6B6'/><rect x='-14' y='716' width='155' height='4' fill='#fff' opacity='.3'/><rect x='140' y='40' width='165' height='845' fill='url(#curt)'/><rect x='140' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='150' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='162' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='172' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='184' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='194' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='206' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='216' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='228' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='238' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='250' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='260' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='272' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='282' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='140' y='40' width='165' height='22' fill='#000' opacity='.25'/><rect x='-480' y='100' width='147' height='640' fill='#D8C6A4'/><rect x='-470.0' y='115' width='59.5' height='185' fill='url(#night)'/><rect x='-404.5' y='115' width='59.5' height='185' fill='url(#night)'/><rect x='-470.0' y='306' width='59.5' height='134' fill='url(#night)'/><rect x='-404.5' y='306' width='59.5' height='134' fill='url(#night)'/><rect x='-470.0' y='446' width='59.5' height='270' fill='url(#night)'/><rect x='-404.5' y='446' width='59.5' height='270' fill='url(#night)'/><g filter='url(#b1)'><circle cx='-392.2' cy='141.2' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-422.6' cy='158.3' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-398.1' cy='561.1' r='1.8' fill='#fff' opacity='0.5'/><circle cx='-416.0' cy='304.1' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-425.8' cy='509.3' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-382.8' cy='205.8' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-401.3' cy='247.6' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-440.5' cy='615.4' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-348.1' cy='600.6' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-377.9' cy='222.8' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-427.3' cy='459.5' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-362.1' cy='419.4' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-421.3' cy='393.0' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-370.4' cy='132.7' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-364.0' cy='682.7' r='3.6' fill='#fff' opacity='0.9'/><circle cx='-370.7' cy='565.5' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-408.6' cy='242.1' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-365.5' cy='289.2' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-422.7' cy='549.4' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-433.0' cy='494.4' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-465.5' cy='711.8' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-447.4' cy='153.0' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-446.7' cy='232.6' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-387.3' cy='324.5' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-432.4' cy='676.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-411.8' cy='174.9' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-450.1' cy='340.2' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-451.0' cy='267.7' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-376.2' cy='518.9' r='1.3' fill='#fff' opacity='0.7'/><circle cx='-358.0' cy='321.9' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-352.8' cy='528.3' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-363.9' cy='208.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-413.3' cy='259.2' r='1.8' fill='#fff' opacity='0.5'/><circle cx='-444.9' cy='130.0' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-460.2' cy='356.0' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-431.0' cy='396.3' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-378.5' cy='546.5' r='1.8' fill='#fff' opacity='0.5'/><circle cx='-448.0' cy='240.5' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-393.9' cy='551.6' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-412.3' cy='387.3' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-464.4' cy='444.6' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-380.4' cy='257.4' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-353.0' cy='147.3' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-463.7' cy='353.8' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-438.1' cy='359.9' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-463.6' cy='137.6' r='1.8' fill='#fff' opacity='0.5'/><circle cx='-383.0' cy='500.0' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-440.8' cy='672.1' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-402.3' cy='668.7' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-443.2' cy='125.5' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-417.1' cy='576.6' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-468.5' cy='569.5' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-400.7' cy='198.4' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-372.5' cy='273.4' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-453.4' cy='437.6' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-382.9' cy='595.1' r='1.8' fill='#fff' opacity='0.7'/><circle cx='-462.3' cy='536.1' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-445.0' cy='286.9' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-461.0' cy='577.4' r='3.6' fill='#fff' opacity='0.9'/><circle cx='-470.0' cy='286.8' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-466.5' cy='201.2' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-464.1' cy='372.0' r='1.3' fill='#fff' opacity='0.7'/><circle cx='-399.8' cy='308.1' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-452.8' cy='414.1' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-465.7' cy='441.0' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-454.8' cy='697.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-362.5' cy='685.5' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-404.1' cy='190.3' r='1.8' fill='#fff' opacity='0.7'/><circle cx='-425.2' cy='213.1' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-347.1' cy='276.2' r='1.8' fill='#fff' opacity='0.9'/></g><g filter='url(#b2)'><circle cx='-383.8' cy='560.5' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='-450.6' cy='525.6' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-396.6' cy='486.3' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='-358.2' cy='583.8' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='-463.8' cy='474.3' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='-458.1' cy='704.1' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='-437.4' cy='630.4' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='-411.5' cy='494.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-400.4' cy='536.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-424.2' cy='507.0' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='-394.1' cy='548.2' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-370.0' cy='572.3' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-444.8' cy='466.7' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='-362.3' cy='493.8' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='-386.8' cy='673.0' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='-373.6' cy='541.6' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-406.2' cy='598.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-461.5' cy='623.0' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='-406.0' cy='575.3' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='-386.0' cy='561.4' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='-401.0' cy='456.5' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-423.0' cy='600.3' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='-440.6' cy='517.3' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-376.6' cy='604.9' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='-429.3' cy='690.9' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='-437.5' cy='450.2' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='-355.3' cy='521.2' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='-373.5' cy='691.7' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='-400.5' cy='570.4' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-437.0' cy='703.2' r='9' fill='#FFD27A' opacity='0.4'/></g><rect x='-484' y='716' width='155' height='22' fill='#E6D6B6'/><rect x='-484' y='716' width='155' height='4' fill='#fff' opacity='.3'/><rect x='-320' y='40' width='165' height='845' fill='url(#curt)'/><rect x='-320' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='-310' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-298' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='-288' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-276' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='-266' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-254' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='-244' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-232' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='-222' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-210' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='-200' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-188' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='-178' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-320' y='40' width='165' height='22' fill='#000' opacity='.25'/><rect x='335' y='258' width='92' height='168' fill='#5C3A1E'/><rect x='341' y='264' width='80' height='156' fill='#2A180B'/><rect x='346' y='269' width='70' height='146' fill='#E5D6B4'/><rect x='354' y='277' width='54' height='130' fill='url(#art)'/><polygon points='381,296 386,296 390,380 377,380' fill='#1B1A1A' opacity='.85'/><rect x='346' y='269' width='70' height='146' fill='#FFB060' opacity='.12'/><rect x='470' y='552' width='260' height='318' fill='url(#brickG)'/><rect x='470' y='552' width='260' height='318' fill='url(#brick)' opacity='.7'/><rect x='413' y='550' width='58' height='324' fill='url(#pillar)'/><rect x='705' y='550' width='70' height='324' fill='url(#pillar)'/><path d='M425 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M437 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M449 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M461 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M720 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M734 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M748 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M762 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><rect x='498' y='652' width='190' height='230' fill='#17110D'/><rect x='510' y='664' width='166' height='176' fill='url(#glass)'/><rect x='510' y='664' width='166' height='176' fill='url(#brick)' opacity='.25'/><g filter='url(#b2)'><circle cx='576.6' cy='672.5' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='543.4' cy='775.2' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='610.5' cy='733.1' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='652.9' cy='780.8' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='652.6' cy='705.6' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='638.8' cy='684.3' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='613.5' cy='793.1' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='525.7' cy='761.4' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='628.1' cy='737.9' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='597.4' cy='814.9' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='559.2' cy='767.6' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='581.0' cy='695.6' r='4' fill='#FFD27A' opacity='0.8'/><circle cx='601.5' cy='761.0' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='566.2' cy='688.2' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='628.3' cy='681.7' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='644.5' cy='823.2' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='647.0' cy='773.9' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='610.8' cy='798.1' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='545.8' cy='696.8' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='539.4' cy='769.3' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='632.7' cy='788.3' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='653.6' cy='758.8' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='649.9' cy='809.5' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='641.4' cy='702.9' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='542.6' cy='812.8' r='6' fill='#FFD27A' opacity='0.35'/><circle cx='553.9' cy='820.7' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='516.9' cy='826.9' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='621.3' cy='750.3' r='4' fill='#FFD27A' opacity='0.8'/><circle cx='527.1' cy='792.0' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='561.6' cy='690.5' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='631.6' cy='702.9' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='537.8' cy='815.1' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='634.0' cy='686.0' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='578.8' cy='821.0' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='582.6' cy='706.8' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='618.6' cy='683.6' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='601.2' cy='740.3' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='646.0' cy='807.2' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='585.7' cy='692.4' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='642.0' cy='694.2' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='554.6' cy='744.4' r='4' fill='#FFD27A' opacity='0.8'/><circle cx='528.1' cy='825.5' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='517.9' cy='754.0' r='4' fill='#FFD27A' opacity='0.8'/><circle cx='663.0' cy='780.6' r='6' fill='#FFD27A' opacity='0.35'/><circle cx='524.2' cy='734.0' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='648.5' cy='820.5' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='611.2' cy='764.8' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='580.9' cy='786.3' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='518.3' cy='800.9' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='538.8' cy='795.4' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='669.1' cy='706.2' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='557.7' cy='746.2' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='618.6' cy='691.5' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='527.8' cy='780.6' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='652.3' cy='703.1' r='3' fill='#FFD27A' opacity='0.8'/></g><ellipse cx='620' cy='780' rx='70' ry='55' fill='#FF8A2A' opacity='.55' filter='url(#b14)'/><rect x='540' y='812' width='120' height='18' rx='9' fill='#1E1008'/><g filter='url(#b2)'><path d='M578.0 828.0 C573.8 796.5 589.2 786.0 593.4 758.0 C594.8 786.0 610.9 796.5 606.0 828.0Z' fill='url(#fl1)'/><path d='M591.0 828.0 C585.9 780.8 604.6 765.0 609.7 723.0 C611.4 765.0 631.0 780.8 625.0 828.0Z' fill='url(#fl1)'/><path d='M605.0 828.0 C599.3 770.4 620.2 751.2 625.9 700.0 C627.8 751.2 649.6 770.4 643.0 828.0Z' fill='url(#fl1)'/><path d='M624.0 828.0 C619.2 783.9 636.8 769.2 641.6 730.0 C643.2 769.2 661.6 783.9 656.0 828.0Z' fill='url(#fl1)'/><path d='M643.0 828.0 C639.1 799.2 653.4 789.6 657.3 764.0 C658.6 789.6 673.5 799.2 669.0 828.0Z' fill='url(#fl1)'/><path d='M606.0 828.0 C602.4 792.0 615.6 780.0 619.2 748.0 C620.4 780.0 634.2 792.0 630.0 828.0Z' fill='url(#fl1)'/><path d='M605.0 828.0 C602.3 804.6 612.2 796.8 614.9 776.0 C615.8 796.8 626.1 804.6 623.0 828.0Z' fill='url(#fl2)'/><path d='M619.0 828.0 C615.7 792.0 627.8 780.0 631.1 748.0 C632.2 780.0 644.9 792.0 641.0 828.0Z' fill='url(#fl2)'/><path d='M636.0 828.0 C633.6 807.3 642.4 800.4 644.8 782.0 C645.6 800.4 654.8 807.3 652.0 828.0Z' fill='url(#fl2)'/></g><rect x='540' y='826' width='120' height='5' fill='#FF8A2A' opacity='.9'/><g stroke='#0B0806' stroke-width='3'><path d='M510 846H676'/><path d='M510 856H676'/><path d='M510 866H676'/></g><polygon points='470,872 760,872 790,930 440,930' fill='url(#brickG)'/><polygon points='470,872 760,872 750,884 480,884' fill='#C98B62' opacity='.6'/><rect x='440' y='930' width='350' height='12' fill='#000' opacity='.35'/><rect x='360' y='540' width='440' height='20' fill='#CFC2AB'/><rect x='370' y='520' width='430' height='24' fill='#F1E8D6'/><rect x='370' y='520' width='430' height='4' fill='#fff' opacity='.5'/><rect x='360' y='546' width='440' height='6' fill='#000' opacity='.18'/><path d='M366 520Q560 470 800 520' fill='none' stroke='#0A2E18' stroke-width='34' stroke-linecap='round'/><path d='M366 516Q560 466 800 516' fill='none' stroke='#2C7A45' stroke-width='16' stroke-linecap='round' stroke-dasharray='5 8' opacity='.85'/><circle cx='372.4' cy='520.5' r='4' fill='#FFE3A0'/><circle cx='385.1' cy='509.4' r='3' fill='#FFE3A0'/><circle cx='397.9' cy='516.2' r='5' fill='#FFE3A0'/><circle cx='410.7' cy='502.9' r='4' fill='#FFE3A0'/><circle cx='423.4' cy='503.7' r='5' fill='#C9232B'/><circle cx='436.2' cy='502.5' r='3' fill='#FFD27A'/><circle cx='449.0' cy='500.1' r='5' fill='#FFE3A0'/><circle cx='461.7' cy='498.2' r='3' fill='#FFE3A0'/><circle cx='474.5' cy='497.7' r='4' fill='#FFE3A0'/><circle cx='487.3' cy='498.4' r='4' fill='#FFD27A'/><circle cx='500.0' cy='502.2' r='3' fill='#C9232B'/><circle cx='512.8' cy='489.8' r='3' fill='#FFE3A0'/><circle cx='525.6' cy='490.4' r='4' fill='#FFE3A0'/><circle cx='538.3' cy='488.2' r='3' fill='#FFE3A0'/><circle cx='551.1' cy='490.3' r='5' fill='#FFD27A'/><circle cx='563.9' cy='496.7' r='3' fill='#FFD27A'/><circle cx='576.6' cy='487.5' r='4' fill='#C9232B'/><circle cx='589.4' cy='496.3' r='5' fill='#C9232B'/><circle cx='602.1' cy='492.5' r='3' fill='#FFE3A0'/><circle cx='614.9' cy='498.6' r='4' fill='#C9232B'/><circle cx='627.7' cy='496.6' r='5' fill='#FFE3A0'/><circle cx='640.4' cy='500.6' r='4' fill='#FFD27A'/><circle cx='653.2' cy='496.7' r='5' fill='#FFE3A0'/><circle cx='666.0' cy='498.4' r='3' fill='#FFD27A'/><circle cx='678.7' cy='498.2' r='4' fill='#FFE3A0'/><circle cx='691.5' cy='504.3' r='4' fill='#C9232B'/><circle cx='704.3' cy='504.8' r='3' fill='#FFE3A0'/><circle cx='717.0' cy='500.7' r='4' fill='#FFE3A0'/><circle cx='729.8' cy='505.2' r='3' fill='#FFE3A0'/><circle cx='742.6' cy='501.0' r='5' fill='#FFE3A0'/><circle cx='755.3' cy='504.2' r='3' fill='#C9232B'/><circle cx='768.1' cy='516.8' r='4' fill='#C9232B'/><circle cx='780.9' cy='513.6' r='3' fill='#FFE3A0'/><circle cx='793.6' cy='513.7' r='3' fill='#C9232B'/><rect x='425' y='464' width='16' height='56' fill='#F1E7D0'/><ellipse cx='433' cy='450' rx='4' ry='10' fill='#FFC24A'/><circle cx='433' cy='450' r='26' fill='#FFC060' opacity='.4' filter='url(#b6)'/><rect x='460' y='472' width='16' height='48' fill='#F1E7D0'/><ellipse cx='468' cy='458' rx='4' ry='10' fill='#FFC24A'/><circle cx='468' cy='458' r='26' fill='#FFC060' opacity='.4' filter='url(#b6)'/><rect x='490' y='472' width='16' height='48' fill='#F1E7D0'/><ellipse cx='498' cy='458' rx='4' ry='10' fill='#FFC24A'/><circle cx='498' cy='458' r='26' fill='#FFC060' opacity='.4' filter='url(#b6)'/><g transform='translate(432.0 466.0) scale(0.9)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(492.0 500.0) scale(0.6)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><rect x='690' y='430' width='4' height='84' fill='#1B1412'/><rect x='685' y='500' width='14' height='6' fill='#1B1412'/><rect x='686' y='372' width='12' height='62' fill='#EADFC6'/><ellipse cx='692' cy='362' rx='4' ry='10' fill='#FFC24A'/><circle cx='692' cy='362' r='24' fill='#FFC060' opacity='.4' filter='url(#b6)'/><rect x='726' y='430' width='4' height='84' fill='#1B1412'/><rect x='721' y='500' width='14' height='6' fill='#1B1412'/><rect x='722' y='372' width='12' height='62' fill='#EADFC6'/><ellipse cx='728' cy='362' rx='4' ry='10' fill='#FFC24A'/><circle cx='728' cy='362' r='24' fill='#FFC060' opacity='.4' filter='url(#b6)'/><g transform='translate(398.0 552.0) scale(1.3)'><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='#B01E27'/><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='url(#shadeR)' opacity='.55'/><rect x='-3' y='-6' width='40' height='20' rx='5' fill='#F2EBDD'/><path d='M17 -6 v-12' stroke='#C9A55A' stroke-width='3'/></g><g transform='translate(472.0 552.0) scale(1.3)'><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='#B01E27'/><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='url(#shadeR)' opacity='.55'/><rect x='-3' y='-6' width='40' height='20' rx='5' fill='#F2EBDD'/><path d='M17 -6 v-12' stroke='#C9A55A' stroke-width='3'/></g><g transform='translate(556.0 552.0) scale(1.3)'><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='#B8A67F'/><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='url(#shadeR)' opacity='.55'/><rect x='-3' y='-6' width='40' height='20' rx='5' fill='#F2EBDD'/><path d='M17 -6 v-12' stroke='#C9A55A' stroke-width='3'/></g><g transform='translate(646.0 552.0) scale(1.3)'><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='#B01E27'/><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='url(#shadeR)' opacity='.55'/><rect x='-3' y='-6' width='40' height='20' rx='5' fill='#F2EBDD'/><path d='M17 -6 v-12' stroke='#C9A55A' stroke-width='3'/></g><circle cx='588' cy='262' r='78' fill='none' stroke='#0C2A17' stroke-width='38'/><circle cx='588' cy='262' r='78' fill='none' stroke='#2F6E43' stroke-width='18' stroke-dasharray='4 6' opacity='.85'/><circle cx='668.6' cy='260.2' r='4' fill='#B22A2A'/><circle cx='666.1' cy='296.7' r='4' fill='#8C5B31'/><circle cx='647.1' cy='324.5' r='6' fill='#6B4524'/><circle cx='619.1' cy='323.4' r='7' fill='#D9B67A'/><circle cx='582.8' cy='342.8' r='4' fill='#D9B67A'/><circle cx='559.5' cy='339.3' r='7' fill='#D9B67A'/><circle cx='533.5' cy='309.7' r='7' fill='#6B4524'/><circle cx='509.3' cy='286.4' r='7' fill='#6B4524'/><circle cx='505.7' cy='264.7' r='6' fill='#6B4524'/><circle cx='518.4' cy='219.4' r='6' fill='#6B4524'/><circle cx='538.5' cy='206.8' r='6' fill='#B22A2A'/><circle cx='558.4' cy='181.7' r='6' fill='#D9B67A'/><circle cx='593.7' cy='191.1' r='4' fill='#B22A2A'/><circle cx='622.9' cy='189.8' r='6' fill='#6B4524'/><circle cx='652.1' cy='201.9' r='7' fill='#D9B67A'/><circle cx='663.0' cy='239.2' r='6' fill='#8C5B31'/><path d='M588 186L562 168L568 196Z M588 186L614 168L608 196Z' fill='#E8DDC4'/><circle cx='588' cy='187' r='6' fill='#CDBF9F'/><polygon points='-700,930 440,1047 395,1098 -700,1320' fill='#000' opacity='.35' filter='url(#b14)'/><polygon points='-700,925 440,1042 395,1094 -700,1310' fill='url(#rugTan)'/><polygon points='-700,925 440,1042 395,1094 -700,1310' fill='#000' opacity='.0' filter='url(#fabric)'/><path d='M-700 925L440 1042' stroke='#5A4228' stroke-width='4' opacity='.7'/><path d='M395 1094L-700 1310' stroke='#FFE0B0' stroke-width='2' opacity='.18'/><ellipse cx='420' cy='968' rx='180' ry='46' fill='#000' opacity='.4' filter='url(#b6)'/><ellipse cx='420' cy='960' rx='170' ry='42' fill='#A5834F'/><ellipse cx='420' cy='960' rx='170' ry='42' fill='none' stroke='#6A4E2A' stroke-width='3'/><ellipse cx='420' cy='960' rx='170' ry='42' filter='url(#fabric)' opacity='.4'/><rect x='243' y='805' width='24' height='50' fill='#2A160B'/><g filter='url(#fol)'><polygon points='255.0,330.0 254.9,350.4 256.4,339.0 262.7,356.9 258.8,348.2 263.8,367.1 267.8,355.9 265.2,374.0 268.8,364.9 269.0,385.4 270.0,374.4 275.6,393.2 275.1,384.5 274.4,403.3 279.7,389.1 277.8,411.8 280.6,401.1 281.7,419.3 285.5,405.6 223.7,409.2 224.0,419.7 230.4,398.5 228.5,408.6 234.4,390.9 230.5,398.8 232.1,380.8 237.9,395.8 237.6,374.7 237.3,384.2 244.2,366.6 244.1,377.1 243.8,356.8 244.0,366.4 246.3,347.0 250.6,355.4 252.6,340.0 252.6,345.6' fill='url(#tG)'/><polygon points='255.0,330.0 254.9,350.4 256.4,339.0 262.7,356.9 258.8,348.2 263.8,367.1 267.8,355.9 265.2,374.0 268.8,364.9 269.0,385.4 270.0,374.4 275.6,393.2 275.1,384.5 274.4,403.3 279.7,389.1 277.8,411.8 280.6,401.1 281.7,419.3 285.5,405.6 223.7,409.2 224.0,419.7 230.4,398.5 228.5,408.6 234.4,390.9 230.5,398.8 232.1,380.8 237.9,395.8 237.6,374.7 237.3,384.2 244.2,366.6 244.1,377.1 243.8,356.8 244.0,366.4 246.3,347.0 250.6,355.4 252.6,340.0 252.6,345.6' fill='url(#tShade)'/><polygon points='255.0,374.1 256.4,391.7 262.0,380.3 264.9,404.8 263.0,393.6 265.8,409.4 272.5,403.0 270.2,418.9 277.5,411.3 276.7,429.1 282.2,419.8 281.5,435.2 286.3,427.1 287.5,446.7 288.2,436.1 292.9,456.3 297.3,443.3 296.6,460.2 301.6,453.0 207.8,451.5 212.9,463.5 214.2,442.5 219.2,454.4 220.6,435.8 222.3,443.7 221.6,427.8 226.9,439.2 231.8,419.1 232.8,429.4 232.0,409.2 237.4,418.9 239.0,403.3 241.0,409.4 247.5,389.8 247.3,399.9 252.7,382.6 251.2,393.9' fill='url(#tG)'/><polygon points='255.0,374.1 256.4,391.7 262.0,380.3 264.9,404.8 263.0,393.6 265.8,409.4 272.5,403.0 270.2,418.9 277.5,411.3 276.7,429.1 282.2,419.8 281.5,435.2 286.3,427.1 287.5,446.7 288.2,436.1 292.9,456.3 297.3,443.3 296.6,460.2 301.6,453.0 207.8,451.5 212.9,463.5 214.2,442.5 219.2,454.4 220.6,435.8 222.3,443.7 221.6,427.8 226.9,439.2 231.8,419.1 232.8,429.4 232.0,409.2 237.4,418.9 239.0,403.3 241.0,409.4 247.5,389.8 247.3,399.9 252.7,382.6 251.2,393.9' fill='url(#tShade)'/><polygon points='255.0,418.2 258.9,435.9 264.3,427.3 264.2,447.2 270.3,433.8 272.5,456.2 275.6,445.7 278.6,463.4 280.6,451.6 288.4,474.3 287.0,461.1 292.5,482.3 295.2,469.1 298.7,491.7 303.5,482.2 304.2,496.1 306.8,490.4 312.1,506.3 314.6,493.3 194.1,496.1 199.0,507.5 201.9,490.1 204.2,494.7 206.9,479.4 208.9,487.7 212.2,473.8 220.0,481.1 219.7,460.5 226.0,474.0 228.5,454.3 231.9,464.8 237.0,447.9 236.2,456.2 241.1,436.8 247.6,447.2 246.4,427.4 253.9,434.1' fill='url(#tG)'/><polygon points='255.0,418.2 258.9,435.9 264.3,427.3 264.2,447.2 270.3,433.8 272.5,456.2 275.6,445.7 278.6,463.4 280.6,451.6 288.4,474.3 287.0,461.1 292.5,482.3 295.2,469.1 298.7,491.7 303.5,482.2 304.2,496.1 306.8,490.4 312.1,506.3 314.6,493.3 194.1,496.1 199.0,507.5 201.9,490.1 204.2,494.7 206.9,479.4 208.9,487.7 212.2,473.8 220.0,481.1 219.7,460.5 226.0,474.0 228.5,454.3 231.9,464.8 237.0,447.9 236.2,456.2 241.1,436.8 247.6,447.2 246.4,427.4 253.9,434.1' fill='url(#tShade)'/><polygon points='255.0,462.3 258.6,477.4 260.9,469.4 270.0,489.5 273.7,478.5 275.6,497.5 278.4,492.3 282.7,511.1 287.7,498.8 291.6,518.0 299.6,505.8 299.4,523.8 305.7,517.4 312.3,536.1 315.0,525.7 320.3,543.2 321.4,532.4 328.7,552.1 329.0,541.8 181.1,537.8 183.4,551.1 186.4,533.8 191.9,539.9 195.6,525.0 202.3,535.1 205.1,515.3 210.1,527.8 213.8,509.5 216.6,516.1 223.8,500.0 224.4,510.6 228.0,490.3 236.0,498.4 240.8,480.3 241.6,490.5 249.3,468.4 250.6,477.8' fill='url(#tG)'/><polygon points='255.0,462.3 258.6,477.4 260.9,469.4 270.0,489.5 273.7,478.5 275.6,497.5 278.4,492.3 282.7,511.1 287.7,498.8 291.6,518.0 299.6,505.8 299.4,523.8 305.7,517.4 312.3,536.1 315.0,525.7 320.3,543.2 321.4,532.4 328.7,552.1 329.0,541.8 181.1,537.8 183.4,551.1 186.4,533.8 191.9,539.9 195.6,525.0 202.3,535.1 205.1,515.3 210.1,527.8 213.8,509.5 216.6,516.1 223.8,500.0 224.4,510.6 228.0,490.3 236.0,498.4 240.8,480.3 241.6,490.5 249.3,468.4 250.6,477.8' fill='url(#tShade)'/><polygon points='255.0,506.4 260.2,525.9 265.1,512.9 271.3,533.1 273.0,523.9 278.6,542.6 287.3,531.2 291.6,554.1 298.5,545.1 302.7,563.2 307.3,548.8 311.2,571.7 314.7,558.4 321.1,578.4 327.1,570.7 331.9,588.2 338.9,576.5 339.5,593.2 346.6,581.9 163.6,583.5 170.9,596.2 172.2,573.6 177.1,587.9 183.3,565.1 191.2,578.9 196.1,560.2 201.0,568.3 203.6,553.6 209.1,561.1 211.6,542.8 221.5,551.9 222.5,535.3 232.0,541.2 231.9,523.9 236.9,535.9 244.3,518.0 247.5,521.3' fill='url(#tG)'/><polygon points='255.0,506.4 260.2,525.9 265.1,512.9 271.3,533.1 273.0,523.9 278.6,542.6 287.3,531.2 291.6,554.1 298.5,545.1 302.7,563.2 307.3,548.8 311.2,571.7 314.7,558.4 321.1,578.4 327.1,570.7 331.9,588.2 338.9,576.5 339.5,593.2 346.6,581.9 163.6,583.5 170.9,596.2 172.2,573.6 177.1,587.9 183.3,565.1 191.2,578.9 196.1,560.2 201.0,568.3 203.6,553.6 209.1,561.1 211.6,542.8 221.5,551.9 222.5,535.3 232.0,541.2 231.9,523.9 236.9,535.9 244.3,518.0 247.5,521.3' fill='url(#tShade)'/><polygon points='255.0,550.5 258.8,567.2 267.4,560.0 274.1,575.6 281.5,567.8 283.7,587.2 289.3,577.7 295.6,597.6 303.0,589.8 309.2,604.5 314.6,595.1 318.0,612.7 329.7,605.8 330.3,621.5 337.4,614.5 343.7,630.8 348.4,619.5 356.4,636.6 360.5,629.8 147.6,627.2 151.4,641.0 156.4,621.1 164.2,628.2 169.2,614.4 177.4,619.5 182.5,601.9 187.4,613.0 196.3,597.6 202.2,602.3 204.8,587.1 210.7,595.5 218.2,580.1 222.2,585.8 228.3,568.9 235.3,580.9 246.0,558.5 247.9,567.6' fill='url(#tG)'/><polygon points='255.0,550.5 258.8,567.2 267.4,560.0 274.1,575.6 281.5,567.8 283.7,587.2 289.3,577.7 295.6,597.6 303.0,589.8 309.2,604.5 314.6,595.1 318.0,612.7 329.7,605.8 330.3,621.5 337.4,614.5 343.7,630.8 348.4,619.5 356.4,636.6 360.5,629.8 147.6,627.2 151.4,641.0 156.4,621.1 164.2,628.2 169.2,614.4 177.4,619.5 182.5,601.9 187.4,613.0 196.3,597.6 202.2,602.3 204.8,587.1 210.7,595.5 218.2,580.1 222.2,585.8 228.3,568.9 235.3,580.9 246.0,558.5 247.9,567.6' fill='url(#tShade)'/><polygon points='255.0,594.5 258.9,613.6 270.2,601.2 276.7,620.1 284.8,613.9 290.8,634.0 296.5,624.7 302.0,639.6 309.2,632.6 315.4,648.5 321.8,642.2 332.3,659.2 336.9,646.2 341.2,667.4 352.3,658.7 355.9,675.1 362.0,664.0 372.4,679.2 376.0,673.6 134.4,671.1 137.2,682.8 142.6,665.3 149.4,676.8 159.4,655.1 164.7,664.2 175.0,648.3 179.5,658.8 187.2,637.6 195.9,649.6 197.8,629.3 206.4,641.4 212.3,624.2 218.6,633.2 225.7,613.7 235.2,624.4 241.9,601.9 247.8,611.3' fill='url(#tG)'/><polygon points='255.0,594.5 258.9,613.6 270.2,601.2 276.7,620.1 284.8,613.9 290.8,634.0 296.5,624.7 302.0,639.6 309.2,632.6 315.4,648.5 321.8,642.2 332.3,659.2 336.9,646.2 341.2,667.4 352.3,658.7 355.9,675.1 362.0,664.0 372.4,679.2 376.0,673.6 134.4,671.1 137.2,682.8 142.6,665.3 149.4,676.8 159.4,655.1 164.7,664.2 175.0,648.3 179.5,658.8 187.2,637.6 195.9,649.6 197.8,629.3 206.4,641.4 212.3,624.2 218.6,633.2 225.7,613.7 235.2,624.4 241.9,601.9 247.8,611.3' fill='url(#tShade)'/><polygon points='255.0,638.6 261.2,657.1 270.9,649.5 279.0,667.6 286.6,657.6 296.2,678.7 298.3,663.3 306.9,682.6 318.3,674.3 326.3,695.4 332.6,682.6 337.9,702.0 348.2,693.3 355.8,712.1 365.3,698.2 370.8,716.4 379.5,706.9 387.8,724.9 394.4,715.1 114.1,714.7 124.7,728.9 133.7,707.5 141.4,715.6 146.6,703.0 154.3,712.4 165.5,694.5 167.7,704.7 177.4,684.1 183.9,694.9 192.0,675.0 199.2,684.2 210.7,667.3 214.5,675.1 226.2,659.3 234.4,666.9 241.3,648.6 246.0,659.4' fill='url(#tG)'/><polygon points='255.0,638.6 261.2,657.1 270.9,649.5 279.0,667.6 286.6,657.6 296.2,678.7 298.3,663.3 306.9,682.6 318.3,674.3 326.3,695.4 332.6,682.6 337.9,702.0 348.2,693.3 355.8,712.1 365.3,698.2 370.8,716.4 379.5,706.9 387.8,724.9 394.4,715.1 114.1,714.7 124.7,728.9 133.7,707.5 141.4,715.6 146.6,703.0 154.3,712.4 165.5,694.5 167.7,704.7 177.4,684.1 183.9,694.9 192.0,675.0 199.2,684.2 210.7,667.3 214.5,675.1 226.2,659.3 234.4,666.9 241.3,648.6 246.0,659.4' fill='url(#tShade)'/><polygon points='255.0,682.7 263.1,700.5 274.2,689.8 282.5,710.5 289.2,702.1 296.2,718.3 307.6,708.7 312.8,726.5 323.1,718.9 332.9,734.4 341.6,724.7 350.3,746.9 355.5,733.7 363.5,755.7 376.9,743.9 381.5,760.0 389.1,754.0 400.1,773.3 409.2,761.9 100.0,758.7 107.5,770.4 120.1,754.7 125.6,763.9 135.7,741.3 146.7,752.3 152.6,734.5 163.7,744.2 170.4,727.3 175.4,737.4 189.1,717.5 194.6,727.0 203.3,709.2 214.0,718.3 219.5,699.7 231.8,712.2 240.8,689.4 246.8,699.1' fill='url(#tG)'/><polygon points='255.0,682.7 263.1,700.5 274.2,689.8 282.5,710.5 289.2,702.1 296.2,718.3 307.6,708.7 312.8,726.5 323.1,718.9 332.9,734.4 341.6,724.7 350.3,746.9 355.5,733.7 363.5,755.7 376.9,743.9 381.5,760.0 389.1,754.0 400.1,773.3 409.2,761.9 100.0,758.7 107.5,770.4 120.1,754.7 125.6,763.9 135.7,741.3 146.7,752.3 152.6,734.5 163.7,744.2 170.4,727.3 175.4,737.4 189.1,717.5 194.6,727.0 203.3,709.2 214.0,718.3 219.5,699.7 231.8,712.2 240.8,689.4 246.8,699.1' fill='url(#tShade)'/><polygon points='255.0,726.8 264.6,745.5 271.1,736.8 285.4,752.3 291.5,743.2 304.7,762.3 310.5,752.5 320.5,773.7 329.6,760.9 341.8,781.6 348.5,769.2 356.2,788.8 368.4,777.9 378.8,799.0 386.0,791.1 398.5,805.0 405.3,799.2 412.2,814.3 426.0,807.4 83.1,804.5 92.3,817.4 102.0,796.9 114.6,806.4 122.5,786.4 133.6,798.0 142.1,778.3 152.7,787.1 161.5,771.2 173.0,781.3 180.0,765.6 191.5,771.4 196.9,754.4 206.4,762.5 218.0,748.2 227.0,757.6 235.8,736.9 245.4,742.0' fill='url(#tG)'/><polygon points='255.0,726.8 264.6,745.5 271.1,736.8 285.4,752.3 291.5,743.2 304.7,762.3 310.5,752.5 320.5,773.7 329.6,760.9 341.8,781.6 348.5,769.2 356.2,788.8 368.4,777.9 378.8,799.0 386.0,791.1 398.5,805.0 405.3,799.2 412.2,814.3 426.0,807.4 83.1,804.5 92.3,817.4 102.0,796.9 114.6,806.4 122.5,786.4 133.6,798.0 142.1,778.3 152.7,787.1 161.5,771.2 173.0,781.3 180.0,765.6 191.5,771.4 196.9,754.4 206.4,762.5 218.0,748.2 227.0,757.6 235.8,736.9 245.4,742.0' fill='url(#tShade)'/><polygon points='255.0,770.9 263.3,786.4 275.7,780.6 283.7,795.6 297.2,788.1 306.0,802.7 319.3,797.1 327.8,812.5 339.4,801.4 345.5,818.6 355.5,808.8 365.5,826.4 379.3,815.3 389.3,836.6 397.4,823.3 410.1,839.9 418.3,830.3 431.2,846.8 441.7,839.1 69.3,836.5 80.9,847.1 92.6,828.5 98.9,842.0 113.6,822.3 118.7,835.4 134.1,815.7 142.1,828.9 153.3,806.7 165.5,818.6 172.1,802.1 182.3,810.9 191.7,792.2 202.6,806.4 212.8,785.5 222.6,798.9 236.8,779.9 243.7,785.5' fill='url(#tG)'/><polygon points='255.0,770.9 263.3,786.4 275.7,780.6 283.7,795.6 297.2,788.1 306.0,802.7 319.3,797.1 327.8,812.5 339.4,801.4 345.5,818.6 355.5,808.8 365.5,826.4 379.3,815.3 389.3,836.6 397.4,823.3 410.1,839.9 418.3,830.3 431.2,846.8 441.7,839.1 69.3,836.5 80.9,847.1 92.6,828.5 98.9,842.0 113.6,822.3 118.7,835.4 134.1,815.7 142.1,828.9 153.3,806.7 165.5,818.6 172.1,802.1 182.3,810.9 191.7,792.2 202.6,806.4 212.8,785.5 222.6,798.9 236.8,779.9 243.7,785.5' fill='url(#tShade)'/></g><g filter='url(#b2)'><circle cx='257.4' cy='331.9' r='6' fill='#FFD98A' opacity='.45'/><circle cx='256.7' cy='333.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='263.8' cy='335.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='264.7' cy='337.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='264.2' cy='339.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='267.0' cy='341.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='263.0' cy='343.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='270.0' cy='345.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='265.4' cy='347.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='270.5' cy='349.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='268.0' cy='350.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='260.8' cy='352.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='274.3' cy='354.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='265.1' cy='356.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='268.8' cy='358.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='259.8' cy='360.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='252.5' cy='362.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='256.2' cy='364.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='255.4' cy='366.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='246.0' cy='367.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='244.5' cy='369.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='244.6' cy='371.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='232.1' cy='373.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='244.0' cy='375.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='237.2' cy='377.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='237.7' cy='379.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='241.0' cy='381.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='234.4' cy='383.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='234.6' cy='385.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='229.9' cy='386.9' r='6' fill='#FFD98A' opacity='.45'/><circle cx='242.3' cy='388.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='244.2' cy='390.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='238.1' cy='392.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='240.2' cy='394.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='239.9' cy='396.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='259.7' cy='398.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='264.6' cy='400.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='269.5' cy='402.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='264.5' cy='404.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='275.9' cy='405.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='278.2' cy='407.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='279.5' cy='409.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='282.9' cy='411.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='280.7' cy='413.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='282.0' cy='415.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='290.6' cy='417.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='276.0' cy='419.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='264.6' cy='421.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='284.6' cy='422.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='260.2' cy='424.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='271.7' cy='426.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='272.7' cy='428.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='244.2' cy='430.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='261.7' cy='432.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='261.8' cy='434.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='254.2' cy='436.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='232.2' cy='438.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='239.5' cy='440.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='234.3' cy='441.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='237.9' cy='443.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='217.5' cy='445.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='226.3' cy='447.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='230.3' cy='449.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='228.8' cy='451.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='218.2' cy='453.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='235.9' cy='455.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='209.1' cy='457.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='236.3' cy='459.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='238.0' cy='460.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='257.4' cy='462.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='250.8' cy='464.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='259.9' cy='466.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='283.7' cy='468.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='262.9' cy='470.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='285.4' cy='472.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='285.3' cy='474.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='280.9' cy='476.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='285.5' cy='477.9' r='6' fill='#FFD98A' opacity='.45'/><circle cx='293.3' cy='479.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='304.8' cy='481.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='291.0' cy='483.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='300.7' cy='485.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='273.8' cy='487.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='271.7' cy='489.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='288.5' cy='491.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='257.8' cy='493.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='249.5' cy='495.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='251.4' cy='496.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='265.8' cy='498.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='216.7' cy='500.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='250.4' cy='502.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='201.0' cy='504.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='245.1' cy='506.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='219.5' cy='508.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='187.6' cy='510.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='190.8' cy='512.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='204.2' cy='514.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='200.4' cy='515.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='203.8' cy='517.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='232.9' cy='519.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='213.2' cy='521.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='226.1' cy='523.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='233.1' cy='525.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='220.8' cy='527.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='265.4' cy='529.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='256.9' cy='531.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='229.1' cy='532.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='273.7' cy='534.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='314.8' cy='536.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='294.8' cy='538.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='305.9' cy='540.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='298.7' cy='542.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='313.8' cy='544.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='288.0' cy='546.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='320.7' cy='548.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='330.9' cy='550.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='327.2' cy='551.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='305.6' cy='553.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='283.6' cy='555.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='289.4' cy='557.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='328.0' cy='559.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='264.3' cy='561.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='277.6' cy='563.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='273.1' cy='565.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='278.1' cy='567.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='245.2' cy='569.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='207.5' cy='570.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='186.7' cy='572.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='222.9' cy='574.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='229.9' cy='576.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='212.5' cy='578.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='216.1' cy='580.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='206.4' cy='582.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='216.9' cy='584.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='195.3' cy='586.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='183.9' cy='587.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='168.3' cy='589.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='208.7' cy='591.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='234.4' cy='593.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='225.5' cy='595.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='267.6' cy='597.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='229.2' cy='599.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='281.3' cy='601.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='304.4' cy='603.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='323.8' cy='605.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='323.3' cy='606.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='277.5' cy='608.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='301.1' cy='610.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='322.6' cy='612.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='300.1' cy='614.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='309.2' cy='616.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='302.1' cy='618.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='312.0' cy='620.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='331.6' cy='622.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='324.6' cy='624.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='299.7' cy='625.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='300.7' cy='627.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='254.6' cy='629.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='256.8' cy='631.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='303.4' cy='633.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='260.5' cy='635.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='274.4' cy='637.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='224.4' cy='639.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='237.7' cy='641.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='229.3' cy='642.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='169.2' cy='644.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='176.3' cy='646.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='194.5' cy='648.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='193.5' cy='650.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='162.6' cy='652.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='185.5' cy='654.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='190.1' cy='656.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='211.3' cy='658.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='231.7' cy='660.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='226.0' cy='661.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='203.0' cy='663.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='262.7' cy='665.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='209.7' cy='667.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='258.2' cy='669.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='295.7' cy='671.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='352.3' cy='673.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='283.5' cy='675.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='348.0' cy='677.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='340.6' cy='679.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='323.8' cy='680.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='362.8' cy='682.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='362.4' cy='684.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='356.1' cy='686.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='325.9' cy='688.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='286.0' cy='690.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='307.0' cy='692.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='277.1' cy='694.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='300.1' cy='696.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='267.1' cy='697.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='294.3' cy='699.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='260.9' cy='701.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='231.7' cy='703.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='229.5' cy='705.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='176.7' cy='707.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='213.3' cy='709.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='199.8' cy='711.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='191.3' cy='713.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='196.0' cy='715.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='142.6' cy='716.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='186.4' cy='718.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='185.6' cy='720.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='141.4' cy='722.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='188.7' cy='724.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='184.6' cy='726.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='230.1' cy='728.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='229.5' cy='730.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='232.7' cy='732.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='243.8' cy='734.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='206.5' cy='735.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='286.2' cy='737.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='249.2' cy='739.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='324.0' cy='741.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='356.8' cy='743.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='299.0' cy='745.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='326.3' cy='747.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='326.1' cy='749.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='314.2' cy='751.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='324.1' cy='752.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='367.2' cy='754.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='332.5' cy='756.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='328.1' cy='758.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='291.4' cy='760.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='300.5' cy='762.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='340.3' cy='764.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='284.5' cy='766.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='254.3' cy='768.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='257.3' cy='770.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='271.9' cy='771.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='224.7' cy='773.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='209.9' cy='775.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='209.9' cy='777.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='107.6' cy='779.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='153.0' cy='781.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='132.7' cy='783.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='175.5' cy='785.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='169.2' cy='787.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='145.1' cy='789.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='98.4' cy='790.9' r='6' fill='#FFD98A' opacity='.45'/><circle cx='175.0' cy='792.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='157.3' cy='794.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='167.0' cy='796.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='179.2' cy='798.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='262.4' cy='800.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='225.0' cy='802.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='228.2' cy='804.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='245.5' cy='806.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='299.9' cy='807.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='294.5' cy='809.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='383.1' cy='811.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='317.6' cy='813.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='333.5' cy='815.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='416.9' cy='817.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='377.1' cy='819.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='419.9' cy='821.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='383.5' cy='823.1' r='10' fill='#FFD98A' opacity='.45'/></g><circle cx='257.4' cy='331.9' r='1.9' fill='#FFF6DA'/><circle cx='256.7' cy='333.8' r='1.9' fill='#FFF6DA'/><circle cx='263.8' cy='335.7' r='1.9' fill='#FFF6DA'/><circle cx='264.7' cy='337.6' r='1.9' fill='#FFF6DA'/><circle cx='264.2' cy='339.5' r='1.9' fill='#FFF6DA'/><circle cx='267.0' cy='341.4' r='1.9' fill='#FFF6DA'/><circle cx='263.0' cy='343.3' r='1.9' fill='#FFF6DA'/><circle cx='270.0' cy='345.2' r='1.9' fill='#FFF6DA'/><circle cx='265.4' cy='347.1' r='1.9' fill='#FFF6DA'/><circle cx='270.5' cy='349.0' r='1.9' fill='#FFF6DA'/><circle cx='268.0' cy='350.9' r='1.9' fill='#FFF6DA'/><circle cx='260.8' cy='352.8' r='1.9' fill='#FFF6DA'/><circle cx='274.3' cy='354.7' r='1.9' fill='#FFF6DA'/><circle cx='265.1' cy='356.6' r='1.9' fill='#FFF6DA'/><circle cx='268.8' cy='358.4' r='1.9' fill='#FFF6DA'/><circle cx='259.8' cy='360.3' r='1.9' fill='#FFF6DA'/><circle cx='252.5' cy='362.2' r='1.9' fill='#FFF6DA'/><circle cx='256.2' cy='364.1' r='1.9' fill='#FFF6DA'/><circle cx='255.4' cy='366.0' r='1.9' fill='#FFF6DA'/><circle cx='246.0' cy='367.9' r='1.9' fill='#FFF6DA'/><circle cx='244.5' cy='369.8' r='1.9' fill='#FFF6DA'/><circle cx='244.6' cy='371.7' r='1.9' fill='#FFF6DA'/><circle cx='232.1' cy='373.6' r='1.9' fill='#FFF6DA'/><circle cx='244.0' cy='375.5' r='1.9' fill='#FFF6DA'/><circle cx='237.2' cy='377.4' r='1.9' fill='#FFF6DA'/><circle cx='237.7' cy='379.3' r='1.9' fill='#FFF6DA'/><circle cx='241.0' cy='381.2' r='1.9' fill='#FFF6DA'/><circle cx='234.4' cy='383.1' r='1.9' fill='#FFF6DA'/><circle cx='234.6' cy='385.0' r='1.9' fill='#FFF6DA'/><circle cx='229.9' cy='386.9' r='1.9' fill='#FFF6DA'/><circle cx='242.3' cy='388.8' r='1.9' fill='#FFF6DA'/><circle cx='244.2' cy='390.7' r='1.9' fill='#FFF6DA'/><circle cx='238.1' cy='392.6' r='1.9' fill='#FFF6DA'/><circle cx='240.2' cy='394.5' r='1.9' fill='#FFF6DA'/><circle cx='239.9' cy='396.4' r='1.9' fill='#FFF6DA'/><circle cx='259.7' cy='398.3' r='1.9' fill='#FFF6DA'/><circle cx='264.6' cy='400.2' r='1.9' fill='#FFF6DA'/><circle cx='269.5' cy='402.1' r='1.9' fill='#FFF6DA'/><circle cx='264.5' cy='404.0' r='1.9' fill='#FFF6DA'/><circle cx='275.9' cy='405.9' r='1.9' fill='#FFF6DA'/><circle cx='278.2' cy='407.8' r='1.9' fill='#FFF6DA'/><circle cx='279.5' cy='409.7' r='1.9' fill='#FFF6DA'/><circle cx='282.9' cy='411.6' r='1.9' fill='#FFF6DA'/><circle cx='280.7' cy='413.4' r='1.9' fill='#FFF6DA'/><circle cx='282.0' cy='415.3' r='1.9' fill='#FFF6DA'/><circle cx='290.6' cy='417.2' r='1.9' fill='#FFF6DA'/><circle cx='276.0' cy='419.1' r='1.9' fill='#FFF6DA'/><circle cx='264.6' cy='421.0' r='1.9' fill='#FFF6DA'/><circle cx='284.6' cy='422.9' r='1.9' fill='#FFF6DA'/><circle cx='260.2' cy='424.8' r='1.9' fill='#FFF6DA'/><circle cx='271.7' cy='426.7' r='1.9' fill='#FFF6DA'/><circle cx='272.7' cy='428.6' r='1.9' fill='#FFF6DA'/><circle cx='244.2' cy='430.5' r='1.9' fill='#FFF6DA'/><circle cx='261.7' cy='432.4' r='1.9' fill='#FFF6DA'/><circle cx='261.8' cy='434.3' r='1.9' fill='#FFF6DA'/><circle cx='254.2' cy='436.2' r='1.9' fill='#FFF6DA'/><circle cx='232.2' cy='438.1' r='1.9' fill='#FFF6DA'/><circle cx='239.5' cy='440.0' r='1.9' fill='#FFF6DA'/><circle cx='234.3' cy='441.9' r='1.9' fill='#FFF6DA'/><circle cx='237.9' cy='443.8' r='1.9' fill='#FFF6DA'/><circle cx='217.5' cy='445.7' r='1.9' fill='#FFF6DA'/><circle cx='226.3' cy='447.6' r='1.9' fill='#FFF6DA'/><circle cx='230.3' cy='449.5' r='1.9' fill='#FFF6DA'/><circle cx='228.8' cy='451.4' r='1.9' fill='#FFF6DA'/><circle cx='218.2' cy='453.3' r='1.9' fill='#FFF6DA'/><circle cx='235.9' cy='455.2' r='1.9' fill='#FFF6DA'/><circle cx='209.1' cy='457.1' r='1.9' fill='#FFF6DA'/><circle cx='236.3' cy='459.0' r='1.9' fill='#FFF6DA'/><circle cx='238.0' cy='460.9' r='1.9' fill='#FFF6DA'/><circle cx='257.4' cy='462.8' r='1.9' fill='#FFF6DA'/><circle cx='250.8' cy='464.7' r='1.9' fill='#FFF6DA'/><circle cx='259.9' cy='466.6' r='1.9' fill='#FFF6DA'/><circle cx='283.7' cy='468.4' r='1.9' fill='#FFF6DA'/><circle cx='262.9' cy='470.3' r='1.9' fill='#FFF6DA'/><circle cx='285.4' cy='472.2' r='1.9' fill='#FFF6DA'/><circle cx='285.3' cy='474.1' r='1.9' fill='#FFF6DA'/><circle cx='280.9' cy='476.0' r='1.9' fill='#FFF6DA'/><circle cx='285.5' cy='477.9' r='1.9' fill='#FFF6DA'/><circle cx='293.3' cy='479.8' r='1.9' fill='#FFF6DA'/><circle cx='304.8' cy='481.7' r='1.9' fill='#FFF6DA'/><circle cx='291.0' cy='483.6' r='1.9' fill='#FFF6DA'/><circle cx='300.7' cy='485.5' r='1.9' fill='#FFF6DA'/><circle cx='273.8' cy='487.4' r='1.9' fill='#FFF6DA'/><circle cx='271.7' cy='489.3' r='1.9' fill='#FFF6DA'/><circle cx='288.5' cy='491.2' r='1.9' fill='#FFF6DA'/><circle cx='257.8' cy='493.1' r='1.9' fill='#FFF6DA'/><circle cx='249.5' cy='495.0' r='1.9' fill='#FFF6DA'/><circle cx='251.4' cy='496.9' r='1.9' fill='#FFF6DA'/><circle cx='265.8' cy='498.8' r='1.9' fill='#FFF6DA'/><circle cx='216.7' cy='500.7' r='1.9' fill='#FFF6DA'/><circle cx='250.4' cy='502.6' r='1.9' fill='#FFF6DA'/><circle cx='201.0' cy='504.5' r='1.9' fill='#FFF6DA'/><circle cx='245.1' cy='506.4' r='1.9' fill='#FFF6DA'/><circle cx='219.5' cy='508.3' r='1.9' fill='#FFF6DA'/><circle cx='187.6' cy='510.2' r='1.9' fill='#FFF6DA'/><circle cx='190.8' cy='512.1' r='1.9' fill='#FFF6DA'/><circle cx='204.2' cy='514.0' r='1.9' fill='#FFF6DA'/><circle cx='200.4' cy='515.9' r='1.9' fill='#FFF6DA'/><circle cx='203.8' cy='517.8' r='1.9' fill='#FFF6DA'/><circle cx='232.9' cy='519.7' r='1.9' fill='#FFF6DA'/><circle cx='213.2' cy='521.6' r='1.9' fill='#FFF6DA'/><circle cx='226.1' cy='523.4' r='1.9' fill='#FFF6DA'/><circle cx='233.1' cy='525.3' r='1.9' fill='#FFF6DA'/><circle cx='220.8' cy='527.2' r='1.9' fill='#FFF6DA'/><circle cx='265.4' cy='529.1' r='1.9' fill='#FFF6DA'/><circle cx='256.9' cy='531.0' r='1.9' fill='#FFF6DA'/><circle cx='229.1' cy='532.9' r='1.9' fill='#FFF6DA'/><circle cx='273.7' cy='534.8' r='1.9' fill='#FFF6DA'/><circle cx='314.8' cy='536.7' r='1.9' fill='#FFF6DA'/><circle cx='294.8' cy='538.6' r='1.9' fill='#FFF6DA'/><circle cx='305.9' cy='540.5' r='1.9' fill='#FFF6DA'/><circle cx='298.7' cy='542.4' r='1.9' fill='#FFF6DA'/><circle cx='313.8' cy='544.3' r='1.9' fill='#FFF6DA'/><circle cx='288.0' cy='546.2' r='1.9' fill='#FFF6DA'/><circle cx='320.7' cy='548.1' r='1.9' fill='#FFF6DA'/><circle cx='330.9' cy='550.0' r='1.9' fill='#FFF6DA'/><circle cx='327.2' cy='551.9' r='1.9' fill='#FFF6DA'/><circle cx='305.6' cy='553.8' r='1.9' fill='#FFF6DA'/><circle cx='283.6' cy='555.7' r='1.9' fill='#FFF6DA'/><circle cx='289.4' cy='557.6' r='1.9' fill='#FFF6DA'/><circle cx='328.0' cy='559.5' r='1.9' fill='#FFF6DA'/><circle cx='264.3' cy='561.4' r='1.9' fill='#FFF6DA'/><circle cx='277.6' cy='563.3' r='1.9' fill='#FFF6DA'/><circle cx='273.1' cy='565.2' r='1.9' fill='#FFF6DA'/><circle cx='278.1' cy='567.1' r='1.9' fill='#FFF6DA'/><circle cx='245.2' cy='569.0' r='1.9' fill='#FFF6DA'/><circle cx='207.5' cy='570.9' r='1.9' fill='#FFF6DA'/><circle cx='186.7' cy='572.8' r='1.9' fill='#FFF6DA'/><circle cx='222.9' cy='574.7' r='1.9' fill='#FFF6DA'/><circle cx='229.9' cy='576.6' r='1.9' fill='#FFF6DA'/><circle cx='212.5' cy='578.4' r='1.9' fill='#FFF6DA'/><circle cx='216.1' cy='580.3' r='1.9' fill='#FFF6DA'/><circle cx='206.4' cy='582.2' r='1.9' fill='#FFF6DA'/><circle cx='216.9' cy='584.1' r='1.9' fill='#FFF6DA'/><circle cx='195.3' cy='586.0' r='1.9' fill='#FFF6DA'/><circle cx='183.9' cy='587.9' r='1.9' fill='#FFF6DA'/><circle cx='168.3' cy='589.8' r='1.9' fill='#FFF6DA'/><circle cx='208.7' cy='591.7' r='1.9' fill='#FFF6DA'/><circle cx='234.4' cy='593.6' r='1.9' fill='#FFF6DA'/><circle cx='225.5' cy='595.5' r='1.9' fill='#FFF6DA'/><circle cx='267.6' cy='597.4' r='1.9' fill='#FFF6DA'/><circle cx='229.2' cy='599.3' r='1.9' fill='#FFF6DA'/><circle cx='281.3' cy='601.2' r='1.9' fill='#FFF6DA'/><circle cx='304.4' cy='603.1' r='1.9' fill='#FFF6DA'/><circle cx='323.8' cy='605.0' r='1.9' fill='#FFF6DA'/><circle cx='323.3' cy='606.9' r='1.9' fill='#FFF6DA'/><circle cx='277.5' cy='608.8' r='1.9' fill='#FFF6DA'/><circle cx='301.1' cy='610.7' r='1.9' fill='#FFF6DA'/><circle cx='322.6' cy='612.6' r='1.9' fill='#FFF6DA'/><circle cx='300.1' cy='614.5' r='1.9' fill='#FFF6DA'/><circle cx='309.2' cy='616.4' r='1.9' fill='#FFF6DA'/><circle cx='302.1' cy='618.3' r='1.9' fill='#FFF6DA'/><circle cx='312.0' cy='620.2' r='1.9' fill='#FFF6DA'/><circle cx='331.6' cy='622.1' r='1.9' fill='#FFF6DA'/><circle cx='324.6' cy='624.0' r='1.9' fill='#FFF6DA'/><circle cx='299.7' cy='625.9' r='1.9' fill='#FFF6DA'/><circle cx='300.7' cy='627.8' r='1.9' fill='#FFF6DA'/><circle cx='254.6' cy='629.7' r='1.9' fill='#FFF6DA'/><circle cx='256.8' cy='631.6' r='1.9' fill='#FFF6DA'/><circle cx='303.4' cy='633.4' r='1.9' fill='#FFF6DA'/><circle cx='260.5' cy='635.3' r='1.9' fill='#FFF6DA'/><circle cx='274.4' cy='637.2' r='1.9' fill='#FFF6DA'/><circle cx='224.4' cy='639.1' r='1.9' fill='#FFF6DA'/><circle cx='237.7' cy='641.0' r='1.9' fill='#FFF6DA'/><circle cx='229.3' cy='642.9' r='1.9' fill='#FFF6DA'/><circle cx='169.2' cy='644.8' r='1.9' fill='#FFF6DA'/><circle cx='176.3' cy='646.7' r='1.9' fill='#FFF6DA'/><circle cx='194.5' cy='648.6' r='1.9' fill='#FFF6DA'/><circle cx='193.5' cy='650.5' r='1.9' fill='#FFF6DA'/><circle cx='162.6' cy='652.4' r='1.9' fill='#FFF6DA'/><circle cx='185.5' cy='654.3' r='1.9' fill='#FFF6DA'/><circle cx='190.1' cy='656.2' r='1.9' fill='#FFF6DA'/><circle cx='211.3' cy='658.1' r='1.9' fill='#FFF6DA'/><circle cx='231.7' cy='660.0' r='1.9' fill='#FFF6DA'/><circle cx='226.0' cy='661.9' r='1.9' fill='#FFF6DA'/><circle cx='203.0' cy='663.8' r='1.9' fill='#FFF6DA'/><circle cx='262.7' cy='665.7' r='1.9' fill='#FFF6DA'/><circle cx='209.7' cy='667.6' r='1.9' fill='#FFF6DA'/><circle cx='258.2' cy='669.5' r='1.9' fill='#FFF6DA'/><circle cx='295.7' cy='671.4' r='1.9' fill='#FFF6DA'/><circle cx='352.3' cy='673.3' r='1.9' fill='#FFF6DA'/><circle cx='283.5' cy='675.2' r='1.9' fill='#FFF6DA'/><circle cx='348.0' cy='677.1' r='1.9' fill='#FFF6DA'/><circle cx='340.6' cy='679.0' r='1.9' fill='#FFF6DA'/><circle cx='323.8' cy='680.9' r='1.9' fill='#FFF6DA'/><circle cx='362.8' cy='682.8' r='1.9' fill='#FFF6DA'/><circle cx='362.4' cy='684.7' r='1.9' fill='#FFF6DA'/><circle cx='356.1' cy='686.6' r='1.9' fill='#FFF6DA'/><circle cx='325.9' cy='688.4' r='1.9' fill='#FFF6DA'/><circle cx='286.0' cy='690.3' r='1.9' fill='#FFF6DA'/><circle cx='307.0' cy='692.2' r='1.9' fill='#FFF6DA'/><circle cx='277.1' cy='694.1' r='1.9' fill='#FFF6DA'/><circle cx='300.1' cy='696.0' r='1.9' fill='#FFF6DA'/><circle cx='267.1' cy='697.9' r='1.9' fill='#FFF6DA'/><circle cx='294.3' cy='699.8' r='1.9' fill='#FFF6DA'/><circle cx='260.9' cy='701.7' r='1.9' fill='#FFF6DA'/><circle cx='231.7' cy='703.6' r='1.9' fill='#FFF6DA'/><circle cx='229.5' cy='705.5' r='1.9' fill='#FFF6DA'/><circle cx='176.7' cy='707.4' r='1.9' fill='#FFF6DA'/><circle cx='213.3' cy='709.3' r='1.9' fill='#FFF6DA'/><circle cx='199.8' cy='711.2' r='1.9' fill='#FFF6DA'/><circle cx='191.3' cy='713.1' r='1.9' fill='#FFF6DA'/><circle cx='196.0' cy='715.0' r='1.9' fill='#FFF6DA'/><circle cx='142.6' cy='716.9' r='1.9' fill='#FFF6DA'/><circle cx='186.4' cy='718.8' r='1.9' fill='#FFF6DA'/><circle cx='185.6' cy='720.7' r='1.9' fill='#FFF6DA'/><circle cx='141.4' cy='722.6' r='1.9' fill='#FFF6DA'/><circle cx='188.7' cy='724.5' r='1.9' fill='#FFF6DA'/><circle cx='184.6' cy='726.4' r='1.9' fill='#FFF6DA'/><circle cx='230.1' cy='728.3' r='1.9' fill='#FFF6DA'/><circle cx='229.5' cy='730.2' r='1.9' fill='#FFF6DA'/><circle cx='232.7' cy='732.1' r='1.9' fill='#FFF6DA'/><circle cx='243.8' cy='734.0' r='1.9' fill='#FFF6DA'/><circle cx='206.5' cy='735.9' r='1.9' fill='#FFF6DA'/><circle cx='286.2' cy='737.8' r='1.9' fill='#FFF6DA'/><circle cx='249.2' cy='739.7' r='1.9' fill='#FFF6DA'/><circle cx='324.0' cy='741.6' r='1.9' fill='#FFF6DA'/><circle cx='356.8' cy='743.4' r='1.9' fill='#FFF6DA'/><circle cx='299.0' cy='745.3' r='1.9' fill='#FFF6DA'/><circle cx='326.3' cy='747.2' r='1.9' fill='#FFF6DA'/><circle cx='326.1' cy='749.1' r='1.9' fill='#FFF6DA'/><circle cx='314.2' cy='751.0' r='1.9' fill='#FFF6DA'/><circle cx='324.1' cy='752.9' r='1.9' fill='#FFF6DA'/><circle cx='367.2' cy='754.8' r='1.9' fill='#FFF6DA'/><circle cx='332.5' cy='756.7' r='1.9' fill='#FFF6DA'/><circle cx='328.1' cy='758.6' r='1.9' fill='#FFF6DA'/><circle cx='291.4' cy='760.5' r='1.9' fill='#FFF6DA'/><circle cx='300.5' cy='762.4' r='1.9' fill='#FFF6DA'/><circle cx='340.3' cy='764.3' r='1.9' fill='#FFF6DA'/><circle cx='284.5' cy='766.2' r='1.9' fill='#FFF6DA'/><circle cx='254.3' cy='768.1' r='1.9' fill='#FFF6DA'/><circle cx='257.3' cy='770.0' r='1.9' fill='#FFF6DA'/><circle cx='271.9' cy='771.9' r='1.9' fill='#FFF6DA'/><circle cx='224.7' cy='773.8' r='1.9' fill='#FFF6DA'/><circle cx='209.9' cy='775.7' r='1.9' fill='#FFF6DA'/><circle cx='209.9' cy='777.6' r='1.9' fill='#FFF6DA'/><circle cx='107.6' cy='779.5' r='1.9' fill='#FFF6DA'/><circle cx='153.0' cy='781.4' r='1.9' fill='#FFF6DA'/><circle cx='132.7' cy='783.3' r='1.9' fill='#FFF6DA'/><circle cx='175.5' cy='785.2' r='1.9' fill='#FFF6DA'/><circle cx='169.2' cy='787.1' r='1.9' fill='#FFF6DA'/><circle cx='145.1' cy='789.0' r='1.9' fill='#FFF6DA'/><circle cx='98.4' cy='790.9' r='1.9' fill='#FFF6DA'/><circle cx='175.0' cy='792.8' r='1.9' fill='#FFF6DA'/><circle cx='157.3' cy='794.7' r='1.9' fill='#FFF6DA'/><circle cx='167.0' cy='796.6' r='1.9' fill='#FFF6DA'/><circle cx='179.2' cy='798.4' r='1.9' fill='#FFF6DA'/><circle cx='262.4' cy='800.3' r='1.9' fill='#FFF6DA'/><circle cx='225.0' cy='802.2' r='1.9' fill='#FFF6DA'/><circle cx='228.2' cy='804.1' r='1.9' fill='#FFF6DA'/><circle cx='245.5' cy='806.0' r='1.9' fill='#FFF6DA'/><circle cx='299.9' cy='807.9' r='1.9' fill='#FFF6DA'/><circle cx='294.5' cy='809.8' r='1.9' fill='#FFF6DA'/><circle cx='383.1' cy='811.7' r='1.9' fill='#FFF6DA'/><circle cx='317.6' cy='813.6' r='1.9' fill='#FFF6DA'/><circle cx='333.5' cy='815.5' r='1.9' fill='#FFF6DA'/><circle cx='416.9' cy='817.4' r='1.9' fill='#FFF6DA'/><circle cx='377.1' cy='819.3' r='1.9' fill='#FFF6DA'/><circle cx='419.9' cy='821.2' r='1.9' fill='#FFF6DA'/><circle cx='383.5' cy='823.1' r='1.9' fill='#FFF6DA'/><g transform='translate(255.6 658.2) scale(1.0417344631734946)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(213.6 616.0) scale(1.1389419714181053)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(286.4 559.8) scale(1.0218503483471748)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(195.5 636.7) scale(1.0698068546540702)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(174.3 584.3) scale(0.9442274711848537)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(297.4 572.8) scale(1.1840170207651477)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(327.6 710.5) scale(1.2383483082745532)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(217.8 477.9) scale(0.9485247630758479)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(184.6 692.1) scale(1.0108739592493536)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(293.9 457.3) scale(0.9732962127074705)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(265.8 492.1) scale(1.1460970300021613)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(261.0 421.4) scale(1.0854665688213307)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(257.8 606.5) scale(1.1791895527199512)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><circle cx='341.4' cy='714.2' r='9.3' fill='url(#bb0)'/><ellipse cx='338.1' cy='710.5' rx='2.3' ry='1.5' fill='#fff' opacity='.8'/><circle cx='337.7' cy='626.5' r='8.8' fill='url(#bb1)'/><ellipse cx='334.7' cy='623.0' rx='2.2' ry='1.4' fill='#fff' opacity='.8'/><circle cx='267.6' cy='453.3' r='10.9' fill='url(#bb2)'/><ellipse cx='263.8' cy='449.0' rx='2.7' ry='1.7' fill='#fff' opacity='.8'/><circle cx='219.2' cy='669.2' r='10.9' fill='url(#bb0)'/><ellipse cx='215.4' cy='664.8' rx='2.7' ry='1.7' fill='#fff' opacity='.8'/><circle cx='259.3' cy='461.0' r='8.7' fill='url(#bb0)'/><ellipse cx='256.3' cy='457.6' rx='2.2' ry='1.4' fill='#fff' opacity='.8'/><circle cx='284.3' cy='611.0' r='10.6' fill='url(#bb0)'/><ellipse cx='280.7' cy='606.8' rx='2.6' ry='1.7' fill='#fff' opacity='.8'/><circle cx='259.6' cy='721.1' r='10.3' fill='url(#bb1)'/><ellipse cx='256.0' cy='716.9' rx='2.6' ry='1.7' fill='#fff' opacity='.8'/><circle cx='228.3' cy='603.7' r='11.2' fill='url(#bb0)'/><ellipse cx='224.4' cy='599.2' rx='2.8' ry='1.8' fill='#fff' opacity='.8'/><circle cx='215.3' cy='439.1' r='9.9' fill='url(#bb0)'/><ellipse cx='211.9' cy='435.2' rx='2.5' ry='1.6' fill='#fff' opacity='.8'/><circle cx='195.9' cy='568.3' r='10.3' fill='url(#bb0)'/><ellipse cx='192.3' cy='564.2' rx='2.6' ry='1.6' fill='#fff' opacity='.8'/><circle cx='336.0' cy='630.1' r='8.8' fill='url(#bb1)'/><ellipse cx='333.0' cy='626.6' rx='2.2' ry='1.4' fill='#fff' opacity='.8'/><circle cx='255' cy='304' r='60' fill='#FFD98A' opacity='.55' filter='url(#b14)'/><polygon transform='translate(255 304) scale(1.9)' points='0,-18 5,-6 18,-6 8,3 12,16 0,8 -12,16 -8,3 -18,-6 -5,-6' fill='#F6D77E' stroke='#C99A3A' stroke-width='1.2'/><ellipse cx='128.3' cy='934.0' rx='39.0' ry='5.0' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='96.0' y='886.0' width='52.0' height='44.0' fill='#C9A06A'/><polygon points='96.0,886.0 108.6,877.9 160.6,877.9 148.0,886.0' fill='#E3C18C'/><polygon points='148.0,886.0 160.6,877.9 160.6,921.9 148.0,930.0' fill='#8F6B3E'/><rect x='118.4' y='886.0' width='7.3' height='44.0' fill='#B22A2A'/><polygon points='118.4,886.0 131.0,877.9 138.2,877.9 125.6,886.0' fill='#B22A2A' opacity='.92'/><rect x='96.0' y='905.8' width='52.0' height='5.8' fill='#B22A2A' opacity='.0'/><g transform='translate(128.3 882.0)'><ellipse cx='-8.0' cy='-3.6' rx='9.5' ry='5.5' transform='rotate(-25 -8.0 -3.6)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='8.0' cy='-3.6' rx='9.5' ry='5.5' transform='rotate(25 8.0 -3.6)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='4.0' cy='-2.2' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='186.0' cy='950.0' rx='43.5' ry='5.6' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='150.0' y='900.0' width='58.0' height='46.0' fill='#B22A2A'/><polygon points='150.0,900.0 164.0,891.0 222.0,891.0 208.0,900.0' fill='#D44848'/><polygon points='208.0,900.0 222.0,891.0 222.0,937.0 208.0,946.0' fill='#7A1818'/><rect x='174.9' y='900.0' width='8.1' height='46.0' fill='#E3C27A'/><polygon points='174.9,900.0 188.9,891.0 197.1,891.0 183.1,900.0' fill='#E3C27A' opacity='.92'/><rect x='150.0' y='920.7' width='58.0' height='6.5' fill='#E3C27A' opacity='.0'/><g transform='translate(186.0 895.5)'><ellipse cx='-8.9' cy='-4.1' rx='10.6' ry='6.1' transform='rotate(-25 -8.9 -4.1)' fill='#E3C27A' stroke='#00000044' stroke-width='1'/><ellipse cx='8.9' cy='-4.1' rx='10.6' ry='6.1' transform='rotate(25 8.9 -4.1)' fill='#E3C27A' stroke='#00000044' stroke-width='1'/><circle r='4.5' cy='-2.4' fill='#E3C27A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='139.6' cy='972.0' rx='33.0' ry='4.5' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='112.0' y='934.0' width='44.0' height='34.0' fill='#C9A06A'/><polygon points='112.0,934.0 123.2,926.8 167.2,926.8 156.0,934.0' fill='#E3C18C'/><polygon points='156.0,934.0 167.2,926.8 167.2,960.8 156.0,968.0' fill='#8F6B3E'/><rect x='130.9' y='934.0' width='6.2' height='34.0' fill='#B22A2A'/><polygon points='130.9,934.0 142.1,926.8 148.3,926.8 137.1,934.0' fill='#B22A2A' opacity='.92'/><rect x='112.0' y='949.3' width='44.0' height='4.9' fill='#B22A2A' opacity='.0'/><g transform='translate(139.6 930.4)'><ellipse cx='-6.8' cy='-3.1' rx='8.0' ry='4.6' transform='rotate(-25 -6.8 -3.1)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='6.8' cy='-3.1' rx='8.0' ry='4.6' transform='rotate(25 6.8 -3.1)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='3.4' cy='-1.8' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='353.4' cy='954.0' rx='58.5' ry='6.7' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='306.0' y='898.0' width='78.0' height='52.0' fill='#C9A06A'/><polygon points='306.0,898.0 322.8,887.2 400.8,887.2 384.0,898.0' fill='#E3C18C'/><polygon points='384.0,898.0 400.8,887.2 400.8,939.2 384.0,950.0' fill='#8F6B3E'/><rect x='339.5' y='898.0' width='10.9' height='52.0' fill='#B22A2A'/><polygon points='339.5,898.0 356.3,887.2 367.3,887.2 350.5,898.0' fill='#B22A2A' opacity='.92'/><rect x='306.0' y='921.4' width='78.0' height='8.7' fill='#B22A2A' opacity='.0'/><g transform='translate(353.4 892.6)'><ellipse cx='-12.0' cy='-5.5' rx='14.2' ry='8.2' transform='rotate(-25 -12.0 -5.5)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='12.0' cy='-5.5' rx='14.2' ry='8.2' transform='rotate(25 12.0 -5.5)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='6.0' cy='-3.3' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='189.6' cy='904.0' rx='39.0' ry='4.5' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='158.0' y='860.0' width='52.0' height='40.0' fill='#C9A06A'/><polygon points='158.0,860.0 169.2,852.8 221.2,852.8 210.0,860.0' fill='#E3C18C'/><polygon points='210.0,860.0 221.2,852.8 221.2,892.8 210.0,900.0' fill='#8F6B3E'/><rect x='180.4' y='860.0' width='7.3' height='40.0' fill='#B22A2A'/><polygon points='180.4,860.0 191.6,852.8 198.8,852.8 187.6,860.0' fill='#B22A2A' opacity='.92'/><rect x='158.0' y='878.0' width='52.0' height='5.8' fill='#B22A2A' opacity='.0'/><g transform='translate(189.6 856.4)'><ellipse cx='-8.0' cy='-3.6' rx='9.5' ry='5.5' transform='rotate(-25 -8.0 -3.6)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='8.0' cy='-3.6' rx='9.5' ry='5.5' transform='rotate(25 8.0 -3.6)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='4.0' cy='-2.2' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='271.7' cy='912.0' rx='63.0' ry='6.2' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='222.0' y='852.0' width='84.0' height='56.0' fill='#C9A06A'/><polygon points='222.0,852.0 237.4,842.1 321.4,842.1 306.0,852.0' fill='#E3C18C'/><polygon points='306.0,852.0 321.4,842.1 321.4,898.1 306.0,908.0' fill='#8F6B3E'/><rect x='258.1' y='852.0' width='11.8' height='56.0' fill='#B22A2A'/><polygon points='258.1,852.0 273.5,842.1 285.3,842.1 269.9,852.0' fill='#B22A2A' opacity='.92'/><rect x='222.0' y='877.2' width='84.0' height='9.4' fill='#B22A2A' opacity='.0'/><g transform='translate(271.7 847.0)'><ellipse cx='-12.9' cy='-5.9' rx='15.3' ry='8.8' transform='rotate(-25 -12.9 -5.9)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='12.9' cy='-5.9' rx='15.3' ry='8.8' transform='rotate(25 12.9 -5.9)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='6.5' cy='-3.5' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='372.4' cy='909.0' rx='69.0' ry='6.7' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='318.0' y='849.0' width='92.0' height='56.0' fill='#C9A06A'/><polygon points='318.0,849.0 334.8,838.2 426.8,838.2 410.0,849.0' fill='#E3C18C'/><polygon points='410.0,849.0 426.8,838.2 426.8,894.2 410.0,905.0' fill='#8F6B3E'/><rect x='357.6' y='849.0' width='12.9' height='56.0' fill='#B22A2A'/><polygon points='357.6,849.0 374.4,838.2 387.2,838.2 370.4,849.0' fill='#B22A2A' opacity='.92'/><rect x='318.0' y='874.2' width='92.0' height='10.3' fill='#B22A2A' opacity='.0'/><g transform='translate(372.4 843.6)'><ellipse cx='-14.2' cy='-6.4' rx='16.7' ry='9.7' transform='rotate(-25 -14.2 -6.4)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='14.2' cy='-6.4' rx='16.7' ry='9.7' transform='rotate(25 14.2 -6.4)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='7.1' cy='-3.9' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='433.7' cy='884.0' rx='72.0' ry='6.2' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='378.0' y='822.0' width='96.0' height='58.0' fill='#B22A2A'/><polygon points='378.0,822.0 393.4,812.1 489.4,812.1 474.0,822.0' fill='#D44848'/><polygon points='474.0,822.0 489.4,812.1 489.4,870.1 474.0,880.0' fill='#7A1818'/><rect x='419.3' y='822.0' width='13.4' height='58.0' fill='#E3C27A'/><polygon points='419.3,822.0 434.7,812.1 448.1,812.1 432.7,822.0' fill='#E3C27A' opacity='.92'/><rect x='378.0' y='848.1' width='96.0' height='10.8' fill='#E3C27A' opacity='.0'/><g transform='translate(433.7 817.0)'><ellipse cx='-14.8' cy='-6.7' rx='17.5' ry='10.1' transform='rotate(-25 -14.8 -6.7)' fill='#E3C27A' stroke='#00000044' stroke-width='1'/><ellipse cx='14.8' cy='-6.7' rx='17.5' ry='10.1' transform='rotate(25 14.8 -6.7)' fill='#E3C27A' stroke='#00000044' stroke-width='1'/><circle r='7.4' cy='-4.0' fill='#E3C27A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='261.4' cy='976.0' rx='64.5' ry='6.7' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='210.0' y='912.0' width='86.0' height='60.0' fill='#C9A06A'/><polygon points='210.0,912.0 226.8,901.2 312.8,901.2 296.0,912.0' fill='#E3C18C'/><polygon points='296.0,912.0 312.8,901.2 312.8,961.2 296.0,972.0' fill='#8F6B3E'/><rect x='247.0' y='912.0' width='12.0' height='60.0' fill='#B22A2A'/><polygon points='247.0,912.0 263.8,901.2 275.8,901.2 259.0,912.0' fill='#B22A2A' opacity='.92'/><rect x='210.0' y='939.0' width='86.0' height='9.6' fill='#B22A2A' opacity='.0'/><g transform='translate(261.4 906.6)'><ellipse cx='-13.2' cy='-6.0' rx='15.7' ry='9.0' transform='rotate(-25 -13.2 -6.0)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='13.2' cy='-6.0' rx='15.7' ry='9.0' transform='rotate(25 13.2 -6.0)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='6.6' cy='-3.6' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='410' cy='945' rx='100' ry='20' fill='#000' opacity='.35' filter='url(#b6)'/><g><ellipse cx='410' cy='918' rx='88' ry='36' fill='url(#cat)'/><ellipse cx='400' cy='930' rx='64' ry='18' fill='#F0D4A8' opacity='.8'/><path d='M338 928Q320 950 360 952Q400 954 430 948' fill='none' stroke='#E39A52' stroke-width='14' stroke-linecap='round'/><ellipse cx='345' cy='926' rx='30' ry='24' fill='#E08F48'/><polygon points='326,910 322,888 344,904' fill='#C97A38'/><polygon points='350,904 362,888 366,912' fill='#C97A38'/><path d='M334 928q6 4 12 0M352 926q6 4 11 0' stroke='#3B2412' stroke-width='2' fill='none'/><ellipse cx='340' cy='936' rx='5' ry='3.5' fill='#F4C6B0'/></g><g><rect x='-90' y='728' width='190' height='260' rx='26' fill='url(#chairG)'/><rect x='-90' y='728' width='190' height='260' rx='26' fill='#FFB060' opacity='.12'/></g><path d='M-70 712Q20 700 100 780Q112 880 96 1000Q70 1030 40 1018Q-10 1030 -70 1010Z' fill='url(#knit1)'/><path d='M-70 712Q20 700 100 780Q112 880 96 1000Q70 1030 40 1018Q-10 1030 -70 1010Z' filter='url(#fabric)' opacity='.5'/><path d='M-60 730Q-30 860 -50 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M-40 730Q-10 860 -28 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M-20 730Q10 860 -6 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M0 730Q30 860 16 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M20 730Q50 860 38 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M40 730Q70 860 60 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M60 730Q90 860 82 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><rect x='664' y='744' width='190' height='310' rx='28' fill='url(#chairG)'/><rect x='664' y='744' width='60' height='310' rx='28' fill='#FFB060' opacity='.15'/><ellipse cx='620' cy='1090' rx='260' ry='26' fill='#000' opacity='.35' filter='url(#b6)'/><path d='M860 760L700 786Q650 860 585 960Q500 1022 412 1044Q408 1062 436 1076Q520 1082 640 1100Q720 1112 860 1130Z' fill='url(#knit2)'/><path d='M860 760L700 786Q650 860 585 960Q500 1022 412 1044Q408 1062 436 1076Q520 1082 640 1100Q720 1112 860 1130Z' filter='url(#fabric)' opacity='.55'/><path d='M780 780Q700 900 650 1090' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M740 784Q670 908 622 1093' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M700 788Q640 916 594 1096' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M660 792Q610 924 566 1099' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M620 796Q580 932 538 1102' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M580 800Q550 940 510 1105' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M540 804Q520 948 482 1108' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M500 808Q490 956 454 1111' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M460 812Q460 964 426 1114' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><rect x='1018' y='500' width='6' height='400' fill='#1A130E'/><polygon points='980,500 1060,500 1046,430 994,430' fill='#F3DDA4'/><ellipse cx='1020' cy='520' rx='120' ry='90' fill='#FFC060' opacity='.35' filter='url(#b40)'/></g></g><rect width='900' height='1600' fill='url(#vig)'/></svg>`;
const CHRISTMAS_SCENE_LANDSCAPE = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1600 900' width='1600' height='900' preserveAspectRatio='xMidYMax slice'><defs><linearGradient id='wall' gradientUnits='userSpaceOnUse' x1='0' y1='0' x2='0' y2='885'><stop offset='0' stop-color='#4A3319'/><stop offset='.35' stop-color='#86663A'/><stop offset='1' stop-color='#6A4B27'/></linearGradient><linearGradient id='crown' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#C9A877'/><stop offset='1' stop-color='#7C5E36'/></linearGradient><radialGradient id='fireGlow' cx='600' cy='760' r='700' gradientUnits='userSpaceOnUse'><stop offset='0' stop-color='#FF9A3A' stop-opacity='.50'/><stop offset='.4' stop-color='#FF8A2A' stop-opacity='.18'/><stop offset='1' stop-color='#FF8A2A' stop-opacity='0'/></radialGradient><radialGradient id='treeGlow' cx='255' cy='590' r='480' gradientUnits='userSpaceOnUse'><stop offset='0' stop-color='#FFD27A' stop-opacity='.34'/><stop offset='1' stop-color='#FFD27A' stop-opacity='0'/></radialGradient><linearGradient id='floorG' gradientUnits='userSpaceOnUse' x1='0' y1='884' x2='0' y2='1450'><stop offset='0' stop-color='#8A5224'/><stop offset='.4' stop-color='#5E3416'/><stop offset='1' stop-color='#341A09'/></linearGradient><linearGradient id='night' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#0E2358'/><stop offset='1' stop-color='#21509C'/></linearGradient><linearGradient id='curt' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#8C7048'/><stop offset='.5' stop-color='#C2A574'/><stop offset='1' stop-color='#8F7448'/></linearGradient><linearGradient id='art' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#D9CBA8'/><stop offset='1' stop-color='#8E8466'/></linearGradient><linearGradient id='brickG' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#9A5A3E'/><stop offset='1' stop-color='#6E3A27'/></linearGradient><pattern id='brick' width='40' height='20' patternUnits='userSpaceOnUse'><g stroke='#2A140C' stroke-width='2' opacity='.6'><path d='M0 0H40M0 10H40M0 20H40M20 0V10M0 10V20M40 10V20'/></g></pattern><linearGradient id='glass' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#4E2410'/><stop offset='1' stop-color='#8A4614'/></linearGradient><linearGradient id='pillar' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#BBAE96'/><stop offset='.5' stop-color='#F1E8D6'/><stop offset='1' stop-color='#CDBE9F'/></linearGradient><linearGradient id='rugTan' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#7E5F3B'/><stop offset='1' stop-color='#5B4228'/></linearGradient><radialGradient id='cat' cx='.4' cy='.3' r='.9'><stop offset='0' stop-color='#F0A862'/><stop offset='1' stop-color='#B8702E'/></radialGradient><linearGradient id='chairG' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#4B4037'/><stop offset='1' stop-color='#7C6A58'/></linearGradient><linearGradient id='knit1' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#7A5638'/><stop offset='1' stop-color='#4A301C'/></linearGradient><linearGradient id='knit2' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#8A6B52'/><stop offset='1' stop-color='#4C3623'/></linearGradient><linearGradient id='tG' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#0F3A22'/><stop offset='.55' stop-color='#1C5A33'/><stop offset='1' stop-color='#33804A'/></linearGradient><linearGradient id='tShade' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#000' stop-opacity='0'/><stop offset='.7' stop-color='#000' stop-opacity='.04'/><stop offset='1' stop-color='#000' stop-opacity='.5'/></linearGradient><linearGradient id='shadeR' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#000' stop-opacity='.4'/><stop offset='1' stop-color='#000' stop-opacity='0'/></linearGradient><linearGradient id='fl1' x1='0' y1='1' x2='0' y2='0'><stop offset='0' stop-color='#FFE9A0'/><stop offset='.35' stop-color='#FFA938'/><stop offset='1' stop-color='#E03A12'/></linearGradient><linearGradient id='fl2' x1='0' y1='1' x2='0' y2='0'><stop offset='0' stop-color='#FFF6CC'/><stop offset='.6' stop-color='#FFD068'/><stop offset='1' stop-color='#FF9230'/></linearGradient><radialGradient id='bb0' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#F26B6B'/><stop offset='1' stop-color='#6E0D14'/></radialGradient><radialGradient id='bb1' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#F7E3A0'/><stop offset='1' stop-color='#8A6A24'/></radialGradient><radialGradient id='bb2' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#C73A3A'/><stop offset='1' stop-color='#4F0A10'/></radialGradient><radialGradient id='bb3' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#F2D9A0'/><stop offset='1' stop-color='#9A7226'/></radialGradient><radialGradient id='vig' cx='.5' cy='.5' r='.75'><stop offset='.55' stop-color='#000' stop-opacity='0'/><stop offset='1' stop-color='#000' stop-opacity='.62'/></radialGradient><filter id='b1' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='1'/></filter><filter id='b2' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='2'/></filter><filter id='b6' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='6'/></filter><filter id='b14' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='14'/></filter><filter id='b40' x='-60%' y='-60%' width='220%' height='220%'><feGaussianBlur stdDeviation='40'/></filter><filter id='soft'><feGaussianBlur stdDeviation='0.9'/></filter><filter id='fol' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='0.3' numOctaves='2' seed='4' result='n1'/><feColorMatrix in='n1' type='matrix' values='0 0 0 0 .5  0 0 0 0 .85  0 0 0 0 .5  0 0 0 2.2 -1.15' result='lt'/><feComposite in='lt' in2='SourceAlpha' operator='in' result='ltc'/><feTurbulence type='fractalNoise' baseFrequency='0.5' numOctaves='1' seed='9' result='n2'/><feColorMatrix in='n2' type='matrix' values='0 0 0 0 0  0 0 0 0 0.03  0 0 0 0 0  0 0 0 2.2 -1.05' result='dk'/><feComposite in='dk' in2='SourceAlpha' operator='in' result='dkc'/><feMerge><feMergeNode in='SourceGraphic'/><feMergeNode in='ltc'/><feMergeNode in='dkc'/></feMerge></filter><filter id='woodT' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='0.004 0.25' numOctaves='3' seed='6'/><feColorMatrix type='matrix' values='0 0 0 0 .35  0 0 0 0 .18  0 0 0 0 .08  0 0 0 .55 -.12'/></filter><filter id='fabric' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='0.8' numOctaves='2' seed='3'/><feColorMatrix type='matrix' values='0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 .9 -.35'/></filter></defs><g filter='url(#soft)'><g transform='translate(560 -150) scale(0.9)'><rect x='-1400' y='-500' width='3600' height='1385' fill='url(#wall)'/><rect x='-1400' y='-500' width='3600' height='545' fill='#2E1F10'/><rect x='-1400' y='45' width='3600' height='56' fill='url(#crown)'/><rect x='-1400' y='45' width='3600' height='4' fill='#E9CFA0' opacity='.35'/><rect x='-1400' y='99' width='3600' height='10' fill='#000' opacity='.28' filter='url(#b6)'/><rect x='-1400' y='-500' width='3600' height='1385' fill='url(#fireGlow)'/><rect x='-1400' y='-500' width='3600' height='1385' fill='url(#treeGlow)'/><rect x='-1400' y='846' width='3600' height='38' fill='#D9C7A3' opacity='.55'/><rect x='-1400' y='846' width='3600' height='4' fill='#fff' opacity='.15'/><rect x='-1400' y='884' width='3600' height='700' fill='url(#floorG)'/><path d='M-1492.0 884L-5026.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1489.0 884L-5018.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1430.0 884L-4846.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1427.0 884L-4838.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1368.0 884L-4666.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1365.0 884L-4658.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1306.0 884L-4486.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1303.0 884L-4478.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1244.0 884L-4306.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1241.0 884L-4298.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1182.0 884L-4127.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1179.0 884L-4119.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1120.0 884L-3947.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1117.0 884L-3939.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1058.0 884L-3767.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1055.0 884L-3759.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-996.0 884L-3587.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-993.0 884L-3579.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-934.0 884L-3407.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-931.0 884L-3399.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-872.0 884L-3228.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-869.0 884L-3220.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-810.0 884L-3048.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-807.0 884L-3040.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-748.0 884L-2868.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-745.0 884L-2860.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-686.0 884L-2688.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-683.0 884L-2680.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-624.0 884L-2508.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-621.0 884L-2500.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-562.0 884L-2329.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-559.0 884L-2321.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-500.0 884L-2149.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-497.0 884L-2141.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-438.0 884L-1969.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-435.0 884L-1961.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-376.0 884L-1789.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-373.0 884L-1781.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-314.0 884L-1609.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-311.0 884L-1601.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-252.0 884L-1430.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-249.0 884L-1422.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-190.0 884L-1250.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-187.0 884L-1242.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-128.0 884L-1070.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-125.0 884L-1062.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-66.0 884L-890.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-63.0 884L-882.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-4.0 884L-710.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M-1.0 884L-702.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M58.0 884L-531.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M61.0 884L-523.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M120.0 884L-351.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M123.0 884L-343.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M182.0 884L-171.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M185.0 884L-163.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M244.0 884L8.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M247.0 884L16.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M306.0 884L188.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M309.0 884L196.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M368.0 884L368.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M371.0 884L376.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M430.0 884L547.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M433.0 884L555.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M492.0 884L727.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M495.0 884L735.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M554.0 884L907.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M557.0 884L915.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M616.0 884L1087.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M619.0 884L1095.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M678.0 884L1267.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M681.0 884L1275.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M740.0 884L1446.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M743.0 884L1454.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M802.0 884L1626.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M805.0 884L1634.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M864.0 884L1806.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M867.0 884L1814.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M926.0 884L1986.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M929.0 884L1994.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M988.0 884L2166.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M991.0 884L2174.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1050.0 884L2345.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1053.0 884L2353.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1112.0 884L2525.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1115.0 884L2533.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1174.0 884L2705.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1177.0 884L2713.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1236.0 884L2885.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1239.0 884L2893.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1298.0 884L3065.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1301.0 884L3073.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1360.0 884L3244.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1363.0 884L3252.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1422.0 884L3424.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1425.0 884L3432.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1484.0 884L3604.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1487.0 884L3612.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1546.0 884L3784.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1549.0 884L3792.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1608.0 884L3964.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1611.0 884L3972.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1670.0 884L4143.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1673.0 884L4151.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1732.0 884L4323.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1735.0 884L4331.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1794.0 884L4503.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1797.0 884L4511.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1856.0 884L4683.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1859.0 884L4691.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1918.0 884L4863.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1921.0 884L4871.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M1980.0 884L5042.8 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M1983.0 884L5050.8 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M2042.0 884L5222.6 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M2045.0 884L5230.6 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M2104.0 884L5402.4 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M2107.0 884L5410.4 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M2166.0 884L5582.2 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M2169.0 884L5590.2 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M2228.0 884L5762.0 1560' stroke='#000' stroke-opacity='.33' stroke-width='2'/><path d='M2231.0 884L5770.0 1560' stroke='#FFB070' stroke-opacity='.06' stroke-width='2'/><path d='M-1400 884.0H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 906.0H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 929.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 954.7H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 981.7H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1010.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1041.4H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1074.4H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1109.7H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1147.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1188.0H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1231.2H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1277.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1327.1H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1380.1H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1436.8H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><path d='M-1400 1497.5H2200' stroke='#000' stroke-opacity='.10' stroke-width='1.4'/><rect x='-1400' y='884' width='3600' height='700' filter='url(#woodT)' opacity='.55'/><ellipse cx='570' cy='965' rx='260' ry='70' fill='#FF8A2A' opacity='.40' filter='url(#b40)'/><ellipse cx='255' cy='905' rx='230' ry='60' fill='#FFC864' opacity='.30' filter='url(#b40)'/><rect x='-10' y='100' width='147' height='640' fill='#D8C6A4'/><rect x='0.0' y='115' width='59.5' height='185' fill='url(#night)'/><rect x='65.5' y='115' width='59.5' height='185' fill='url(#night)'/><rect x='0.0' y='306' width='59.5' height='134' fill='url(#night)'/><rect x='65.5' y='306' width='59.5' height='134' fill='url(#night)'/><rect x='0.0' y='446' width='59.5' height='270' fill='url(#night)'/><rect x='65.5' y='446' width='59.5' height='270' fill='url(#night)'/><g filter='url(#b1)'><circle cx='77.9' cy='560.8' r='1.3' fill='#fff' opacity='0.7'/><circle cx='97.0' cy='264.7' r='1.3' fill='#fff' opacity='0.5'/><circle cx='14.2' cy='396.9' r='1.8' fill='#fff' opacity='0.7'/><circle cx='68.0' cy='459.9' r='1.3' fill='#fff' opacity='0.9'/><circle cx='27.1' cy='283.0' r='3.6' fill='#fff' opacity='0.5'/><circle cx='95.2' cy='158.2' r='3.6' fill='#fff' opacity='0.5'/><circle cx='16.5' cy='699.4' r='1.3' fill='#fff' opacity='0.5'/><circle cx='96.7' cy='692.0' r='1.8' fill='#fff' opacity='0.5'/><circle cx='36.2' cy='692.8' r='1.8' fill='#fff' opacity='0.5'/><circle cx='117.6' cy='530.1' r='3.6' fill='#fff' opacity='0.7'/><circle cx='2.7' cy='364.4' r='1.8' fill='#fff' opacity='0.7'/><circle cx='8.1' cy='296.1' r='1.3' fill='#fff' opacity='0.9'/><circle cx='84.7' cy='318.1' r='2.6' fill='#fff' opacity='0.7'/><circle cx='102.3' cy='403.9' r='2.6' fill='#fff' opacity='0.5'/><circle cx='60.2' cy='538.5' r='1.3' fill='#fff' opacity='0.7'/><circle cx='121.9' cy='128.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='2.3' cy='588.4' r='2.6' fill='#fff' opacity='0.7'/><circle cx='72.3' cy='120.5' r='1.3' fill='#fff' opacity='0.9'/><circle cx='22.6' cy='689.1' r='1.8' fill='#fff' opacity='0.5'/><circle cx='94.5' cy='673.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='64.1' cy='651.5' r='2.6' fill='#fff' opacity='0.7'/><circle cx='13.5' cy='564.8' r='2.6' fill='#fff' opacity='0.7'/><circle cx='4.6' cy='683.4' r='1.3' fill='#fff' opacity='0.5'/><circle cx='42.6' cy='482.1' r='1.8' fill='#fff' opacity='0.7'/><circle cx='34.5' cy='537.3' r='1.3' fill='#fff' opacity='0.7'/><circle cx='85.7' cy='299.0' r='1.3' fill='#fff' opacity='0.9'/><circle cx='18.6' cy='529.2' r='3.6' fill='#fff' opacity='0.5'/><circle cx='90.0' cy='163.7' r='3.6' fill='#fff' opacity='0.5'/><circle cx='29.7' cy='472.0' r='2.6' fill='#fff' opacity='0.7'/><circle cx='81.4' cy='202.5' r='1.3' fill='#fff' opacity='0.7'/><circle cx='41.8' cy='239.4' r='1.8' fill='#fff' opacity='0.9'/><circle cx='112.1' cy='363.7' r='1.8' fill='#fff' opacity='0.7'/><circle cx='46.6' cy='150.3' r='3.6' fill='#fff' opacity='0.7'/><circle cx='17.7' cy='669.1' r='1.8' fill='#fff' opacity='0.9'/><circle cx='56.7' cy='408.4' r='2.6' fill='#fff' opacity='0.7'/><circle cx='34.3' cy='397.5' r='1.8' fill='#fff' opacity='0.5'/><circle cx='47.1' cy='709.0' r='1.8' fill='#fff' opacity='0.9'/><circle cx='117.1' cy='636.5' r='1.8' fill='#fff' opacity='0.5'/><circle cx='61.5' cy='424.6' r='2.6' fill='#fff' opacity='0.5'/><circle cx='98.3' cy='580.7' r='1.3' fill='#fff' opacity='0.7'/><circle cx='45.4' cy='538.4' r='2.6' fill='#fff' opacity='0.7'/><circle cx='33.1' cy='704.6' r='2.6' fill='#fff' opacity='0.7'/><circle cx='81.2' cy='464.0' r='1.3' fill='#fff' opacity='0.7'/><circle cx='68.4' cy='265.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='36.1' cy='415.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='34.2' cy='322.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='115.3' cy='218.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='119.6' cy='426.4' r='1.8' fill='#fff' opacity='0.5'/><circle cx='104.6' cy='678.4' r='3.6' fill='#fff' opacity='0.7'/><circle cx='86.4' cy='547.5' r='3.6' fill='#fff' opacity='0.5'/><circle cx='77.1' cy='677.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='78.0' cy='580.6' r='2.6' fill='#fff' opacity='0.9'/><circle cx='124.5' cy='232.6' r='3.6' fill='#fff' opacity='0.9'/><circle cx='81.3' cy='246.6' r='1.8' fill='#fff' opacity='0.9'/><circle cx='89.8' cy='707.9' r='1.8' fill='#fff' opacity='0.5'/><circle cx='6.8' cy='195.2' r='2.6' fill='#fff' opacity='0.5'/><circle cx='60.3' cy='444.5' r='3.6' fill='#fff' opacity='0.7'/><circle cx='43.9' cy='513.2' r='1.3' fill='#fff' opacity='0.9'/><circle cx='25.5' cy='546.5' r='2.6' fill='#fff' opacity='0.5'/><circle cx='43.8' cy='687.2' r='3.6' fill='#fff' opacity='0.5'/><circle cx='86.1' cy='443.9' r='1.3' fill='#fff' opacity='0.9'/><circle cx='76.7' cy='172.0' r='2.6' fill='#fff' opacity='0.9'/><circle cx='36.6' cy='326.3' r='1.8' fill='#fff' opacity='0.7'/><circle cx='51.2' cy='453.9' r='2.6' fill='#fff' opacity='0.7'/><circle cx='17.8' cy='473.2' r='3.6' fill='#fff' opacity='0.5'/><circle cx='121.0' cy='480.8' r='2.6' fill='#fff' opacity='0.9'/><circle cx='0.1' cy='179.9' r='1.8' fill='#fff' opacity='0.7'/><circle cx='78.7' cy='650.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='54.0' cy='251.0' r='2.6' fill='#fff' opacity='0.7'/><circle cx='121.6' cy='343.2' r='1.8' fill='#fff' opacity='0.9'/></g><g filter='url(#b2)'><circle cx='73.1' cy='640.1' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='34.4' cy='445.3' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='111.0' cy='478.7' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='80.6' cy='699.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='10.5' cy='476.8' r='6' fill='#FFD27A' opacity='0.25'/><circle cx='60.3' cy='591.3' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='94.4' cy='506.3' r='6' fill='#FFD27A' opacity='0.25'/><circle cx='87.5' cy='517.1' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='118.2' cy='579.9' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='107.1' cy='444.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='37.9' cy='631.2' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='88.6' cy='447.2' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='83.0' cy='659.4' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='6.3' cy='589.4' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='106.3' cy='587.3' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='94.0' cy='555.5' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='86.0' cy='610.7' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='59.8' cy='624.2' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='107.6' cy='565.6' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='100.5' cy='627.5' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='38.4' cy='650.8' r='6' fill='#FFD27A' opacity='0.25'/><circle cx='24.7' cy='627.7' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='66.8' cy='554.9' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='13.7' cy='502.1' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='81.0' cy='446.9' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='116.6' cy='709.6' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='11.5' cy='667.4' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='79.0' cy='697.1' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='118.3' cy='630.6' r='6' fill='#FFD27A' opacity='0.25'/><circle cx='26.7' cy='490.0' r='4' fill='#FFD27A' opacity='0.25'/></g><rect x='-14' y='716' width='155' height='22' fill='#E6D6B6'/><rect x='-14' y='716' width='155' height='4' fill='#fff' opacity='.3'/><rect x='140' y='40' width='165' height='845' fill='url(#curt)'/><rect x='140' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='150' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='162' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='172' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='184' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='194' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='206' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='216' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='228' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='238' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='250' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='260' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='272' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='282' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='140' y='40' width='165' height='22' fill='#000' opacity='.25'/><rect x='-480' y='100' width='147' height='640' fill='#D8C6A4'/><rect x='-470.0' y='115' width='59.5' height='185' fill='url(#night)'/><rect x='-404.5' y='115' width='59.5' height='185' fill='url(#night)'/><rect x='-470.0' y='306' width='59.5' height='134' fill='url(#night)'/><rect x='-404.5' y='306' width='59.5' height='134' fill='url(#night)'/><rect x='-470.0' y='446' width='59.5' height='270' fill='url(#night)'/><rect x='-404.5' y='446' width='59.5' height='270' fill='url(#night)'/><g filter='url(#b1)'><circle cx='-392.2' cy='141.2' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-422.6' cy='158.3' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-398.1' cy='561.1' r='1.8' fill='#fff' opacity='0.5'/><circle cx='-416.0' cy='304.1' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-425.8' cy='509.3' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-382.8' cy='205.8' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-401.3' cy='247.6' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-440.5' cy='615.4' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-348.1' cy='600.6' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-377.9' cy='222.8' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-427.3' cy='459.5' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-362.1' cy='419.4' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-421.3' cy='393.0' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-370.4' cy='132.7' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-364.0' cy='682.7' r='3.6' fill='#fff' opacity='0.9'/><circle cx='-370.7' cy='565.5' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-408.6' cy='242.1' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-365.5' cy='289.2' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-422.7' cy='549.4' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-433.0' cy='494.4' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-465.5' cy='711.8' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-447.4' cy='153.0' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-446.7' cy='232.6' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-387.3' cy='324.5' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-432.4' cy='676.7' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-411.8' cy='174.9' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-450.1' cy='340.2' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-451.0' cy='267.7' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-376.2' cy='518.9' r='1.3' fill='#fff' opacity='0.7'/><circle cx='-358.0' cy='321.9' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-352.8' cy='528.3' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-363.9' cy='208.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-413.3' cy='259.2' r='1.8' fill='#fff' opacity='0.5'/><circle cx='-444.9' cy='130.0' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-460.2' cy='356.0' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-431.0' cy='396.3' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-378.5' cy='546.5' r='1.8' fill='#fff' opacity='0.5'/><circle cx='-448.0' cy='240.5' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-393.9' cy='551.6' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-412.3' cy='387.3' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-464.4' cy='444.6' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-380.4' cy='257.4' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-353.0' cy='147.3' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-463.7' cy='353.8' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-438.1' cy='359.9' r='2.6' fill='#fff' opacity='0.9'/><circle cx='-463.6' cy='137.6' r='1.8' fill='#fff' opacity='0.5'/><circle cx='-383.0' cy='500.0' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-440.8' cy='672.1' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-402.3' cy='668.7' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-443.2' cy='125.5' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-417.1' cy='576.6' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-468.5' cy='569.5' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-400.7' cy='198.4' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-372.5' cy='273.4' r='3.6' fill='#fff' opacity='0.7'/><circle cx='-453.4' cy='437.6' r='3.6' fill='#fff' opacity='0.5'/><circle cx='-382.9' cy='595.1' r='1.8' fill='#fff' opacity='0.7'/><circle cx='-462.3' cy='536.1' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-445.0' cy='286.9' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-461.0' cy='577.4' r='3.6' fill='#fff' opacity='0.9'/><circle cx='-470.0' cy='286.8' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-466.5' cy='201.2' r='1.3' fill='#fff' opacity='0.9'/><circle cx='-464.1' cy='372.0' r='1.3' fill='#fff' opacity='0.7'/><circle cx='-399.8' cy='308.1' r='2.6' fill='#fff' opacity='0.5'/><circle cx='-452.8' cy='414.1' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-465.7' cy='441.0' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-454.8' cy='697.7' r='2.6' fill='#fff' opacity='0.7'/><circle cx='-362.5' cy='685.5' r='1.3' fill='#fff' opacity='0.5'/><circle cx='-404.1' cy='190.3' r='1.8' fill='#fff' opacity='0.7'/><circle cx='-425.2' cy='213.1' r='1.8' fill='#fff' opacity='0.9'/><circle cx='-347.1' cy='276.2' r='1.8' fill='#fff' opacity='0.9'/></g><g filter='url(#b2)'><circle cx='-383.8' cy='560.5' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='-450.6' cy='525.6' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-396.6' cy='486.3' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='-358.2' cy='583.8' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='-463.8' cy='474.3' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='-458.1' cy='704.1' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='-437.4' cy='630.4' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='-411.5' cy='494.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-400.4' cy='536.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-424.2' cy='507.0' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='-394.1' cy='548.2' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-370.0' cy='572.3' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-444.8' cy='466.7' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='-362.3' cy='493.8' r='6' fill='#FFD27A' opacity='0.4'/><circle cx='-386.8' cy='673.0' r='9' fill='#FFD27A' opacity='0.25'/><circle cx='-373.6' cy='541.6' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-406.2' cy='598.4' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-461.5' cy='623.0' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='-406.0' cy='575.3' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='-386.0' cy='561.4' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='-401.0' cy='456.5' r='4' fill='#FFD27A' opacity='0.4'/><circle cx='-423.0' cy='600.3' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='-440.6' cy='517.3' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-376.6' cy='604.9' r='9' fill='#FFD27A' opacity='0.4'/><circle cx='-429.3' cy='690.9' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='-437.5' cy='450.2' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='-355.3' cy='521.2' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='-373.5' cy='691.7' r='9' fill='#FFD27A' opacity='0.55'/><circle cx='-400.5' cy='570.4' r='4' fill='#FFD27A' opacity='0.25'/><circle cx='-437.0' cy='703.2' r='9' fill='#FFD27A' opacity='0.4'/></g><rect x='-484' y='716' width='155' height='22' fill='#E6D6B6'/><rect x='-484' y='716' width='155' height='4' fill='#fff' opacity='.3'/><rect x='-320' y='40' width='165' height='845' fill='url(#curt)'/><rect x='-320' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='-310' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-298' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='-288' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-276' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='-266' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-254' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='-244' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-232' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='-222' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-210' y='40' width='10' height='845' fill='#000' opacity='0.16'/><rect x='-200' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-188' y='40' width='10' height='845' fill='#000' opacity='0.1'/><rect x='-178' y='40' width='5' height='845' fill='#FFE6B0' opacity='.07'/><rect x='-320' y='40' width='165' height='22' fill='#000' opacity='.25'/><rect x='335' y='258' width='92' height='168' fill='#5C3A1E'/><rect x='341' y='264' width='80' height='156' fill='#2A180B'/><rect x='346' y='269' width='70' height='146' fill='#E5D6B4'/><rect x='354' y='277' width='54' height='130' fill='url(#art)'/><polygon points='381,296 386,296 390,380 377,380' fill='#1B1A1A' opacity='.85'/><rect x='346' y='269' width='70' height='146' fill='#FFB060' opacity='.12'/><rect x='470' y='552' width='260' height='318' fill='url(#brickG)'/><rect x='470' y='552' width='260' height='318' fill='url(#brick)' opacity='.7'/><rect x='413' y='550' width='58' height='324' fill='url(#pillar)'/><rect x='705' y='550' width='70' height='324' fill='url(#pillar)'/><path d='M425 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M437 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M449 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M461 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M720 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M734 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M748 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><path d='M762 560V864' stroke='#000' stroke-opacity='.10' stroke-width='3'/><rect x='498' y='652' width='190' height='230' fill='#17110D'/><rect x='510' y='664' width='166' height='176' fill='url(#glass)'/><rect x='510' y='664' width='166' height='176' fill='url(#brick)' opacity='.25'/><g filter='url(#b2)'><circle cx='576.6' cy='672.5' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='543.4' cy='775.2' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='610.5' cy='733.1' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='652.9' cy='780.8' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='652.6' cy='705.6' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='638.8' cy='684.3' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='613.5' cy='793.1' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='525.7' cy='761.4' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='628.1' cy='737.9' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='597.4' cy='814.9' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='559.2' cy='767.6' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='581.0' cy='695.6' r='4' fill='#FFD27A' opacity='0.8'/><circle cx='601.5' cy='761.0' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='566.2' cy='688.2' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='628.3' cy='681.7' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='644.5' cy='823.2' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='647.0' cy='773.9' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='610.8' cy='798.1' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='545.8' cy='696.8' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='539.4' cy='769.3' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='632.7' cy='788.3' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='653.6' cy='758.8' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='649.9' cy='809.5' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='641.4' cy='702.9' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='542.6' cy='812.8' r='6' fill='#FFD27A' opacity='0.35'/><circle cx='553.9' cy='820.7' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='516.9' cy='826.9' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='621.3' cy='750.3' r='4' fill='#FFD27A' opacity='0.8'/><circle cx='527.1' cy='792.0' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='561.6' cy='690.5' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='631.6' cy='702.9' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='537.8' cy='815.1' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='634.0' cy='686.0' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='578.8' cy='821.0' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='582.6' cy='706.8' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='618.6' cy='683.6' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='601.2' cy='740.3' r='3' fill='#FFD27A' opacity='0.8'/><circle cx='646.0' cy='807.2' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='585.7' cy='692.4' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='642.0' cy='694.2' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='554.6' cy='744.4' r='4' fill='#FFD27A' opacity='0.8'/><circle cx='528.1' cy='825.5' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='517.9' cy='754.0' r='4' fill='#FFD27A' opacity='0.8'/><circle cx='663.0' cy='780.6' r='6' fill='#FFD27A' opacity='0.35'/><circle cx='524.2' cy='734.0' r='6' fill='#FFD27A' opacity='0.55'/><circle cx='648.5' cy='820.5' r='6' fill='#FFD27A' opacity='0.8'/><circle cx='611.2' cy='764.8' r='3' fill='#FFD27A' opacity='0.35'/><circle cx='580.9' cy='786.3' r='4' fill='#FFD27A' opacity='0.55'/><circle cx='518.3' cy='800.9' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='538.8' cy='795.4' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='669.1' cy='706.2' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='557.7' cy='746.2' r='4' fill='#FFD27A' opacity='0.35'/><circle cx='618.6' cy='691.5' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='527.8' cy='780.6' r='3' fill='#FFD27A' opacity='0.55'/><circle cx='652.3' cy='703.1' r='3' fill='#FFD27A' opacity='0.8'/></g><ellipse cx='620' cy='780' rx='70' ry='55' fill='#FF8A2A' opacity='.55' filter='url(#b14)'/><rect x='540' y='812' width='120' height='18' rx='9' fill='#1E1008'/><g filter='url(#b2)'><path d='M578.0 828.0 C573.8 796.5 589.2 786.0 593.4 758.0 C594.8 786.0 610.9 796.5 606.0 828.0Z' fill='url(#fl1)'/><path d='M591.0 828.0 C585.9 780.8 604.6 765.0 609.7 723.0 C611.4 765.0 631.0 780.8 625.0 828.0Z' fill='url(#fl1)'/><path d='M605.0 828.0 C599.3 770.4 620.2 751.2 625.9 700.0 C627.8 751.2 649.6 770.4 643.0 828.0Z' fill='url(#fl1)'/><path d='M624.0 828.0 C619.2 783.9 636.8 769.2 641.6 730.0 C643.2 769.2 661.6 783.9 656.0 828.0Z' fill='url(#fl1)'/><path d='M643.0 828.0 C639.1 799.2 653.4 789.6 657.3 764.0 C658.6 789.6 673.5 799.2 669.0 828.0Z' fill='url(#fl1)'/><path d='M606.0 828.0 C602.4 792.0 615.6 780.0 619.2 748.0 C620.4 780.0 634.2 792.0 630.0 828.0Z' fill='url(#fl1)'/><path d='M605.0 828.0 C602.3 804.6 612.2 796.8 614.9 776.0 C615.8 796.8 626.1 804.6 623.0 828.0Z' fill='url(#fl2)'/><path d='M619.0 828.0 C615.7 792.0 627.8 780.0 631.1 748.0 C632.2 780.0 644.9 792.0 641.0 828.0Z' fill='url(#fl2)'/><path d='M636.0 828.0 C633.6 807.3 642.4 800.4 644.8 782.0 C645.6 800.4 654.8 807.3 652.0 828.0Z' fill='url(#fl2)'/></g><rect x='540' y='826' width='120' height='5' fill='#FF8A2A' opacity='.9'/><g stroke='#0B0806' stroke-width='3'><path d='M510 846H676'/><path d='M510 856H676'/><path d='M510 866H676'/></g><polygon points='470,872 760,872 790,930 440,930' fill='url(#brickG)'/><polygon points='470,872 760,872 750,884 480,884' fill='#C98B62' opacity='.6'/><rect x='440' y='930' width='350' height='12' fill='#000' opacity='.35'/><rect x='360' y='540' width='440' height='20' fill='#CFC2AB'/><rect x='370' y='520' width='430' height='24' fill='#F1E8D6'/><rect x='370' y='520' width='430' height='4' fill='#fff' opacity='.5'/><rect x='360' y='546' width='440' height='6' fill='#000' opacity='.18'/><path d='M366 520Q560 470 800 520' fill='none' stroke='#0A2E18' stroke-width='34' stroke-linecap='round'/><path d='M366 516Q560 466 800 516' fill='none' stroke='#2C7A45' stroke-width='16' stroke-linecap='round' stroke-dasharray='5 8' opacity='.85'/><circle cx='372.4' cy='520.5' r='4' fill='#FFE3A0'/><circle cx='385.1' cy='509.4' r='3' fill='#FFE3A0'/><circle cx='397.9' cy='516.2' r='5' fill='#FFE3A0'/><circle cx='410.7' cy='502.9' r='4' fill='#FFE3A0'/><circle cx='423.4' cy='503.7' r='5' fill='#C9232B'/><circle cx='436.2' cy='502.5' r='3' fill='#FFD27A'/><circle cx='449.0' cy='500.1' r='5' fill='#FFE3A0'/><circle cx='461.7' cy='498.2' r='3' fill='#FFE3A0'/><circle cx='474.5' cy='497.7' r='4' fill='#FFE3A0'/><circle cx='487.3' cy='498.4' r='4' fill='#FFD27A'/><circle cx='500.0' cy='502.2' r='3' fill='#C9232B'/><circle cx='512.8' cy='489.8' r='3' fill='#FFE3A0'/><circle cx='525.6' cy='490.4' r='4' fill='#FFE3A0'/><circle cx='538.3' cy='488.2' r='3' fill='#FFE3A0'/><circle cx='551.1' cy='490.3' r='5' fill='#FFD27A'/><circle cx='563.9' cy='496.7' r='3' fill='#FFD27A'/><circle cx='576.6' cy='487.5' r='4' fill='#C9232B'/><circle cx='589.4' cy='496.3' r='5' fill='#C9232B'/><circle cx='602.1' cy='492.5' r='3' fill='#FFE3A0'/><circle cx='614.9' cy='498.6' r='4' fill='#C9232B'/><circle cx='627.7' cy='496.6' r='5' fill='#FFE3A0'/><circle cx='640.4' cy='500.6' r='4' fill='#FFD27A'/><circle cx='653.2' cy='496.7' r='5' fill='#FFE3A0'/><circle cx='666.0' cy='498.4' r='3' fill='#FFD27A'/><circle cx='678.7' cy='498.2' r='4' fill='#FFE3A0'/><circle cx='691.5' cy='504.3' r='4' fill='#C9232B'/><circle cx='704.3' cy='504.8' r='3' fill='#FFE3A0'/><circle cx='717.0' cy='500.7' r='4' fill='#FFE3A0'/><circle cx='729.8' cy='505.2' r='3' fill='#FFE3A0'/><circle cx='742.6' cy='501.0' r='5' fill='#FFE3A0'/><circle cx='755.3' cy='504.2' r='3' fill='#C9232B'/><circle cx='768.1' cy='516.8' r='4' fill='#C9232B'/><circle cx='780.9' cy='513.6' r='3' fill='#FFE3A0'/><circle cx='793.6' cy='513.7' r='3' fill='#C9232B'/><rect x='425' y='464' width='16' height='56' fill='#F1E7D0'/><ellipse cx='433' cy='450' rx='4' ry='10' fill='#FFC24A'/><circle cx='433' cy='450' r='26' fill='#FFC060' opacity='.4' filter='url(#b6)'/><rect x='460' y='472' width='16' height='48' fill='#F1E7D0'/><ellipse cx='468' cy='458' rx='4' ry='10' fill='#FFC24A'/><circle cx='468' cy='458' r='26' fill='#FFC060' opacity='.4' filter='url(#b6)'/><rect x='490' y='472' width='16' height='48' fill='#F1E7D0'/><ellipse cx='498' cy='458' rx='4' ry='10' fill='#FFC24A'/><circle cx='498' cy='458' r='26' fill='#FFC060' opacity='.4' filter='url(#b6)'/><g transform='translate(432.0 466.0) scale(0.9)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(492.0 500.0) scale(0.6)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><rect x='690' y='430' width='4' height='84' fill='#1B1412'/><rect x='685' y='500' width='14' height='6' fill='#1B1412'/><rect x='686' y='372' width='12' height='62' fill='#EADFC6'/><ellipse cx='692' cy='362' rx='4' ry='10' fill='#FFC24A'/><circle cx='692' cy='362' r='24' fill='#FFC060' opacity='.4' filter='url(#b6)'/><rect x='726' y='430' width='4' height='84' fill='#1B1412'/><rect x='721' y='500' width='14' height='6' fill='#1B1412'/><rect x='722' y='372' width='12' height='62' fill='#EADFC6'/><ellipse cx='728' cy='362' rx='4' ry='10' fill='#FFC24A'/><circle cx='728' cy='362' r='24' fill='#FFC060' opacity='.4' filter='url(#b6)'/><g transform='translate(398.0 552.0) scale(1.3)'><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='#B01E27'/><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='url(#shadeR)' opacity='.55'/><rect x='-3' y='-6' width='40' height='20' rx='5' fill='#F2EBDD'/><path d='M17 -6 v-12' stroke='#C9A55A' stroke-width='3'/></g><g transform='translate(472.0 552.0) scale(1.3)'><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='#B01E27'/><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='url(#shadeR)' opacity='.55'/><rect x='-3' y='-6' width='40' height='20' rx='5' fill='#F2EBDD'/><path d='M17 -6 v-12' stroke='#C9A55A' stroke-width='3'/></g><g transform='translate(556.0 552.0) scale(1.3)'><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='#B8A67F'/><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='url(#shadeR)' opacity='.55'/><rect x='-3' y='-6' width='40' height='20' rx='5' fill='#F2EBDD'/><path d='M17 -6 v-12' stroke='#C9A55A' stroke-width='3'/></g><g transform='translate(646.0 552.0) scale(1.3)'><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='#B01E27'/><path d='M0 0H34V62Q34 84 52 88Q62 98 40 104H8Q-6 100 2 84Q0 70 0 62Z' fill='url(#shadeR)' opacity='.55'/><rect x='-3' y='-6' width='40' height='20' rx='5' fill='#F2EBDD'/><path d='M17 -6 v-12' stroke='#C9A55A' stroke-width='3'/></g><circle cx='588' cy='262' r='78' fill='none' stroke='#0C2A17' stroke-width='38'/><circle cx='588' cy='262' r='78' fill='none' stroke='#2F6E43' stroke-width='18' stroke-dasharray='4 6' opacity='.85'/><circle cx='668.6' cy='260.2' r='4' fill='#B22A2A'/><circle cx='666.1' cy='296.7' r='4' fill='#8C5B31'/><circle cx='647.1' cy='324.5' r='6' fill='#6B4524'/><circle cx='619.1' cy='323.4' r='7' fill='#D9B67A'/><circle cx='582.8' cy='342.8' r='4' fill='#D9B67A'/><circle cx='559.5' cy='339.3' r='7' fill='#D9B67A'/><circle cx='533.5' cy='309.7' r='7' fill='#6B4524'/><circle cx='509.3' cy='286.4' r='7' fill='#6B4524'/><circle cx='505.7' cy='264.7' r='6' fill='#6B4524'/><circle cx='518.4' cy='219.4' r='6' fill='#6B4524'/><circle cx='538.5' cy='206.8' r='6' fill='#B22A2A'/><circle cx='558.4' cy='181.7' r='6' fill='#D9B67A'/><circle cx='593.7' cy='191.1' r='4' fill='#B22A2A'/><circle cx='622.9' cy='189.8' r='6' fill='#6B4524'/><circle cx='652.1' cy='201.9' r='7' fill='#D9B67A'/><circle cx='663.0' cy='239.2' r='6' fill='#8C5B31'/><path d='M588 186L562 168L568 196Z M588 186L614 168L608 196Z' fill='#E8DDC4'/><circle cx='588' cy='187' r='6' fill='#CDBF9F'/><polygon points='-700,930 440,1047 395,1098 -700,1320' fill='#000' opacity='.35' filter='url(#b14)'/><polygon points='-700,925 440,1042 395,1094 -700,1310' fill='url(#rugTan)'/><polygon points='-700,925 440,1042 395,1094 -700,1310' fill='#000' opacity='.0' filter='url(#fabric)'/><path d='M-700 925L440 1042' stroke='#5A4228' stroke-width='4' opacity='.7'/><path d='M395 1094L-700 1310' stroke='#FFE0B0' stroke-width='2' opacity='.18'/><ellipse cx='420' cy='968' rx='180' ry='46' fill='#000' opacity='.4' filter='url(#b6)'/><ellipse cx='420' cy='960' rx='170' ry='42' fill='#A5834F'/><ellipse cx='420' cy='960' rx='170' ry='42' fill='none' stroke='#6A4E2A' stroke-width='3'/><ellipse cx='420' cy='960' rx='170' ry='42' filter='url(#fabric)' opacity='.4'/><rect x='243' y='805' width='24' height='50' fill='#2A160B'/><g filter='url(#fol)'><polygon points='255.0,330.0 254.9,350.4 256.4,339.0 262.7,356.9 258.8,348.2 263.8,367.1 267.8,355.9 265.2,374.0 268.8,364.9 269.0,385.4 270.0,374.4 275.6,393.2 275.1,384.5 274.4,403.3 279.7,389.1 277.8,411.8 280.6,401.1 281.7,419.3 285.5,405.6 223.7,409.2 224.0,419.7 230.4,398.5 228.5,408.6 234.4,390.9 230.5,398.8 232.1,380.8 237.9,395.8 237.6,374.7 237.3,384.2 244.2,366.6 244.1,377.1 243.8,356.8 244.0,366.4 246.3,347.0 250.6,355.4 252.6,340.0 252.6,345.6' fill='url(#tG)'/><polygon points='255.0,330.0 254.9,350.4 256.4,339.0 262.7,356.9 258.8,348.2 263.8,367.1 267.8,355.9 265.2,374.0 268.8,364.9 269.0,385.4 270.0,374.4 275.6,393.2 275.1,384.5 274.4,403.3 279.7,389.1 277.8,411.8 280.6,401.1 281.7,419.3 285.5,405.6 223.7,409.2 224.0,419.7 230.4,398.5 228.5,408.6 234.4,390.9 230.5,398.8 232.1,380.8 237.9,395.8 237.6,374.7 237.3,384.2 244.2,366.6 244.1,377.1 243.8,356.8 244.0,366.4 246.3,347.0 250.6,355.4 252.6,340.0 252.6,345.6' fill='url(#tShade)'/><polygon points='255.0,374.1 256.4,391.7 262.0,380.3 264.9,404.8 263.0,393.6 265.8,409.4 272.5,403.0 270.2,418.9 277.5,411.3 276.7,429.1 282.2,419.8 281.5,435.2 286.3,427.1 287.5,446.7 288.2,436.1 292.9,456.3 297.3,443.3 296.6,460.2 301.6,453.0 207.8,451.5 212.9,463.5 214.2,442.5 219.2,454.4 220.6,435.8 222.3,443.7 221.6,427.8 226.9,439.2 231.8,419.1 232.8,429.4 232.0,409.2 237.4,418.9 239.0,403.3 241.0,409.4 247.5,389.8 247.3,399.9 252.7,382.6 251.2,393.9' fill='url(#tG)'/><polygon points='255.0,374.1 256.4,391.7 262.0,380.3 264.9,404.8 263.0,393.6 265.8,409.4 272.5,403.0 270.2,418.9 277.5,411.3 276.7,429.1 282.2,419.8 281.5,435.2 286.3,427.1 287.5,446.7 288.2,436.1 292.9,456.3 297.3,443.3 296.6,460.2 301.6,453.0 207.8,451.5 212.9,463.5 214.2,442.5 219.2,454.4 220.6,435.8 222.3,443.7 221.6,427.8 226.9,439.2 231.8,419.1 232.8,429.4 232.0,409.2 237.4,418.9 239.0,403.3 241.0,409.4 247.5,389.8 247.3,399.9 252.7,382.6 251.2,393.9' fill='url(#tShade)'/><polygon points='255.0,418.2 258.9,435.9 264.3,427.3 264.2,447.2 270.3,433.8 272.5,456.2 275.6,445.7 278.6,463.4 280.6,451.6 288.4,474.3 287.0,461.1 292.5,482.3 295.2,469.1 298.7,491.7 303.5,482.2 304.2,496.1 306.8,490.4 312.1,506.3 314.6,493.3 194.1,496.1 199.0,507.5 201.9,490.1 204.2,494.7 206.9,479.4 208.9,487.7 212.2,473.8 220.0,481.1 219.7,460.5 226.0,474.0 228.5,454.3 231.9,464.8 237.0,447.9 236.2,456.2 241.1,436.8 247.6,447.2 246.4,427.4 253.9,434.1' fill='url(#tG)'/><polygon points='255.0,418.2 258.9,435.9 264.3,427.3 264.2,447.2 270.3,433.8 272.5,456.2 275.6,445.7 278.6,463.4 280.6,451.6 288.4,474.3 287.0,461.1 292.5,482.3 295.2,469.1 298.7,491.7 303.5,482.2 304.2,496.1 306.8,490.4 312.1,506.3 314.6,493.3 194.1,496.1 199.0,507.5 201.9,490.1 204.2,494.7 206.9,479.4 208.9,487.7 212.2,473.8 220.0,481.1 219.7,460.5 226.0,474.0 228.5,454.3 231.9,464.8 237.0,447.9 236.2,456.2 241.1,436.8 247.6,447.2 246.4,427.4 253.9,434.1' fill='url(#tShade)'/><polygon points='255.0,462.3 258.6,477.4 260.9,469.4 270.0,489.5 273.7,478.5 275.6,497.5 278.4,492.3 282.7,511.1 287.7,498.8 291.6,518.0 299.6,505.8 299.4,523.8 305.7,517.4 312.3,536.1 315.0,525.7 320.3,543.2 321.4,532.4 328.7,552.1 329.0,541.8 181.1,537.8 183.4,551.1 186.4,533.8 191.9,539.9 195.6,525.0 202.3,535.1 205.1,515.3 210.1,527.8 213.8,509.5 216.6,516.1 223.8,500.0 224.4,510.6 228.0,490.3 236.0,498.4 240.8,480.3 241.6,490.5 249.3,468.4 250.6,477.8' fill='url(#tG)'/><polygon points='255.0,462.3 258.6,477.4 260.9,469.4 270.0,489.5 273.7,478.5 275.6,497.5 278.4,492.3 282.7,511.1 287.7,498.8 291.6,518.0 299.6,505.8 299.4,523.8 305.7,517.4 312.3,536.1 315.0,525.7 320.3,543.2 321.4,532.4 328.7,552.1 329.0,541.8 181.1,537.8 183.4,551.1 186.4,533.8 191.9,539.9 195.6,525.0 202.3,535.1 205.1,515.3 210.1,527.8 213.8,509.5 216.6,516.1 223.8,500.0 224.4,510.6 228.0,490.3 236.0,498.4 240.8,480.3 241.6,490.5 249.3,468.4 250.6,477.8' fill='url(#tShade)'/><polygon points='255.0,506.4 260.2,525.9 265.1,512.9 271.3,533.1 273.0,523.9 278.6,542.6 287.3,531.2 291.6,554.1 298.5,545.1 302.7,563.2 307.3,548.8 311.2,571.7 314.7,558.4 321.1,578.4 327.1,570.7 331.9,588.2 338.9,576.5 339.5,593.2 346.6,581.9 163.6,583.5 170.9,596.2 172.2,573.6 177.1,587.9 183.3,565.1 191.2,578.9 196.1,560.2 201.0,568.3 203.6,553.6 209.1,561.1 211.6,542.8 221.5,551.9 222.5,535.3 232.0,541.2 231.9,523.9 236.9,535.9 244.3,518.0 247.5,521.3' fill='url(#tG)'/><polygon points='255.0,506.4 260.2,525.9 265.1,512.9 271.3,533.1 273.0,523.9 278.6,542.6 287.3,531.2 291.6,554.1 298.5,545.1 302.7,563.2 307.3,548.8 311.2,571.7 314.7,558.4 321.1,578.4 327.1,570.7 331.9,588.2 338.9,576.5 339.5,593.2 346.6,581.9 163.6,583.5 170.9,596.2 172.2,573.6 177.1,587.9 183.3,565.1 191.2,578.9 196.1,560.2 201.0,568.3 203.6,553.6 209.1,561.1 211.6,542.8 221.5,551.9 222.5,535.3 232.0,541.2 231.9,523.9 236.9,535.9 244.3,518.0 247.5,521.3' fill='url(#tShade)'/><polygon points='255.0,550.5 258.8,567.2 267.4,560.0 274.1,575.6 281.5,567.8 283.7,587.2 289.3,577.7 295.6,597.6 303.0,589.8 309.2,604.5 314.6,595.1 318.0,612.7 329.7,605.8 330.3,621.5 337.4,614.5 343.7,630.8 348.4,619.5 356.4,636.6 360.5,629.8 147.6,627.2 151.4,641.0 156.4,621.1 164.2,628.2 169.2,614.4 177.4,619.5 182.5,601.9 187.4,613.0 196.3,597.6 202.2,602.3 204.8,587.1 210.7,595.5 218.2,580.1 222.2,585.8 228.3,568.9 235.3,580.9 246.0,558.5 247.9,567.6' fill='url(#tG)'/><polygon points='255.0,550.5 258.8,567.2 267.4,560.0 274.1,575.6 281.5,567.8 283.7,587.2 289.3,577.7 295.6,597.6 303.0,589.8 309.2,604.5 314.6,595.1 318.0,612.7 329.7,605.8 330.3,621.5 337.4,614.5 343.7,630.8 348.4,619.5 356.4,636.6 360.5,629.8 147.6,627.2 151.4,641.0 156.4,621.1 164.2,628.2 169.2,614.4 177.4,619.5 182.5,601.9 187.4,613.0 196.3,597.6 202.2,602.3 204.8,587.1 210.7,595.5 218.2,580.1 222.2,585.8 228.3,568.9 235.3,580.9 246.0,558.5 247.9,567.6' fill='url(#tShade)'/><polygon points='255.0,594.5 258.9,613.6 270.2,601.2 276.7,620.1 284.8,613.9 290.8,634.0 296.5,624.7 302.0,639.6 309.2,632.6 315.4,648.5 321.8,642.2 332.3,659.2 336.9,646.2 341.2,667.4 352.3,658.7 355.9,675.1 362.0,664.0 372.4,679.2 376.0,673.6 134.4,671.1 137.2,682.8 142.6,665.3 149.4,676.8 159.4,655.1 164.7,664.2 175.0,648.3 179.5,658.8 187.2,637.6 195.9,649.6 197.8,629.3 206.4,641.4 212.3,624.2 218.6,633.2 225.7,613.7 235.2,624.4 241.9,601.9 247.8,611.3' fill='url(#tG)'/><polygon points='255.0,594.5 258.9,613.6 270.2,601.2 276.7,620.1 284.8,613.9 290.8,634.0 296.5,624.7 302.0,639.6 309.2,632.6 315.4,648.5 321.8,642.2 332.3,659.2 336.9,646.2 341.2,667.4 352.3,658.7 355.9,675.1 362.0,664.0 372.4,679.2 376.0,673.6 134.4,671.1 137.2,682.8 142.6,665.3 149.4,676.8 159.4,655.1 164.7,664.2 175.0,648.3 179.5,658.8 187.2,637.6 195.9,649.6 197.8,629.3 206.4,641.4 212.3,624.2 218.6,633.2 225.7,613.7 235.2,624.4 241.9,601.9 247.8,611.3' fill='url(#tShade)'/><polygon points='255.0,638.6 261.2,657.1 270.9,649.5 279.0,667.6 286.6,657.6 296.2,678.7 298.3,663.3 306.9,682.6 318.3,674.3 326.3,695.4 332.6,682.6 337.9,702.0 348.2,693.3 355.8,712.1 365.3,698.2 370.8,716.4 379.5,706.9 387.8,724.9 394.4,715.1 114.1,714.7 124.7,728.9 133.7,707.5 141.4,715.6 146.6,703.0 154.3,712.4 165.5,694.5 167.7,704.7 177.4,684.1 183.9,694.9 192.0,675.0 199.2,684.2 210.7,667.3 214.5,675.1 226.2,659.3 234.4,666.9 241.3,648.6 246.0,659.4' fill='url(#tG)'/><polygon points='255.0,638.6 261.2,657.1 270.9,649.5 279.0,667.6 286.6,657.6 296.2,678.7 298.3,663.3 306.9,682.6 318.3,674.3 326.3,695.4 332.6,682.6 337.9,702.0 348.2,693.3 355.8,712.1 365.3,698.2 370.8,716.4 379.5,706.9 387.8,724.9 394.4,715.1 114.1,714.7 124.7,728.9 133.7,707.5 141.4,715.6 146.6,703.0 154.3,712.4 165.5,694.5 167.7,704.7 177.4,684.1 183.9,694.9 192.0,675.0 199.2,684.2 210.7,667.3 214.5,675.1 226.2,659.3 234.4,666.9 241.3,648.6 246.0,659.4' fill='url(#tShade)'/><polygon points='255.0,682.7 263.1,700.5 274.2,689.8 282.5,710.5 289.2,702.1 296.2,718.3 307.6,708.7 312.8,726.5 323.1,718.9 332.9,734.4 341.6,724.7 350.3,746.9 355.5,733.7 363.5,755.7 376.9,743.9 381.5,760.0 389.1,754.0 400.1,773.3 409.2,761.9 100.0,758.7 107.5,770.4 120.1,754.7 125.6,763.9 135.7,741.3 146.7,752.3 152.6,734.5 163.7,744.2 170.4,727.3 175.4,737.4 189.1,717.5 194.6,727.0 203.3,709.2 214.0,718.3 219.5,699.7 231.8,712.2 240.8,689.4 246.8,699.1' fill='url(#tG)'/><polygon points='255.0,682.7 263.1,700.5 274.2,689.8 282.5,710.5 289.2,702.1 296.2,718.3 307.6,708.7 312.8,726.5 323.1,718.9 332.9,734.4 341.6,724.7 350.3,746.9 355.5,733.7 363.5,755.7 376.9,743.9 381.5,760.0 389.1,754.0 400.1,773.3 409.2,761.9 100.0,758.7 107.5,770.4 120.1,754.7 125.6,763.9 135.7,741.3 146.7,752.3 152.6,734.5 163.7,744.2 170.4,727.3 175.4,737.4 189.1,717.5 194.6,727.0 203.3,709.2 214.0,718.3 219.5,699.7 231.8,712.2 240.8,689.4 246.8,699.1' fill='url(#tShade)'/><polygon points='255.0,726.8 264.6,745.5 271.1,736.8 285.4,752.3 291.5,743.2 304.7,762.3 310.5,752.5 320.5,773.7 329.6,760.9 341.8,781.6 348.5,769.2 356.2,788.8 368.4,777.9 378.8,799.0 386.0,791.1 398.5,805.0 405.3,799.2 412.2,814.3 426.0,807.4 83.1,804.5 92.3,817.4 102.0,796.9 114.6,806.4 122.5,786.4 133.6,798.0 142.1,778.3 152.7,787.1 161.5,771.2 173.0,781.3 180.0,765.6 191.5,771.4 196.9,754.4 206.4,762.5 218.0,748.2 227.0,757.6 235.8,736.9 245.4,742.0' fill='url(#tG)'/><polygon points='255.0,726.8 264.6,745.5 271.1,736.8 285.4,752.3 291.5,743.2 304.7,762.3 310.5,752.5 320.5,773.7 329.6,760.9 341.8,781.6 348.5,769.2 356.2,788.8 368.4,777.9 378.8,799.0 386.0,791.1 398.5,805.0 405.3,799.2 412.2,814.3 426.0,807.4 83.1,804.5 92.3,817.4 102.0,796.9 114.6,806.4 122.5,786.4 133.6,798.0 142.1,778.3 152.7,787.1 161.5,771.2 173.0,781.3 180.0,765.6 191.5,771.4 196.9,754.4 206.4,762.5 218.0,748.2 227.0,757.6 235.8,736.9 245.4,742.0' fill='url(#tShade)'/><polygon points='255.0,770.9 263.3,786.4 275.7,780.6 283.7,795.6 297.2,788.1 306.0,802.7 319.3,797.1 327.8,812.5 339.4,801.4 345.5,818.6 355.5,808.8 365.5,826.4 379.3,815.3 389.3,836.6 397.4,823.3 410.1,839.9 418.3,830.3 431.2,846.8 441.7,839.1 69.3,836.5 80.9,847.1 92.6,828.5 98.9,842.0 113.6,822.3 118.7,835.4 134.1,815.7 142.1,828.9 153.3,806.7 165.5,818.6 172.1,802.1 182.3,810.9 191.7,792.2 202.6,806.4 212.8,785.5 222.6,798.9 236.8,779.9 243.7,785.5' fill='url(#tG)'/><polygon points='255.0,770.9 263.3,786.4 275.7,780.6 283.7,795.6 297.2,788.1 306.0,802.7 319.3,797.1 327.8,812.5 339.4,801.4 345.5,818.6 355.5,808.8 365.5,826.4 379.3,815.3 389.3,836.6 397.4,823.3 410.1,839.9 418.3,830.3 431.2,846.8 441.7,839.1 69.3,836.5 80.9,847.1 92.6,828.5 98.9,842.0 113.6,822.3 118.7,835.4 134.1,815.7 142.1,828.9 153.3,806.7 165.5,818.6 172.1,802.1 182.3,810.9 191.7,792.2 202.6,806.4 212.8,785.5 222.6,798.9 236.8,779.9 243.7,785.5' fill='url(#tShade)'/></g><g filter='url(#b2)'><circle cx='257.4' cy='331.9' r='6' fill='#FFD98A' opacity='.45'/><circle cx='256.7' cy='333.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='263.8' cy='335.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='264.7' cy='337.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='264.2' cy='339.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='267.0' cy='341.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='263.0' cy='343.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='270.0' cy='345.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='265.4' cy='347.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='270.5' cy='349.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='268.0' cy='350.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='260.8' cy='352.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='274.3' cy='354.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='265.1' cy='356.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='268.8' cy='358.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='259.8' cy='360.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='252.5' cy='362.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='256.2' cy='364.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='255.4' cy='366.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='246.0' cy='367.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='244.5' cy='369.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='244.6' cy='371.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='232.1' cy='373.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='244.0' cy='375.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='237.2' cy='377.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='237.7' cy='379.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='241.0' cy='381.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='234.4' cy='383.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='234.6' cy='385.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='229.9' cy='386.9' r='6' fill='#FFD98A' opacity='.45'/><circle cx='242.3' cy='388.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='244.2' cy='390.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='238.1' cy='392.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='240.2' cy='394.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='239.9' cy='396.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='259.7' cy='398.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='264.6' cy='400.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='269.5' cy='402.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='264.5' cy='404.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='275.9' cy='405.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='278.2' cy='407.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='279.5' cy='409.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='282.9' cy='411.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='280.7' cy='413.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='282.0' cy='415.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='290.6' cy='417.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='276.0' cy='419.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='264.6' cy='421.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='284.6' cy='422.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='260.2' cy='424.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='271.7' cy='426.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='272.7' cy='428.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='244.2' cy='430.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='261.7' cy='432.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='261.8' cy='434.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='254.2' cy='436.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='232.2' cy='438.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='239.5' cy='440.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='234.3' cy='441.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='237.9' cy='443.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='217.5' cy='445.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='226.3' cy='447.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='230.3' cy='449.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='228.8' cy='451.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='218.2' cy='453.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='235.9' cy='455.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='209.1' cy='457.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='236.3' cy='459.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='238.0' cy='460.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='257.4' cy='462.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='250.8' cy='464.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='259.9' cy='466.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='283.7' cy='468.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='262.9' cy='470.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='285.4' cy='472.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='285.3' cy='474.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='280.9' cy='476.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='285.5' cy='477.9' r='6' fill='#FFD98A' opacity='.45'/><circle cx='293.3' cy='479.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='304.8' cy='481.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='291.0' cy='483.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='300.7' cy='485.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='273.8' cy='487.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='271.7' cy='489.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='288.5' cy='491.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='257.8' cy='493.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='249.5' cy='495.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='251.4' cy='496.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='265.8' cy='498.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='216.7' cy='500.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='250.4' cy='502.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='201.0' cy='504.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='245.1' cy='506.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='219.5' cy='508.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='187.6' cy='510.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='190.8' cy='512.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='204.2' cy='514.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='200.4' cy='515.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='203.8' cy='517.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='232.9' cy='519.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='213.2' cy='521.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='226.1' cy='523.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='233.1' cy='525.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='220.8' cy='527.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='265.4' cy='529.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='256.9' cy='531.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='229.1' cy='532.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='273.7' cy='534.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='314.8' cy='536.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='294.8' cy='538.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='305.9' cy='540.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='298.7' cy='542.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='313.8' cy='544.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='288.0' cy='546.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='320.7' cy='548.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='330.9' cy='550.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='327.2' cy='551.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='305.6' cy='553.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='283.6' cy='555.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='289.4' cy='557.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='328.0' cy='559.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='264.3' cy='561.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='277.6' cy='563.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='273.1' cy='565.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='278.1' cy='567.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='245.2' cy='569.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='207.5' cy='570.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='186.7' cy='572.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='222.9' cy='574.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='229.9' cy='576.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='212.5' cy='578.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='216.1' cy='580.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='206.4' cy='582.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='216.9' cy='584.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='195.3' cy='586.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='183.9' cy='587.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='168.3' cy='589.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='208.7' cy='591.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='234.4' cy='593.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='225.5' cy='595.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='267.6' cy='597.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='229.2' cy='599.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='281.3' cy='601.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='304.4' cy='603.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='323.8' cy='605.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='323.3' cy='606.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='277.5' cy='608.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='301.1' cy='610.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='322.6' cy='612.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='300.1' cy='614.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='309.2' cy='616.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='302.1' cy='618.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='312.0' cy='620.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='331.6' cy='622.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='324.6' cy='624.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='299.7' cy='625.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='300.7' cy='627.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='254.6' cy='629.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='256.8' cy='631.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='303.4' cy='633.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='260.5' cy='635.3' r='6' fill='#FFD98A' opacity='.45'/><circle cx='274.4' cy='637.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='224.4' cy='639.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='237.7' cy='641.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='229.3' cy='642.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='169.2' cy='644.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='176.3' cy='646.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='194.5' cy='648.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='193.5' cy='650.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='162.6' cy='652.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='185.5' cy='654.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='190.1' cy='656.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='211.3' cy='658.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='231.7' cy='660.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='226.0' cy='661.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='203.0' cy='663.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='262.7' cy='665.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='209.7' cy='667.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='258.2' cy='669.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='295.7' cy='671.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='352.3' cy='673.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='283.5' cy='675.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='348.0' cy='677.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='340.6' cy='679.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='323.8' cy='680.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='362.8' cy='682.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='362.4' cy='684.7' r='6' fill='#FFD98A' opacity='.45'/><circle cx='356.1' cy='686.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='325.9' cy='688.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='286.0' cy='690.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='307.0' cy='692.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='277.1' cy='694.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='300.1' cy='696.0' r='10' fill='#FFD98A' opacity='.45'/><circle cx='267.1' cy='697.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='294.3' cy='699.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='260.9' cy='701.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='231.7' cy='703.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='229.5' cy='705.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='176.7' cy='707.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='213.3' cy='709.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='199.8' cy='711.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='191.3' cy='713.1' r='10' fill='#FFD98A' opacity='.45'/><circle cx='196.0' cy='715.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='142.6' cy='716.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='186.4' cy='718.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='185.6' cy='720.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='141.4' cy='722.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='188.7' cy='724.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='184.6' cy='726.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='230.1' cy='728.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='229.5' cy='730.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='232.7' cy='732.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='243.8' cy='734.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='206.5' cy='735.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='286.2' cy='737.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='249.2' cy='739.7' r='8' fill='#FFD98A' opacity='.45'/><circle cx='324.0' cy='741.6' r='6' fill='#FFD98A' opacity='.45'/><circle cx='356.8' cy='743.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='299.0' cy='745.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='326.3' cy='747.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='326.1' cy='749.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='314.2' cy='751.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='324.1' cy='752.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='367.2' cy='754.8' r='6' fill='#FFD98A' opacity='.45'/><circle cx='332.5' cy='756.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='328.1' cy='758.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='291.4' cy='760.5' r='6' fill='#FFD98A' opacity='.45'/><circle cx='300.5' cy='762.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='340.3' cy='764.3' r='10' fill='#FFD98A' opacity='.45'/><circle cx='284.5' cy='766.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='254.3' cy='768.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='257.3' cy='770.0' r='8' fill='#FFD98A' opacity='.45'/><circle cx='271.9' cy='771.9' r='10' fill='#FFD98A' opacity='.45'/><circle cx='224.7' cy='773.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='209.9' cy='775.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='209.9' cy='777.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='107.6' cy='779.5' r='8' fill='#FFD98A' opacity='.45'/><circle cx='153.0' cy='781.4' r='6' fill='#FFD98A' opacity='.45'/><circle cx='132.7' cy='783.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='175.5' cy='785.2' r='6' fill='#FFD98A' opacity='.45'/><circle cx='169.2' cy='787.1' r='6' fill='#FFD98A' opacity='.45'/><circle cx='145.1' cy='789.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='98.4' cy='790.9' r='6' fill='#FFD98A' opacity='.45'/><circle cx='175.0' cy='792.8' r='8' fill='#FFD98A' opacity='.45'/><circle cx='157.3' cy='794.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='167.0' cy='796.6' r='10' fill='#FFD98A' opacity='.45'/><circle cx='179.2' cy='798.4' r='10' fill='#FFD98A' opacity='.45'/><circle cx='262.4' cy='800.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='225.0' cy='802.2' r='8' fill='#FFD98A' opacity='.45'/><circle cx='228.2' cy='804.1' r='8' fill='#FFD98A' opacity='.45'/><circle cx='245.5' cy='806.0' r='6' fill='#FFD98A' opacity='.45'/><circle cx='299.9' cy='807.9' r='8' fill='#FFD98A' opacity='.45'/><circle cx='294.5' cy='809.8' r='10' fill='#FFD98A' opacity='.45'/><circle cx='383.1' cy='811.7' r='10' fill='#FFD98A' opacity='.45'/><circle cx='317.6' cy='813.6' r='8' fill='#FFD98A' opacity='.45'/><circle cx='333.5' cy='815.5' r='10' fill='#FFD98A' opacity='.45'/><circle cx='416.9' cy='817.4' r='8' fill='#FFD98A' opacity='.45'/><circle cx='377.1' cy='819.3' r='8' fill='#FFD98A' opacity='.45'/><circle cx='419.9' cy='821.2' r='10' fill='#FFD98A' opacity='.45'/><circle cx='383.5' cy='823.1' r='10' fill='#FFD98A' opacity='.45'/></g><circle cx='257.4' cy='331.9' r='1.9' fill='#FFF6DA'/><circle cx='256.7' cy='333.8' r='1.9' fill='#FFF6DA'/><circle cx='263.8' cy='335.7' r='1.9' fill='#FFF6DA'/><circle cx='264.7' cy='337.6' r='1.9' fill='#FFF6DA'/><circle cx='264.2' cy='339.5' r='1.9' fill='#FFF6DA'/><circle cx='267.0' cy='341.4' r='1.9' fill='#FFF6DA'/><circle cx='263.0' cy='343.3' r='1.9' fill='#FFF6DA'/><circle cx='270.0' cy='345.2' r='1.9' fill='#FFF6DA'/><circle cx='265.4' cy='347.1' r='1.9' fill='#FFF6DA'/><circle cx='270.5' cy='349.0' r='1.9' fill='#FFF6DA'/><circle cx='268.0' cy='350.9' r='1.9' fill='#FFF6DA'/><circle cx='260.8' cy='352.8' r='1.9' fill='#FFF6DA'/><circle cx='274.3' cy='354.7' r='1.9' fill='#FFF6DA'/><circle cx='265.1' cy='356.6' r='1.9' fill='#FFF6DA'/><circle cx='268.8' cy='358.4' r='1.9' fill='#FFF6DA'/><circle cx='259.8' cy='360.3' r='1.9' fill='#FFF6DA'/><circle cx='252.5' cy='362.2' r='1.9' fill='#FFF6DA'/><circle cx='256.2' cy='364.1' r='1.9' fill='#FFF6DA'/><circle cx='255.4' cy='366.0' r='1.9' fill='#FFF6DA'/><circle cx='246.0' cy='367.9' r='1.9' fill='#FFF6DA'/><circle cx='244.5' cy='369.8' r='1.9' fill='#FFF6DA'/><circle cx='244.6' cy='371.7' r='1.9' fill='#FFF6DA'/><circle cx='232.1' cy='373.6' r='1.9' fill='#FFF6DA'/><circle cx='244.0' cy='375.5' r='1.9' fill='#FFF6DA'/><circle cx='237.2' cy='377.4' r='1.9' fill='#FFF6DA'/><circle cx='237.7' cy='379.3' r='1.9' fill='#FFF6DA'/><circle cx='241.0' cy='381.2' r='1.9' fill='#FFF6DA'/><circle cx='234.4' cy='383.1' r='1.9' fill='#FFF6DA'/><circle cx='234.6' cy='385.0' r='1.9' fill='#FFF6DA'/><circle cx='229.9' cy='386.9' r='1.9' fill='#FFF6DA'/><circle cx='242.3' cy='388.8' r='1.9' fill='#FFF6DA'/><circle cx='244.2' cy='390.7' r='1.9' fill='#FFF6DA'/><circle cx='238.1' cy='392.6' r='1.9' fill='#FFF6DA'/><circle cx='240.2' cy='394.5' r='1.9' fill='#FFF6DA'/><circle cx='239.9' cy='396.4' r='1.9' fill='#FFF6DA'/><circle cx='259.7' cy='398.3' r='1.9' fill='#FFF6DA'/><circle cx='264.6' cy='400.2' r='1.9' fill='#FFF6DA'/><circle cx='269.5' cy='402.1' r='1.9' fill='#FFF6DA'/><circle cx='264.5' cy='404.0' r='1.9' fill='#FFF6DA'/><circle cx='275.9' cy='405.9' r='1.9' fill='#FFF6DA'/><circle cx='278.2' cy='407.8' r='1.9' fill='#FFF6DA'/><circle cx='279.5' cy='409.7' r='1.9' fill='#FFF6DA'/><circle cx='282.9' cy='411.6' r='1.9' fill='#FFF6DA'/><circle cx='280.7' cy='413.4' r='1.9' fill='#FFF6DA'/><circle cx='282.0' cy='415.3' r='1.9' fill='#FFF6DA'/><circle cx='290.6' cy='417.2' r='1.9' fill='#FFF6DA'/><circle cx='276.0' cy='419.1' r='1.9' fill='#FFF6DA'/><circle cx='264.6' cy='421.0' r='1.9' fill='#FFF6DA'/><circle cx='284.6' cy='422.9' r='1.9' fill='#FFF6DA'/><circle cx='260.2' cy='424.8' r='1.9' fill='#FFF6DA'/><circle cx='271.7' cy='426.7' r='1.9' fill='#FFF6DA'/><circle cx='272.7' cy='428.6' r='1.9' fill='#FFF6DA'/><circle cx='244.2' cy='430.5' r='1.9' fill='#FFF6DA'/><circle cx='261.7' cy='432.4' r='1.9' fill='#FFF6DA'/><circle cx='261.8' cy='434.3' r='1.9' fill='#FFF6DA'/><circle cx='254.2' cy='436.2' r='1.9' fill='#FFF6DA'/><circle cx='232.2' cy='438.1' r='1.9' fill='#FFF6DA'/><circle cx='239.5' cy='440.0' r='1.9' fill='#FFF6DA'/><circle cx='234.3' cy='441.9' r='1.9' fill='#FFF6DA'/><circle cx='237.9' cy='443.8' r='1.9' fill='#FFF6DA'/><circle cx='217.5' cy='445.7' r='1.9' fill='#FFF6DA'/><circle cx='226.3' cy='447.6' r='1.9' fill='#FFF6DA'/><circle cx='230.3' cy='449.5' r='1.9' fill='#FFF6DA'/><circle cx='228.8' cy='451.4' r='1.9' fill='#FFF6DA'/><circle cx='218.2' cy='453.3' r='1.9' fill='#FFF6DA'/><circle cx='235.9' cy='455.2' r='1.9' fill='#FFF6DA'/><circle cx='209.1' cy='457.1' r='1.9' fill='#FFF6DA'/><circle cx='236.3' cy='459.0' r='1.9' fill='#FFF6DA'/><circle cx='238.0' cy='460.9' r='1.9' fill='#FFF6DA'/><circle cx='257.4' cy='462.8' r='1.9' fill='#FFF6DA'/><circle cx='250.8' cy='464.7' r='1.9' fill='#FFF6DA'/><circle cx='259.9' cy='466.6' r='1.9' fill='#FFF6DA'/><circle cx='283.7' cy='468.4' r='1.9' fill='#FFF6DA'/><circle cx='262.9' cy='470.3' r='1.9' fill='#FFF6DA'/><circle cx='285.4' cy='472.2' r='1.9' fill='#FFF6DA'/><circle cx='285.3' cy='474.1' r='1.9' fill='#FFF6DA'/><circle cx='280.9' cy='476.0' r='1.9' fill='#FFF6DA'/><circle cx='285.5' cy='477.9' r='1.9' fill='#FFF6DA'/><circle cx='293.3' cy='479.8' r='1.9' fill='#FFF6DA'/><circle cx='304.8' cy='481.7' r='1.9' fill='#FFF6DA'/><circle cx='291.0' cy='483.6' r='1.9' fill='#FFF6DA'/><circle cx='300.7' cy='485.5' r='1.9' fill='#FFF6DA'/><circle cx='273.8' cy='487.4' r='1.9' fill='#FFF6DA'/><circle cx='271.7' cy='489.3' r='1.9' fill='#FFF6DA'/><circle cx='288.5' cy='491.2' r='1.9' fill='#FFF6DA'/><circle cx='257.8' cy='493.1' r='1.9' fill='#FFF6DA'/><circle cx='249.5' cy='495.0' r='1.9' fill='#FFF6DA'/><circle cx='251.4' cy='496.9' r='1.9' fill='#FFF6DA'/><circle cx='265.8' cy='498.8' r='1.9' fill='#FFF6DA'/><circle cx='216.7' cy='500.7' r='1.9' fill='#FFF6DA'/><circle cx='250.4' cy='502.6' r='1.9' fill='#FFF6DA'/><circle cx='201.0' cy='504.5' r='1.9' fill='#FFF6DA'/><circle cx='245.1' cy='506.4' r='1.9' fill='#FFF6DA'/><circle cx='219.5' cy='508.3' r='1.9' fill='#FFF6DA'/><circle cx='187.6' cy='510.2' r='1.9' fill='#FFF6DA'/><circle cx='190.8' cy='512.1' r='1.9' fill='#FFF6DA'/><circle cx='204.2' cy='514.0' r='1.9' fill='#FFF6DA'/><circle cx='200.4' cy='515.9' r='1.9' fill='#FFF6DA'/><circle cx='203.8' cy='517.8' r='1.9' fill='#FFF6DA'/><circle cx='232.9' cy='519.7' r='1.9' fill='#FFF6DA'/><circle cx='213.2' cy='521.6' r='1.9' fill='#FFF6DA'/><circle cx='226.1' cy='523.4' r='1.9' fill='#FFF6DA'/><circle cx='233.1' cy='525.3' r='1.9' fill='#FFF6DA'/><circle cx='220.8' cy='527.2' r='1.9' fill='#FFF6DA'/><circle cx='265.4' cy='529.1' r='1.9' fill='#FFF6DA'/><circle cx='256.9' cy='531.0' r='1.9' fill='#FFF6DA'/><circle cx='229.1' cy='532.9' r='1.9' fill='#FFF6DA'/><circle cx='273.7' cy='534.8' r='1.9' fill='#FFF6DA'/><circle cx='314.8' cy='536.7' r='1.9' fill='#FFF6DA'/><circle cx='294.8' cy='538.6' r='1.9' fill='#FFF6DA'/><circle cx='305.9' cy='540.5' r='1.9' fill='#FFF6DA'/><circle cx='298.7' cy='542.4' r='1.9' fill='#FFF6DA'/><circle cx='313.8' cy='544.3' r='1.9' fill='#FFF6DA'/><circle cx='288.0' cy='546.2' r='1.9' fill='#FFF6DA'/><circle cx='320.7' cy='548.1' r='1.9' fill='#FFF6DA'/><circle cx='330.9' cy='550.0' r='1.9' fill='#FFF6DA'/><circle cx='327.2' cy='551.9' r='1.9' fill='#FFF6DA'/><circle cx='305.6' cy='553.8' r='1.9' fill='#FFF6DA'/><circle cx='283.6' cy='555.7' r='1.9' fill='#FFF6DA'/><circle cx='289.4' cy='557.6' r='1.9' fill='#FFF6DA'/><circle cx='328.0' cy='559.5' r='1.9' fill='#FFF6DA'/><circle cx='264.3' cy='561.4' r='1.9' fill='#FFF6DA'/><circle cx='277.6' cy='563.3' r='1.9' fill='#FFF6DA'/><circle cx='273.1' cy='565.2' r='1.9' fill='#FFF6DA'/><circle cx='278.1' cy='567.1' r='1.9' fill='#FFF6DA'/><circle cx='245.2' cy='569.0' r='1.9' fill='#FFF6DA'/><circle cx='207.5' cy='570.9' r='1.9' fill='#FFF6DA'/><circle cx='186.7' cy='572.8' r='1.9' fill='#FFF6DA'/><circle cx='222.9' cy='574.7' r='1.9' fill='#FFF6DA'/><circle cx='229.9' cy='576.6' r='1.9' fill='#FFF6DA'/><circle cx='212.5' cy='578.4' r='1.9' fill='#FFF6DA'/><circle cx='216.1' cy='580.3' r='1.9' fill='#FFF6DA'/><circle cx='206.4' cy='582.2' r='1.9' fill='#FFF6DA'/><circle cx='216.9' cy='584.1' r='1.9' fill='#FFF6DA'/><circle cx='195.3' cy='586.0' r='1.9' fill='#FFF6DA'/><circle cx='183.9' cy='587.9' r='1.9' fill='#FFF6DA'/><circle cx='168.3' cy='589.8' r='1.9' fill='#FFF6DA'/><circle cx='208.7' cy='591.7' r='1.9' fill='#FFF6DA'/><circle cx='234.4' cy='593.6' r='1.9' fill='#FFF6DA'/><circle cx='225.5' cy='595.5' r='1.9' fill='#FFF6DA'/><circle cx='267.6' cy='597.4' r='1.9' fill='#FFF6DA'/><circle cx='229.2' cy='599.3' r='1.9' fill='#FFF6DA'/><circle cx='281.3' cy='601.2' r='1.9' fill='#FFF6DA'/><circle cx='304.4' cy='603.1' r='1.9' fill='#FFF6DA'/><circle cx='323.8' cy='605.0' r='1.9' fill='#FFF6DA'/><circle cx='323.3' cy='606.9' r='1.9' fill='#FFF6DA'/><circle cx='277.5' cy='608.8' r='1.9' fill='#FFF6DA'/><circle cx='301.1' cy='610.7' r='1.9' fill='#FFF6DA'/><circle cx='322.6' cy='612.6' r='1.9' fill='#FFF6DA'/><circle cx='300.1' cy='614.5' r='1.9' fill='#FFF6DA'/><circle cx='309.2' cy='616.4' r='1.9' fill='#FFF6DA'/><circle cx='302.1' cy='618.3' r='1.9' fill='#FFF6DA'/><circle cx='312.0' cy='620.2' r='1.9' fill='#FFF6DA'/><circle cx='331.6' cy='622.1' r='1.9' fill='#FFF6DA'/><circle cx='324.6' cy='624.0' r='1.9' fill='#FFF6DA'/><circle cx='299.7' cy='625.9' r='1.9' fill='#FFF6DA'/><circle cx='300.7' cy='627.8' r='1.9' fill='#FFF6DA'/><circle cx='254.6' cy='629.7' r='1.9' fill='#FFF6DA'/><circle cx='256.8' cy='631.6' r='1.9' fill='#FFF6DA'/><circle cx='303.4' cy='633.4' r='1.9' fill='#FFF6DA'/><circle cx='260.5' cy='635.3' r='1.9' fill='#FFF6DA'/><circle cx='274.4' cy='637.2' r='1.9' fill='#FFF6DA'/><circle cx='224.4' cy='639.1' r='1.9' fill='#FFF6DA'/><circle cx='237.7' cy='641.0' r='1.9' fill='#FFF6DA'/><circle cx='229.3' cy='642.9' r='1.9' fill='#FFF6DA'/><circle cx='169.2' cy='644.8' r='1.9' fill='#FFF6DA'/><circle cx='176.3' cy='646.7' r='1.9' fill='#FFF6DA'/><circle cx='194.5' cy='648.6' r='1.9' fill='#FFF6DA'/><circle cx='193.5' cy='650.5' r='1.9' fill='#FFF6DA'/><circle cx='162.6' cy='652.4' r='1.9' fill='#FFF6DA'/><circle cx='185.5' cy='654.3' r='1.9' fill='#FFF6DA'/><circle cx='190.1' cy='656.2' r='1.9' fill='#FFF6DA'/><circle cx='211.3' cy='658.1' r='1.9' fill='#FFF6DA'/><circle cx='231.7' cy='660.0' r='1.9' fill='#FFF6DA'/><circle cx='226.0' cy='661.9' r='1.9' fill='#FFF6DA'/><circle cx='203.0' cy='663.8' r='1.9' fill='#FFF6DA'/><circle cx='262.7' cy='665.7' r='1.9' fill='#FFF6DA'/><circle cx='209.7' cy='667.6' r='1.9' fill='#FFF6DA'/><circle cx='258.2' cy='669.5' r='1.9' fill='#FFF6DA'/><circle cx='295.7' cy='671.4' r='1.9' fill='#FFF6DA'/><circle cx='352.3' cy='673.3' r='1.9' fill='#FFF6DA'/><circle cx='283.5' cy='675.2' r='1.9' fill='#FFF6DA'/><circle cx='348.0' cy='677.1' r='1.9' fill='#FFF6DA'/><circle cx='340.6' cy='679.0' r='1.9' fill='#FFF6DA'/><circle cx='323.8' cy='680.9' r='1.9' fill='#FFF6DA'/><circle cx='362.8' cy='682.8' r='1.9' fill='#FFF6DA'/><circle cx='362.4' cy='684.7' r='1.9' fill='#FFF6DA'/><circle cx='356.1' cy='686.6' r='1.9' fill='#FFF6DA'/><circle cx='325.9' cy='688.4' r='1.9' fill='#FFF6DA'/><circle cx='286.0' cy='690.3' r='1.9' fill='#FFF6DA'/><circle cx='307.0' cy='692.2' r='1.9' fill='#FFF6DA'/><circle cx='277.1' cy='694.1' r='1.9' fill='#FFF6DA'/><circle cx='300.1' cy='696.0' r='1.9' fill='#FFF6DA'/><circle cx='267.1' cy='697.9' r='1.9' fill='#FFF6DA'/><circle cx='294.3' cy='699.8' r='1.9' fill='#FFF6DA'/><circle cx='260.9' cy='701.7' r='1.9' fill='#FFF6DA'/><circle cx='231.7' cy='703.6' r='1.9' fill='#FFF6DA'/><circle cx='229.5' cy='705.5' r='1.9' fill='#FFF6DA'/><circle cx='176.7' cy='707.4' r='1.9' fill='#FFF6DA'/><circle cx='213.3' cy='709.3' r='1.9' fill='#FFF6DA'/><circle cx='199.8' cy='711.2' r='1.9' fill='#FFF6DA'/><circle cx='191.3' cy='713.1' r='1.9' fill='#FFF6DA'/><circle cx='196.0' cy='715.0' r='1.9' fill='#FFF6DA'/><circle cx='142.6' cy='716.9' r='1.9' fill='#FFF6DA'/><circle cx='186.4' cy='718.8' r='1.9' fill='#FFF6DA'/><circle cx='185.6' cy='720.7' r='1.9' fill='#FFF6DA'/><circle cx='141.4' cy='722.6' r='1.9' fill='#FFF6DA'/><circle cx='188.7' cy='724.5' r='1.9' fill='#FFF6DA'/><circle cx='184.6' cy='726.4' r='1.9' fill='#FFF6DA'/><circle cx='230.1' cy='728.3' r='1.9' fill='#FFF6DA'/><circle cx='229.5' cy='730.2' r='1.9' fill='#FFF6DA'/><circle cx='232.7' cy='732.1' r='1.9' fill='#FFF6DA'/><circle cx='243.8' cy='734.0' r='1.9' fill='#FFF6DA'/><circle cx='206.5' cy='735.9' r='1.9' fill='#FFF6DA'/><circle cx='286.2' cy='737.8' r='1.9' fill='#FFF6DA'/><circle cx='249.2' cy='739.7' r='1.9' fill='#FFF6DA'/><circle cx='324.0' cy='741.6' r='1.9' fill='#FFF6DA'/><circle cx='356.8' cy='743.4' r='1.9' fill='#FFF6DA'/><circle cx='299.0' cy='745.3' r='1.9' fill='#FFF6DA'/><circle cx='326.3' cy='747.2' r='1.9' fill='#FFF6DA'/><circle cx='326.1' cy='749.1' r='1.9' fill='#FFF6DA'/><circle cx='314.2' cy='751.0' r='1.9' fill='#FFF6DA'/><circle cx='324.1' cy='752.9' r='1.9' fill='#FFF6DA'/><circle cx='367.2' cy='754.8' r='1.9' fill='#FFF6DA'/><circle cx='332.5' cy='756.7' r='1.9' fill='#FFF6DA'/><circle cx='328.1' cy='758.6' r='1.9' fill='#FFF6DA'/><circle cx='291.4' cy='760.5' r='1.9' fill='#FFF6DA'/><circle cx='300.5' cy='762.4' r='1.9' fill='#FFF6DA'/><circle cx='340.3' cy='764.3' r='1.9' fill='#FFF6DA'/><circle cx='284.5' cy='766.2' r='1.9' fill='#FFF6DA'/><circle cx='254.3' cy='768.1' r='1.9' fill='#FFF6DA'/><circle cx='257.3' cy='770.0' r='1.9' fill='#FFF6DA'/><circle cx='271.9' cy='771.9' r='1.9' fill='#FFF6DA'/><circle cx='224.7' cy='773.8' r='1.9' fill='#FFF6DA'/><circle cx='209.9' cy='775.7' r='1.9' fill='#FFF6DA'/><circle cx='209.9' cy='777.6' r='1.9' fill='#FFF6DA'/><circle cx='107.6' cy='779.5' r='1.9' fill='#FFF6DA'/><circle cx='153.0' cy='781.4' r='1.9' fill='#FFF6DA'/><circle cx='132.7' cy='783.3' r='1.9' fill='#FFF6DA'/><circle cx='175.5' cy='785.2' r='1.9' fill='#FFF6DA'/><circle cx='169.2' cy='787.1' r='1.9' fill='#FFF6DA'/><circle cx='145.1' cy='789.0' r='1.9' fill='#FFF6DA'/><circle cx='98.4' cy='790.9' r='1.9' fill='#FFF6DA'/><circle cx='175.0' cy='792.8' r='1.9' fill='#FFF6DA'/><circle cx='157.3' cy='794.7' r='1.9' fill='#FFF6DA'/><circle cx='167.0' cy='796.6' r='1.9' fill='#FFF6DA'/><circle cx='179.2' cy='798.4' r='1.9' fill='#FFF6DA'/><circle cx='262.4' cy='800.3' r='1.9' fill='#FFF6DA'/><circle cx='225.0' cy='802.2' r='1.9' fill='#FFF6DA'/><circle cx='228.2' cy='804.1' r='1.9' fill='#FFF6DA'/><circle cx='245.5' cy='806.0' r='1.9' fill='#FFF6DA'/><circle cx='299.9' cy='807.9' r='1.9' fill='#FFF6DA'/><circle cx='294.5' cy='809.8' r='1.9' fill='#FFF6DA'/><circle cx='383.1' cy='811.7' r='1.9' fill='#FFF6DA'/><circle cx='317.6' cy='813.6' r='1.9' fill='#FFF6DA'/><circle cx='333.5' cy='815.5' r='1.9' fill='#FFF6DA'/><circle cx='416.9' cy='817.4' r='1.9' fill='#FFF6DA'/><circle cx='377.1' cy='819.3' r='1.9' fill='#FFF6DA'/><circle cx='419.9' cy='821.2' r='1.9' fill='#FFF6DA'/><circle cx='383.5' cy='823.1' r='1.9' fill='#FFF6DA'/><g transform='translate(255.6 658.2) scale(1.0417344631734946)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(213.6 616.0) scale(1.1389419714181053)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(286.4 559.8) scale(1.0218503483471748)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(195.5 636.7) scale(1.0698068546540702)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(174.3 584.3) scale(0.9442274711848537)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(297.4 572.8) scale(1.1840170207651477)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(327.6 710.5) scale(1.2383483082745532)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(217.8 477.9) scale(0.9485247630758479)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(184.6 692.1) scale(1.0108739592493536)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(293.9 457.3) scale(0.9732962127074705)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(265.8 492.1) scale(1.1460970300021613)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(261.0 421.4) scale(1.0854665688213307)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><g transform='translate(257.8 606.5) scale(1.1791895527199512)'><path d='M0 4L-9 20L-3 18L0 24L3 18L9 20Z' fill='#C9232B' opacity='.9'/><ellipse cx='-9' cy='-2' rx='10' ry='6' transform='rotate(-22 -9 -2)' fill='#C9232B'/><ellipse cx='9' cy='-2' rx='10' ry='6' transform='rotate(22 9 -2)' fill='#C9232B'/><ellipse cx='-9' cy='-3' rx='7' ry='2.4' transform='rotate(-22 -9 -3)' fill='#fff' opacity='.18'/><circle r='3.6' cy='-1' fill='#8E1219'/></g><circle cx='341.4' cy='714.2' r='9.3' fill='url(#bb0)'/><ellipse cx='338.1' cy='710.5' rx='2.3' ry='1.5' fill='#fff' opacity='.8'/><circle cx='337.7' cy='626.5' r='8.8' fill='url(#bb1)'/><ellipse cx='334.7' cy='623.0' rx='2.2' ry='1.4' fill='#fff' opacity='.8'/><circle cx='267.6' cy='453.3' r='10.9' fill='url(#bb2)'/><ellipse cx='263.8' cy='449.0' rx='2.7' ry='1.7' fill='#fff' opacity='.8'/><circle cx='219.2' cy='669.2' r='10.9' fill='url(#bb0)'/><ellipse cx='215.4' cy='664.8' rx='2.7' ry='1.7' fill='#fff' opacity='.8'/><circle cx='259.3' cy='461.0' r='8.7' fill='url(#bb0)'/><ellipse cx='256.3' cy='457.6' rx='2.2' ry='1.4' fill='#fff' opacity='.8'/><circle cx='284.3' cy='611.0' r='10.6' fill='url(#bb0)'/><ellipse cx='280.7' cy='606.8' rx='2.6' ry='1.7' fill='#fff' opacity='.8'/><circle cx='259.6' cy='721.1' r='10.3' fill='url(#bb1)'/><ellipse cx='256.0' cy='716.9' rx='2.6' ry='1.7' fill='#fff' opacity='.8'/><circle cx='228.3' cy='603.7' r='11.2' fill='url(#bb0)'/><ellipse cx='224.4' cy='599.2' rx='2.8' ry='1.8' fill='#fff' opacity='.8'/><circle cx='215.3' cy='439.1' r='9.9' fill='url(#bb0)'/><ellipse cx='211.9' cy='435.2' rx='2.5' ry='1.6' fill='#fff' opacity='.8'/><circle cx='195.9' cy='568.3' r='10.3' fill='url(#bb0)'/><ellipse cx='192.3' cy='564.2' rx='2.6' ry='1.6' fill='#fff' opacity='.8'/><circle cx='336.0' cy='630.1' r='8.8' fill='url(#bb1)'/><ellipse cx='333.0' cy='626.6' rx='2.2' ry='1.4' fill='#fff' opacity='.8'/><circle cx='255' cy='304' r='60' fill='#FFD98A' opacity='.55' filter='url(#b14)'/><polygon transform='translate(255 304) scale(1.9)' points='0,-18 5,-6 18,-6 8,3 12,16 0,8 -12,16 -8,3 -18,-6 -5,-6' fill='#F6D77E' stroke='#C99A3A' stroke-width='1.2'/><ellipse cx='128.3' cy='934.0' rx='39.0' ry='5.0' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='96.0' y='886.0' width='52.0' height='44.0' fill='#C9A06A'/><polygon points='96.0,886.0 108.6,877.9 160.6,877.9 148.0,886.0' fill='#E3C18C'/><polygon points='148.0,886.0 160.6,877.9 160.6,921.9 148.0,930.0' fill='#8F6B3E'/><rect x='118.4' y='886.0' width='7.3' height='44.0' fill='#B22A2A'/><polygon points='118.4,886.0 131.0,877.9 138.2,877.9 125.6,886.0' fill='#B22A2A' opacity='.92'/><rect x='96.0' y='905.8' width='52.0' height='5.8' fill='#B22A2A' opacity='.0'/><g transform='translate(128.3 882.0)'><ellipse cx='-8.0' cy='-3.6' rx='9.5' ry='5.5' transform='rotate(-25 -8.0 -3.6)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='8.0' cy='-3.6' rx='9.5' ry='5.5' transform='rotate(25 8.0 -3.6)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='4.0' cy='-2.2' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='186.0' cy='950.0' rx='43.5' ry='5.6' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='150.0' y='900.0' width='58.0' height='46.0' fill='#B22A2A'/><polygon points='150.0,900.0 164.0,891.0 222.0,891.0 208.0,900.0' fill='#D44848'/><polygon points='208.0,900.0 222.0,891.0 222.0,937.0 208.0,946.0' fill='#7A1818'/><rect x='174.9' y='900.0' width='8.1' height='46.0' fill='#E3C27A'/><polygon points='174.9,900.0 188.9,891.0 197.1,891.0 183.1,900.0' fill='#E3C27A' opacity='.92'/><rect x='150.0' y='920.7' width='58.0' height='6.5' fill='#E3C27A' opacity='.0'/><g transform='translate(186.0 895.5)'><ellipse cx='-8.9' cy='-4.1' rx='10.6' ry='6.1' transform='rotate(-25 -8.9 -4.1)' fill='#E3C27A' stroke='#00000044' stroke-width='1'/><ellipse cx='8.9' cy='-4.1' rx='10.6' ry='6.1' transform='rotate(25 8.9 -4.1)' fill='#E3C27A' stroke='#00000044' stroke-width='1'/><circle r='4.5' cy='-2.4' fill='#E3C27A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='139.6' cy='972.0' rx='33.0' ry='4.5' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='112.0' y='934.0' width='44.0' height='34.0' fill='#C9A06A'/><polygon points='112.0,934.0 123.2,926.8 167.2,926.8 156.0,934.0' fill='#E3C18C'/><polygon points='156.0,934.0 167.2,926.8 167.2,960.8 156.0,968.0' fill='#8F6B3E'/><rect x='130.9' y='934.0' width='6.2' height='34.0' fill='#B22A2A'/><polygon points='130.9,934.0 142.1,926.8 148.3,926.8 137.1,934.0' fill='#B22A2A' opacity='.92'/><rect x='112.0' y='949.3' width='44.0' height='4.9' fill='#B22A2A' opacity='.0'/><g transform='translate(139.6 930.4)'><ellipse cx='-6.8' cy='-3.1' rx='8.0' ry='4.6' transform='rotate(-25 -6.8 -3.1)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='6.8' cy='-3.1' rx='8.0' ry='4.6' transform='rotate(25 6.8 -3.1)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='3.4' cy='-1.8' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='353.4' cy='954.0' rx='58.5' ry='6.7' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='306.0' y='898.0' width='78.0' height='52.0' fill='#C9A06A'/><polygon points='306.0,898.0 322.8,887.2 400.8,887.2 384.0,898.0' fill='#E3C18C'/><polygon points='384.0,898.0 400.8,887.2 400.8,939.2 384.0,950.0' fill='#8F6B3E'/><rect x='339.5' y='898.0' width='10.9' height='52.0' fill='#B22A2A'/><polygon points='339.5,898.0 356.3,887.2 367.3,887.2 350.5,898.0' fill='#B22A2A' opacity='.92'/><rect x='306.0' y='921.4' width='78.0' height='8.7' fill='#B22A2A' opacity='.0'/><g transform='translate(353.4 892.6)'><ellipse cx='-12.0' cy='-5.5' rx='14.2' ry='8.2' transform='rotate(-25 -12.0 -5.5)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='12.0' cy='-5.5' rx='14.2' ry='8.2' transform='rotate(25 12.0 -5.5)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='6.0' cy='-3.3' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='189.6' cy='904.0' rx='39.0' ry='4.5' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='158.0' y='860.0' width='52.0' height='40.0' fill='#C9A06A'/><polygon points='158.0,860.0 169.2,852.8 221.2,852.8 210.0,860.0' fill='#E3C18C'/><polygon points='210.0,860.0 221.2,852.8 221.2,892.8 210.0,900.0' fill='#8F6B3E'/><rect x='180.4' y='860.0' width='7.3' height='40.0' fill='#B22A2A'/><polygon points='180.4,860.0 191.6,852.8 198.8,852.8 187.6,860.0' fill='#B22A2A' opacity='.92'/><rect x='158.0' y='878.0' width='52.0' height='5.8' fill='#B22A2A' opacity='.0'/><g transform='translate(189.6 856.4)'><ellipse cx='-8.0' cy='-3.6' rx='9.5' ry='5.5' transform='rotate(-25 -8.0 -3.6)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='8.0' cy='-3.6' rx='9.5' ry='5.5' transform='rotate(25 8.0 -3.6)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='4.0' cy='-2.2' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='271.7' cy='912.0' rx='63.0' ry='6.2' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='222.0' y='852.0' width='84.0' height='56.0' fill='#C9A06A'/><polygon points='222.0,852.0 237.4,842.1 321.4,842.1 306.0,852.0' fill='#E3C18C'/><polygon points='306.0,852.0 321.4,842.1 321.4,898.1 306.0,908.0' fill='#8F6B3E'/><rect x='258.1' y='852.0' width='11.8' height='56.0' fill='#B22A2A'/><polygon points='258.1,852.0 273.5,842.1 285.3,842.1 269.9,852.0' fill='#B22A2A' opacity='.92'/><rect x='222.0' y='877.2' width='84.0' height='9.4' fill='#B22A2A' opacity='.0'/><g transform='translate(271.7 847.0)'><ellipse cx='-12.9' cy='-5.9' rx='15.3' ry='8.8' transform='rotate(-25 -12.9 -5.9)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='12.9' cy='-5.9' rx='15.3' ry='8.8' transform='rotate(25 12.9 -5.9)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='6.5' cy='-3.5' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='372.4' cy='909.0' rx='69.0' ry='6.7' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='318.0' y='849.0' width='92.0' height='56.0' fill='#C9A06A'/><polygon points='318.0,849.0 334.8,838.2 426.8,838.2 410.0,849.0' fill='#E3C18C'/><polygon points='410.0,849.0 426.8,838.2 426.8,894.2 410.0,905.0' fill='#8F6B3E'/><rect x='357.6' y='849.0' width='12.9' height='56.0' fill='#B22A2A'/><polygon points='357.6,849.0 374.4,838.2 387.2,838.2 370.4,849.0' fill='#B22A2A' opacity='.92'/><rect x='318.0' y='874.2' width='92.0' height='10.3' fill='#B22A2A' opacity='.0'/><g transform='translate(372.4 843.6)'><ellipse cx='-14.2' cy='-6.4' rx='16.7' ry='9.7' transform='rotate(-25 -14.2 -6.4)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='14.2' cy='-6.4' rx='16.7' ry='9.7' transform='rotate(25 14.2 -6.4)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='7.1' cy='-3.9' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='433.7' cy='884.0' rx='72.0' ry='6.2' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='378.0' y='822.0' width='96.0' height='58.0' fill='#B22A2A'/><polygon points='378.0,822.0 393.4,812.1 489.4,812.1 474.0,822.0' fill='#D44848'/><polygon points='474.0,822.0 489.4,812.1 489.4,870.1 474.0,880.0' fill='#7A1818'/><rect x='419.3' y='822.0' width='13.4' height='58.0' fill='#E3C27A'/><polygon points='419.3,822.0 434.7,812.1 448.1,812.1 432.7,822.0' fill='#E3C27A' opacity='.92'/><rect x='378.0' y='848.1' width='96.0' height='10.8' fill='#E3C27A' opacity='.0'/><g transform='translate(433.7 817.0)'><ellipse cx='-14.8' cy='-6.7' rx='17.5' ry='10.1' transform='rotate(-25 -14.8 -6.7)' fill='#E3C27A' stroke='#00000044' stroke-width='1'/><ellipse cx='14.8' cy='-6.7' rx='17.5' ry='10.1' transform='rotate(25 14.8 -6.7)' fill='#E3C27A' stroke='#00000044' stroke-width='1'/><circle r='7.4' cy='-4.0' fill='#E3C27A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='261.4' cy='976.0' rx='64.5' ry='6.7' fill='#000' opacity='.45' filter='url(#b6)'/><rect x='210.0' y='912.0' width='86.0' height='60.0' fill='#C9A06A'/><polygon points='210.0,912.0 226.8,901.2 312.8,901.2 296.0,912.0' fill='#E3C18C'/><polygon points='296.0,912.0 312.8,901.2 312.8,961.2 296.0,972.0' fill='#8F6B3E'/><rect x='247.0' y='912.0' width='12.0' height='60.0' fill='#B22A2A'/><polygon points='247.0,912.0 263.8,901.2 275.8,901.2 259.0,912.0' fill='#B22A2A' opacity='.92'/><rect x='210.0' y='939.0' width='86.0' height='9.6' fill='#B22A2A' opacity='.0'/><g transform='translate(261.4 906.6)'><ellipse cx='-13.2' cy='-6.0' rx='15.7' ry='9.0' transform='rotate(-25 -13.2 -6.0)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><ellipse cx='13.2' cy='-6.0' rx='15.7' ry='9.0' transform='rotate(25 13.2 -6.0)' fill='#B22A2A' stroke='#00000044' stroke-width='1'/><circle r='6.6' cy='-3.6' fill='#B22A2A' stroke='#00000055' stroke-width='1'/></g><ellipse cx='410' cy='945' rx='100' ry='20' fill='#000' opacity='.35' filter='url(#b6)'/><g><ellipse cx='410' cy='918' rx='88' ry='36' fill='url(#cat)'/><ellipse cx='400' cy='930' rx='64' ry='18' fill='#F0D4A8' opacity='.8'/><path d='M338 928Q320 950 360 952Q400 954 430 948' fill='none' stroke='#E39A52' stroke-width='14' stroke-linecap='round'/><ellipse cx='345' cy='926' rx='30' ry='24' fill='#E08F48'/><polygon points='326,910 322,888 344,904' fill='#C97A38'/><polygon points='350,904 362,888 366,912' fill='#C97A38'/><path d='M334 928q6 4 12 0M352 926q6 4 11 0' stroke='#3B2412' stroke-width='2' fill='none'/><ellipse cx='340' cy='936' rx='5' ry='3.5' fill='#F4C6B0'/></g><g><rect x='-90' y='728' width='190' height='260' rx='26' fill='url(#chairG)'/><rect x='-90' y='728' width='190' height='260' rx='26' fill='#FFB060' opacity='.12'/></g><path d='M-70 712Q20 700 100 780Q112 880 96 1000Q70 1030 40 1018Q-10 1030 -70 1010Z' fill='url(#knit1)'/><path d='M-70 712Q20 700 100 780Q112 880 96 1000Q70 1030 40 1018Q-10 1030 -70 1010Z' filter='url(#fabric)' opacity='.5'/><path d='M-60 730Q-30 860 -50 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M-40 730Q-10 860 -28 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M-20 730Q10 860 -6 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M0 730Q30 860 16 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M20 730Q50 860 38 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M40 730Q70 860 60 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><path d='M60 730Q90 860 82 1005' fill='none' stroke='#2B1B10' stroke-opacity='.25' stroke-width='6'/><rect x='664' y='744' width='190' height='310' rx='28' fill='url(#chairG)'/><rect x='664' y='744' width='60' height='310' rx='28' fill='#FFB060' opacity='.15'/><ellipse cx='620' cy='1090' rx='260' ry='26' fill='#000' opacity='.35' filter='url(#b6)'/><path d='M860 760L700 786Q650 860 585 960Q500 1022 412 1044Q408 1062 436 1076Q520 1082 640 1100Q720 1112 860 1130Z' fill='url(#knit2)'/><path d='M860 760L700 786Q650 860 585 960Q500 1022 412 1044Q408 1062 436 1076Q520 1082 640 1100Q720 1112 860 1130Z' filter='url(#fabric)' opacity='.55'/><path d='M780 780Q700 900 650 1090' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M740 784Q670 908 622 1093' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M700 788Q640 916 594 1096' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M660 792Q610 924 566 1099' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M620 796Q580 932 538 1102' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M580 800Q550 940 510 1105' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M540 804Q520 948 482 1108' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M500 808Q490 956 454 1111' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><path d='M460 812Q460 964 426 1114' fill='none' stroke='#1E140C' stroke-opacity='.22' stroke-width='7'/><rect x='1018' y='500' width='6' height='400' fill='#1A130E'/><polygon points='980,500 1060,500 1046,430 994,430' fill='#F3DDA4'/><ellipse cx='1020' cy='520' rx='120' ry='90' fill='#FFC060' opacity='.35' filter='url(#b40)'/></g></g><rect width='1600' height='900' fill='url(#vig)'/></svg>`;
const xmasSvgUrl = (svg) => 'url("data:image/svg+xml;utf8,' + encodeURIComponent(svg) + '")';
const xmasPhotoUrl = (u) => 'url("' + u + '")';
const XMAS_BG_P = CHRISTMAS_BG_PHOTO ? xmasPhotoUrl(CHRISTMAS_BG_PHOTO) : xmasSvgUrl(CHRISTMAS_SCENE_PORTRAIT);
const XMAS_BG_L = CHRISTMAS_BG_PHOTO ? xmasPhotoUrl(CHRISTMAS_BG_PHOTO) : xmasSvgUrl(CHRISTMAS_SCENE_LANDSCAPE);
const CHRISTMAS_CSS = `
      /* ============ Paleta: rojo vino, crema y dorado (alto contraste) ============ */
      .ch-root {
        --bg: #3A0A10;
        --surface: rgba(72,14,23,0.90);
        --surface-2: rgba(92,21,32,0.93);
        --border: #8F3740;
        --text: #FFF6EA;
        --text-dim: #F1DAD1;
        --text-faint: #DDBDB5;
        --gold: #E8C77A;
        --gold-dim: #A5843F;
        --green: #A4E0AF;
        --rust: #FFB3B8;
        --red: #C0353C;
        --red-dim: #7A1822;
        --pine: #2F7351;
        isolation: isolate;
        background: var(--bg);
      }
      html, body { background: #3A0A10; }

      /* ============ Fondo de TODA la página: sala navideña ============ */
      .ch-root::before {
        content: ""; position: fixed; inset: 0; z-index: -1; pointer-events: none;
        background-image:
          linear-gradient(180deg, rgba(22,3,6,0.55) 0%, rgba(22,3,6,0.22) 38%, rgba(22,3,6,0.30) 100%),
          ${XMAS_BG_P};
        background-repeat: no-repeat, no-repeat;
        background-size: 100% 100%, cover;
        background-position: 0 0, center bottom;
      }
      @media (min-width: 700px) {
        .ch-root::before {
          background-image:
            linear-gradient(180deg, rgba(22,3,6,0.50) 0%, rgba(22,3,6,0.18) 40%, rgba(22,3,6,0.26) 100%),
            ${XMAS_BG_L};
        }
      }
      .ch-root::after { content: none; }

      /* Los textos que quedan directo sobre el fondo llevan una sombra suave para leerse siempre */
      .ch-section-title, .ch-main h1, .ch-main h2, .ch-greet { text-shadow: 0 1px 10px rgba(18,2,5,0.75); }

      /* ============ Encabezado rojo con guirnalda de luces ============ */
      .ch-header {
        background: linear-gradient(180deg, rgba(138,27,37,0.97), rgba(104,16,26,0.97));
        border-bottom-color: transparent;
        border-image: linear-gradient(90deg, var(--red-dim), var(--gold-dim) 50%, var(--pine)) 1;
      }
      .ch-logo-mark { box-shadow: 0 0 22px rgba(232,199,122,0.30); }
      .ch-logo-name::after {
        content: ""; display: inline-block; width: 14px; height: 14px; margin-left: 8px;
        vertical-align: -1px; background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg stroke='%23E8C77A' stroke-width='1.5' stroke-linecap='round' fill='none'%3E%3Cpath d='M12 2V22M3.34 7L20.66 17M3.34 17L20.66 7'/%3E%3Cpath d='M9.6 3.9L12 6.3L14.4 3.9M9.6 20.1L12 17.7L14.4 20.1M4.2 10.4L7.3 9.3L6.6 6.2M19.8 13.6L16.7 14.7L17.4 17.8M4.2 13.6L7.3 14.7L6.6 17.8M19.8 10.4L16.7 9.3L17.4 6.2'/%3E%3C/g%3E%3C/svg%3E") center / contain no-repeat;
      }
      .ch-header::after {
        content: ""; position: absolute; left: 0; right: 0; bottom: -7px; height: 7px; pointer-events: none;
        background-image:
          radial-gradient(circle at 4px 3.5px, rgba(232,199,122,0.95) 0 1.4px, transparent 2.6px),
          radial-gradient(circle at 14px 3.5px, rgba(255,150,150,0.95) 0 1.4px, transparent 2.6px),
          radial-gradient(circle at 24px 3.5px, rgba(140,210,160,0.95) 0 1.4px, transparent 2.6px);
        background-size: 28px 7px; background-repeat: repeat-x;
        animation: ch-lights 4s ease-in-out infinite alternate;
      }
      @keyframes ch-lights { from { opacity: 0.55; } to { opacity: 1; } }

      /* ============ Títulos de sección con arbolito ============ */
      .ch-section-title::after {
        content: ""; display: inline-block; width: 20px; height: 20px; margin-left: 9px;
        vertical-align: -3px; background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpolygon points='12,3.5 17.5,11 14.8,11 19.5,17.5 4.5,17.5 9.2,11 6.5,11' fill='%233F9166'/%3E%3Cpolygon points='12,6 15,10.5 9,10.5' fill='%2358AE80' fill-opacity='.55'/%3E%3Crect x='10.6' y='17.5' width='2.8' height='3' rx='.6' fill='%237A5638'/%3E%3Ccircle cx='12' cy='2.8' r='1.7' fill='%23E3C27A'/%3E%3Ccircle cx='9.5' cy='14.5' r='.8' fill='%23E3C27A'/%3E%3Ccircle cx='14.8' cy='13' r='.8' fill='%23FF8A8A'/%3E%3Ccircle cx='12' cy='9' r='.7' fill='%23FF8A8A'/%3E%3C/svg%3E") center / contain no-repeat;
      }

      /* ============ Saldo ============ */
      .ch-hero-points {
        position: relative; overflow: hidden;
        border-color: rgba(232,199,122,0.45);
        background: linear-gradient(165deg, #86202B, var(--surface));
      }
      .ch-hero-points::after {
        content: ""; position: absolute; top: 16px; right: 18px; width: 30px; height: 30px;
        background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg stroke='%23FFF6EA' stroke-width='1.5' stroke-linecap='round' fill='none'%3E%3Cpath d='M12 2V22M3.34 7L20.66 17M3.34 17L20.66 7'/%3E%3Cpath d='M9.6 3.9L12 6.3L14.4 3.9M9.6 20.1L12 17.7L14.4 20.1M4.2 10.4L7.3 9.3L6.6 6.2M19.8 13.6L16.7 14.7L17.4 17.8M4.2 13.6L7.3 14.7L6.6 17.8M19.8 10.4L16.7 9.3L17.4 6.2'/%3E%3C/g%3E%3C/svg%3E") center / contain no-repeat; opacity: 0.45; pointer-events: none;
      }
      .ch-hero-points::before {
        content: ""; position: absolute; top: 30px; right: 66px; width: 2px; height: 2px; border-radius: 50%;
        background: #F3DDA4; pointer-events: none;
        box-shadow: -14px 10px 0 0 rgba(243,221,164,0.6), -28px -3px 0 0 rgba(243,221,164,0.45);
      }
      .ch-progress-fill { background: linear-gradient(90deg, #C9A24F, #F3DDA4); }
      .ch-points-num { text-shadow: 0 0 24px rgba(232,199,122,0.25); }

      /* ============ Tarjetas ============ */
      .ch-card, .ch-reward-card, .ch-product-card, .ch-promo-card { position: relative; }
      .ch-card::after, .ch-reward-card::after, .ch-product-card::after {
        content: ""; position: absolute; top: 8px; right: 8px; width: 26px; height: 26px;
        background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg stroke='%23FFF6EA' stroke-width='1.5' stroke-linecap='round' fill='none'%3E%3Cpath d='M12 2V22M3.34 7L20.66 17M3.34 17L20.66 7'/%3E%3Cpath d='M9.6 3.9L12 6.3L14.4 3.9M9.6 20.1L12 17.7L14.4 20.1M4.2 10.4L7.3 9.3L6.6 6.2M19.8 13.6L16.7 14.7L17.4 17.8M4.2 13.6L7.3 14.7L6.6 17.8M19.8 10.4L16.7 9.3L17.4 6.2'/%3E%3C/g%3E%3C/svg%3E") center / contain no-repeat; opacity: 0.10; pointer-events: none;
      }
      /* La promo va en verde pino con filo dorado para separarse del rojo */
      .ch-promo-card {
        background: linear-gradient(135deg, #14392A, #0F2A1F);
        border-color: var(--gold-dim);
      }
      .ch-promo-card::after {
        content: ""; position: absolute; top: 10px; right: 12px; width: 52px; height: 52px;
        background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg stroke='%23FFF6EA' stroke-width='1.5' stroke-linecap='round' fill='none'%3E%3Cpath d='M12 2V22M3.34 7L20.66 17M3.34 17L20.66 7'/%3E%3Cpath d='M9.6 3.9L12 6.3L14.4 3.9M9.6 20.1L12 17.7L14.4 20.1M4.2 10.4L7.3 9.3L6.6 6.2M19.8 13.6L16.7 14.7L17.4 17.8M4.2 13.6L7.3 14.7L6.6 17.8M19.8 10.4L16.7 9.3L17.4 6.2'/%3E%3C/g%3E%3C/svg%3E") center / contain no-repeat; opacity: 0.18; pointer-events: none;
      }
      .ch-quick-btn, .ch-model-tab, .ch-pay-option { background: var(--surface); }
      .ch-model-tab.ch-model-tab-active { background: var(--gold); color: #14150F; border-color: var(--gold-dim); }
      .ch-pay-option.ch-pay-option-active { background: rgba(232,199,122,0.16); border-color: var(--gold); }
      .ch-product-art, .ch-reward-art, .ch-model-reference { background: var(--surface-2); }

      /* ============ Barra de navegación / barra lateral en rojo ============ */
      .ch-bottom-nav {
        background: linear-gradient(180deg, rgba(122,22,32,0.98), rgba(96,14,24,0.98));
        border-top-color: var(--gold-dim);
      }
      .ch-bottom-item { position: relative; }
      .ch-bottom-item.active::after {
        content: ""; position: absolute; top: -9px; left: 50%; transform: translateX(-50%);
        width: 20px; height: 2px; border-radius: 2px; background: var(--gold);
        box-shadow: 0 0 10px rgba(232,199,122,0.7);
      }
      @media (min-width: 900px) {
        .ch-bottom-nav {
          background: linear-gradient(90deg, rgba(122,22,32,0.98), rgba(92,13,23,0.98));
          border-right-color: var(--gold-dim);
        }
        .ch-bottom-item.active::after {
          top: 22%; bottom: 22%; left: 0; width: 2px; height: auto; transform: none;
        }
      }

      /* ============ Menú lateral, ventanas y campos ============ */
      .ch-side-panel { background: #6A101A; }
      .ch-modal { background: #5F0D17; }
      .ch-input { background: rgba(32,4,9,0.55); }
      .ch-side-backdrop, .ch-modal-backdrop { background: rgba(20,2,5,0.78); }
      .ch-side-link { border-bottom-color: var(--border); }

      /* ============ Verificación de edad ============ */
      .ch-agegate { position: relative; overflow: hidden; }
      .ch-agegate::before {
        content: ""; position: absolute; top: 18px; left: 18px; width: 54px; height: 54px;
        background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg stroke='%23FFF6EA' stroke-width='1.5' stroke-linecap='round' fill='none'%3E%3Cpath d='M12 2V22M3.34 7L20.66 17M3.34 17L20.66 7'/%3E%3Cpath d='M9.6 3.9L12 6.3L14.4 3.9M9.6 20.1L12 17.7L14.4 20.1M4.2 10.4L7.3 9.3L6.6 6.2M19.8 13.6L16.7 14.7L17.4 17.8M4.2 13.6L7.3 14.7L6.6 17.8M19.8 10.4L16.7 9.3L17.4 6.2'/%3E%3C/g%3E%3C/svg%3E") center / contain no-repeat; opacity: 0.16; pointer-events: none;
      }
      .ch-agegate::after {
        content: ""; position: absolute; top: 40px; right: 26px; width: 34px; height: 34px;
        background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg stroke='%23E8C77A' stroke-width='1.5' stroke-linecap='round' fill='none'%3E%3Cpath d='M12 2V22M3.34 7L20.66 17M3.34 17L20.66 7'/%3E%3Cpath d='M9.6 3.9L12 6.3L14.4 3.9M9.6 20.1L12 17.7L14.4 20.1M4.2 10.4L7.3 9.3L6.6 6.2M19.8 13.6L16.7 14.7L17.4 17.8M4.2 13.6L7.3 14.7L6.6 17.8M19.8 10.4L16.7 9.3L17.4 6.2'/%3E%3C/g%3E%3C/svg%3E") center / contain no-repeat; opacity: 0.25; pointer-events: none;
      }
      .ch-agegate .ch-logo-mark { box-shadow: 0 0 46px rgba(232,199,122,0.32); }

      /* ============ Menú de direcciones de Google (vive fuera de .ch-root) ============ */
      .pac-container { background-color: #5F0D17 !important; border-color: #8F3740 !important; }
      .pac-item { color: #FFF6EA !important; background-color: #5F0D17 !important; border-top-color: #8F3740 !important; }
      .pac-item:hover, .pac-item-selected { background-color: #7A1822 !important; }
      .pac-item-query { color: #FFF6EA !important; }
      .pac-matched { color: #E8C77A !important; }
      .pac-item span:not(.pac-item-query):not(.pac-matched) { color: #DDBDB5 !important; }

      @media (prefers-reduced-motion: reduce) {
        .ch-header::after { animation: none; }
      }
`;

/* ============================================================================
   ESTILOS
============================================================================ */
function GlobalStyle() {
  return (
    <style>{`
      @import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600&family=Inter:wght@400;500;600;700&display=swap');

      .ch-root {
        --bg: #0E1210;
        --surface: #161B18;
        --surface-2: #1D2420;
        --border: #2B332D;
        --text: #F3F1EA;
        --text-dim: #9BA79E;
        --text-faint: #67716A;
        --gold: #D4AF6A;
        --gold-dim: #8A7346;
        --green: #7FB88A;
        --rust: #C4785F;
        --radius-s: 10px;
        --radius-m: 16px;
        --radius-l: 22px;
        font-family: 'Inter', -apple-system, sans-serif;
        background: var(--bg);
        color: var(--text);
        min-height: 100vh;
        max-width: 480px;
        margin: 0 auto;
        position: relative;
        padding-bottom: 84px;
        box-sizing: border-box;
      }
      .ch-root * { box-sizing: border-box; }
      .ch-serif { font-family: 'Fraunces', serif; }
      .ch-main { padding: 0 18px; }
      .ch-btn {
        display: inline-flex; align-items: center; justify-content: center; gap: 8px;
        border-radius: 999px; border: none; cursor: pointer;
        font-family: 'Inter', sans-serif; font-weight: 600; font-size: 14.5px;
        padding: 13px 22px; transition: transform .12s ease, opacity .12s ease;
        text-decoration: none;
      }
      .ch-btn:active { transform: scale(0.97); }
      .ch-btn-primary { background: var(--gold); color: #14150F; }
      .ch-btn-primary:hover { opacity: 0.92; }
      .ch-btn-secondary { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); }
      .ch-btn-ghost { background: transparent; color: var(--text-dim); border: 1px solid var(--border); }
      .ch-btn-block { width: 100%; }
      .ch-btn:disabled { opacity: 0.4; cursor: not-allowed; }

      .ch-card {
        background: var(--surface); border: 1px solid var(--border);
        border-radius: var(--radius-m); padding: 18px;
      }

      .ch-header {
        position: sticky; top: 0; z-index: 20; background: rgba(14,18,16,0.92);
        backdrop-filter: blur(10px); border-bottom: 1px solid var(--border);
        padding: 14px 18px; display: flex; align-items: center; justify-content: space-between;
      }
      .ch-logo { display: flex; align-items: center; gap: 9px; }
      .ch-logo-mark {
        width: 30px; height: 30px; border-radius: 8px; background: var(--gold);
        display: flex; align-items: center; justify-content: center; color: #14150F; font-weight: 700; font-size: 14px;
      }
      .ch-logo-name { font-family: 'Fraunces', serif; font-size: 17px; letter-spacing: 0.2px; color: var(--text); }
      .ch-greet { font-size: 12.5px; color: var(--text-dim); }

      .ch-bottom-nav {
        position: fixed; bottom: 0; left: 50%; transform: translateX(-50%);
        width: 100%; max-width: 480px; background: rgba(22,27,24,0.96); backdrop-filter: blur(10px);
        border-top: 1px solid var(--border); display: flex; z-index: 30;
        padding: 8px 6px calc(8px + env(safe-area-inset-bottom));
      }
      .ch-bottom-item {
        flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px;
        background: none; border: none; color: var(--text-faint); font-size: 9.5px;
        font-family: 'Inter', sans-serif; cursor: pointer; padding: 4px 2px;
      }
      .ch-bottom-item.active { color: var(--gold); }

      .ch-hero-points {
        background: linear-gradient(165deg, var(--surface-2), var(--surface));
        border: 1px solid var(--border); border-radius: var(--radius-l);
        padding: 26px 22px; margin-top: 18px;
      }
      .ch-points-num { font-family: 'Fraunces', serif; font-size: 48px; line-height: 1; font-weight: 500; letter-spacing: -0.5px; }
      .ch-progress-track { height: 8px; background: var(--surface); border: 1px solid var(--border); border-radius: 999px; overflow: hidden; margin: 14px 0 10px; }
      .ch-progress-fill { height: 100%; background: var(--gold); border-radius: 999px; transition: width .5s ease; }

      .ch-quick-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 18px; }
      .ch-quick-btn {
        background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-m);
        padding: 16px 14px; display: flex; flex-direction: column; gap: 10px; align-items: flex-start;
        cursor: pointer; color: var(--text); font-family: 'Inter'; font-size: 13.5px; font-weight: 600;
      }

      .ch-section-title { font-family: 'Fraunces', serif; font-size: 20px; margin: 30px 0 4px; }
      .ch-section-sub { color: var(--text-dim); font-size: 13.5px; margin-bottom: 16px; }

      .ch-promo-card {
        background: linear-gradient(135deg, #2A2115, var(--surface));
        border: 1px solid var(--gold-dim); border-radius: var(--radius-m); padding: 18px; margin-top: 16px;
      }
      .ch-eyebrow { color: var(--gold); font-size: 11.5px; font-weight: 600; letter-spacing: 0.3px; margin-bottom: 6px; }

      .ch-activity-row { display: flex; align-items: center; gap: 12px; padding: 13px 0; border-bottom: 1px solid var(--border); }
      .ch-activity-row:last-child { border-bottom: none; }
      .ch-activity-icon { width: 34px; height: 34px; border-radius: 999px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
      .ch-activity-amt { font-family: 'Fraunces', serif; font-size: 15.5px; margin-left: auto; }

      .ch-reward-card { display: flex; gap: 14px; padding: 16px; border: 1px solid var(--border); border-radius: var(--radius-m); background: var(--surface); margin-bottom: 12px; }
      .ch-reward-art { width: 56px; height: 56px; border-radius: var(--radius-s); background: var(--surface-2); display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
      .ch-tag { font-size: 11px; padding: 3px 9px; border-radius: 999px; font-weight: 600; display: inline-block; }
      .ch-tag-available { background: rgba(127,184,138,0.15); color: var(--green); }
      .ch-tag-almost { background: rgba(212,175,106,0.15); color: var(--gold); }
      .ch-tag-redeemed { background: var(--surface-2); color: var(--text-dim); }
      .ch-tag-unavailable { background: var(--surface-2); color: var(--text-faint); }

      .ch-product-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 16px; }
      .ch-product-card { border: 1px solid var(--border); border-radius: var(--radius-m); background: var(--surface); overflow: hidden; cursor: pointer; text-align: left; }
      .ch-product-art { height: 92px; background: var(--surface-2); display: flex; align-items: center; justify-content: center; }

      .ch-model-reference {
        height: 240px; border-radius: var(--radius-m); overflow: hidden; background: var(--surface-2);
        display: flex; align-items: center; justify-content: center; margin-top: 14px;
      }
      .ch-model-reference img { width: 100%; height: 100%; object-fit: contain; display: block; }
      .ch-model-reference-placeholder {
        display: flex; flex-direction: column; align-items: center; gap: 6px;
        color: var(--text-faint); font-size: 11.5px;
      }
      .ch-flavor-list {
        border: 1px solid var(--border); border-radius: var(--radius-m); background: var(--surface);
        overflow: hidden; margin-top: 10px;
      }
      .ch-flavor-row {
        display: flex; align-items: center; justify-content: space-between; gap: 12px;
        padding: 12px 14px; border-bottom: 1px solid var(--border);
      }
      .ch-flavor-row:last-child { border-bottom: none; }

      /* Los <button> NO heredan el color de letra por sí solos: el navegador los
         pinta en negro, que sobre el fondo oscuro no se lee (pasaba en las barras
         de "Modelos/Sabores más vendidos", entre otras). :where() deja esta regla
         con la prioridad mínima, así cualquier botón con su propio color (los
         .ch-btn, los dorados, etc.) sigue exactamente igual. */
      :where(.ch-root) button { color: inherit; }

      .ch-promo-model-card {
        display: flex; align-items: center; gap: 12px; width: 100%; padding: 12px 14px;
        border: 1px solid var(--border); border-radius: var(--radius-m); background: var(--surface);
        cursor: pointer; text-align: left; font-family: inherit; color: inherit;
      }
      .ch-product-body { padding: 12px; }

      .ch-model-tabs { display: flex; gap: 8px; overflow-x: auto; margin-top: 16px; padding-bottom: 4px; -webkit-overflow-scrolling: touch; }
      .ch-model-tabs::-webkit-scrollbar { display: none; }
      .ch-model-tabs-wrap { position: relative; }
      .ch-model-tabs-arrow {
        display: none; position: absolute; top: 50%; transform: translateY(-50%);
        width: 30px; height: 30px; border-radius: 999px; border: 1px solid var(--border);
        background: var(--surface); color: var(--text-dim); align-items: center; justify-content: center;
        cursor: pointer; z-index: 2; box-shadow: 0 2px 6px rgba(0,0,0,0.25);
      }
      .ch-model-tabs-arrow:hover { background: var(--gold); color: #14150F; border-color: var(--gold-dim); }
      .ch-model-tabs-arrow-left { left: -4px; }
      .ch-model-tabs-arrow-right { right: -4px; }
      /* Solo en pantallas con mouse (desktop): en touch (celular/tablet) ya se
         desliza con el dedo, así que las flechas solo estorbarían. */
      @media (hover: hover) and (pointer: fine) {
        .ch-model-tabs-wrap:hover .ch-model-tabs-arrow { display: flex; }
      }
      .ch-model-tabs-wrap-always .ch-model-tabs-arrow { display: flex; }
      .ch-model-tabs-wrap-always .ch-model-tabs { margin-top: 0; }
      .ch-model-tab {
        flex: 0 0 auto; display: flex; align-items: center; gap: 6px;
        padding: 9px 14px; border-radius: 999px; border: 1px solid var(--border);
        background: var(--surface); color: var(--text-dim); font-family: 'Inter', sans-serif;
        font-size: 12.5px; font-weight: 600; white-space: nowrap; cursor: pointer;
      }
      .ch-model-tab-active { background: var(--gold); color: #14150F; border-color: var(--gold-dim); }
      .ch-model-tab-badge {
        background: var(--rust); color: #fff; border-radius: 999px; font-size: 10px;
        min-width: 17px; height: 17px; padding: 0 4px; display: flex; align-items: center; justify-content: center;
      }

      .ch-input-group { margin-bottom: 14px; }
      .ch-label { font-size: 13px; color: var(--text-dim); margin-bottom: 6px; display: block; }
      .ch-input {
        width: 100%; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-s);
        padding: 13px 14px; color: var(--text); font-size: 14.5px; font-family: 'Inter';
      }
      .ch-input:focus { outline: 2px solid var(--gold); outline-offset: 1px; border-color: transparent; }
      .ch-textarea { resize: vertical; min-height: 76px; font-family: 'Inter'; line-height: 1.5; }

      .ch-pay-option {
        display: flex; align-items: center; gap: 12px; padding: 13px 14px; margin-bottom: 10px;
        border: 1px solid var(--border); border-radius: var(--radius-s); background: var(--surface); cursor: pointer;
      }
      .ch-pay-option-active { border-color: var(--gold); background: rgba(197,161,90,0.08); }
      .ch-pay-option-icon {
        width: 36px; height: 36px; border-radius: 999px; background: var(--surface-2);
        display: flex; align-items: center; justify-content: center; flex: 0 0 auto; color: var(--gold);
      }
      .ch-pay-radio {
        width: 18px; height: 18px; border-radius: 999px; border: 1.5px solid var(--border); flex: 0 0 auto; background: transparent;
      }
      .ch-pay-radio-active { border-color: var(--gold); background: var(--gold); box-shadow: inset 0 0 0 3px var(--surface); }

      .ch-agegate {
        min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; justify-content: center;
        align-items: center; text-align: center; padding: 32px 24px; box-sizing: border-box;
      }

      .ch-modal-backdrop { position: fixed; inset: 0; background: rgba(6,8,7,0.72); display: flex; align-items: flex-end; justify-content: center; z-index: 60; }
      .ch-modal { width: 100%; max-width: 480px; background: var(--surface); border: 1px solid var(--border); border-radius: 22px 22px 0 0; padding: 26px 22px calc(26px + env(safe-area-inset-bottom)); animation: ch-slide-up .22s ease; }
      @keyframes ch-slide-up { from { transform: translateY(24px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }

      .ch-toast {
        position: fixed; bottom: 96px; left: 50%; transform: translateX(-50%);
        background: var(--text); color: #14150F; padding: 11px 20px; border-radius: 999px;
        font-size: 13.5px; font-weight: 600; z-index: 80; animation: ch-fade .2s ease;
      }
      @keyframes ch-fade { from { opacity: 0; transform: translate(-50%, 6px); } to { opacity: 1; transform: translate(-50%, 0); } }

      .ch-cart-bar {
        position: fixed; bottom: 78px; left: 50%; transform: translateX(-50%);
        width: calc(100% - 36px); max-width: 444px; background: var(--gold); color: #14150F;
        border: none; border-radius: 999px; padding: 13px 16px; display: flex; align-items: center; gap: 10px;
        cursor: pointer; z-index: 40; box-shadow: 0 10px 30px rgba(0,0,0,0.35); font-family: 'Inter';
      }
      .ch-cart-bar-count {
        width: 24px; height: 24px; border-radius: 999px; background: #14150F; color: var(--gold);
        display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 700; flex-shrink: 0;
      }

      .ch-locked { text-align: center; padding: 64px 20px; }

      /* Menú lateral: vive fuera del <header> (el header tiene backdrop-filter,
         que convierte al header en el bloque contenedor de cualquier hijo
         position:fixed — por eso el panel quedaba recortado a la altura del
         header y los enlaces se veían "flotando" encima de la página).
         Fondo sólido, z-index por encima de la barra inferior y scroll propio. */
      .ch-side-menu { position: fixed; inset: 0; z-index: 90; }
      .ch-side-backdrop { position: absolute; inset: 0; background: rgba(6,8,7,0.78); backdrop-filter: blur(2px); }
      .ch-side-shell { position: absolute; inset: 0; max-width: 480px; margin: 0 auto; pointer-events: none; }
      .ch-side-panel {
        pointer-events: auto;
        position: absolute; top: 0; right: 0; bottom: 0; width: 80%; max-width: 320px;
        background: #161B18; background-color: var(--surface, #161B18);
        border-left: 1px solid var(--border);
        padding: 20px 22px calc(24px + env(safe-area-inset-bottom));
        overflow-y: auto; -webkit-overflow-scrolling: touch;
        box-shadow: -20px 0 44px rgba(0,0,0,0.6);
        animation: ch-side-in .18s ease-out;
      }
      @keyframes ch-side-in { from { transform: translateX(14px); opacity: 0.4; } to { transform: none; opacity: 1; } }
      @media (prefers-reduced-motion: reduce) { .ch-side-panel { animation: none; } }
      .ch-side-link { display: flex; align-items: center; gap: 12px; padding: 13px 4px; color: var(--text); font-size: 15px; cursor: pointer; border-bottom: 1px solid var(--border); background: none; border-top: none; border-left: none; border-right: none; width: 100%; text-align: left; }
      .ch-side-link:hover { color: var(--gold); }

      a.ch-link-plain { color: var(--text); text-decoration: none; }

      @media (min-width: 640px) and (max-width: 899px) {
        .ch-root { max-width: 480px; box-shadow: 0 0 60px rgba(0,0,0,0.4); }
      }

      /* ------------------------------------------------------------------
         MODO ESCRITORIO (>= 900px)
         El teléfono sigue siendo la prioridad (ahí llega la mayoría del
         tráfico) y el HTML de arriba es el mismo: aquí solo se reacomoda.
         La barra inferior se convierte en un panel lateral fijo, el
         contenido usa el ancho extra en más columnas, y los modales /
         hojas inferiores se centran como diálogos en vez de deslizarse
         desde abajo.
      ------------------------------------------------------------------ */
      @media (min-width: 900px) {
        html, body { background: var(--bg, #0E1210); }

        .ch-root {
          max-width: 1180px;
          min-height: 100vh;
          padding-bottom: 40px;
          padding-left: 232px;
          box-shadow: none;
        }

        .ch-main { padding: 0 40px 0 32px; max-width: 900px; }

        .ch-header { padding: 18px 40px 18px 32px; }

        /* Barra inferior -> panel lateral fijo a la izquierda */
        .ch-bottom-nav {
          top: 0; left: 0; bottom: 0; right: auto; transform: none;
          width: 232px; max-width: 232px; height: 100vh;
          flex-direction: column; justify-content: flex-start; align-items: stretch;
          gap: 4px; padding: 92px 14px 24px;
          border-top: none; border-right: 1px solid var(--border);
          background: rgba(22,27,24,0.98);
        }
        .ch-bottom-item {
          flex-direction: row; justify-content: flex-start; gap: 12px;
          font-size: 13.5px; padding: 11px 14px; border-radius: var(--radius-s);
        }
        .ch-bottom-item.active { background: var(--surface-2); }

        /* Menú lateral / carrito / toast: ya no hace falta centrarlos en 480px */
        .ch-side-shell { max-width: 100%; }
        .ch-cart-bar { left: auto; right: 40px; transform: none; bottom: 28px; max-width: 380px; }

        /* Modales como diálogo centrado, no como hoja inferior */
        .ch-modal-backdrop { align-items: center; }
        .ch-modal {
          max-width: 440px; border-radius: var(--radius-l);
          animation: ch-modal-in .18s ease;
        }
        @keyframes ch-modal-in { from { transform: translateY(10px); opacity: 0; } to { transform: none; opacity: 1; } }

        /* Más columnas donde hay espacio de sobra */
        .ch-product-grid { grid-template-columns: repeat(3, 1fr); }
        .ch-quick-grid { grid-template-columns: repeat(4, 1fr); }
      }

      @media (min-width: 1280px) {
        .ch-root { padding-left: 260px; }
        .ch-bottom-nav { width: 260px; max-width: 260px; }
        .ch-main { max-width: 980px; }
        .ch-product-grid { grid-template-columns: repeat(4, 1fr); }
      }

      /* Menú de sugerencias de direcciones de Google (Autocomplete). Google lo
         inyecta directo en <body>, FUERA de .ch-root — por eso no puede leer
         las variables --surface/--border/--text/etc. (esas solo existen
         dentro de .ch-root) y se veía transparente con texto invisible.
         Aquí usamos los colores del tema en directo (mismos valores que
         --surface #161B18, --surface-2 #1D2420, --border #2B332D,
         --text #F3F1EA, --text-faint #67716A, --gold #D4AF6A) para que se
         vea bien sin depender de esas variables. También quitamos el icono
         problemático de cada sugerencia. */
      .pac-container {
        z-index: 20000 !important;
        background-color: #161B18 !important;
        border: 1px solid #2B332D !important;
        border-radius: 10px !important;
        box-shadow: 0 8px 24px rgba(0,0,0,0.45) !important;
        font-family: 'Inter', sans-serif !important;
        margin-top: 4px !important;
        overflow: hidden !important;
      }
      .pac-item {
        padding: 10px 12px !important;
        font-size: 13px !important;
        line-height: 1.4 !important;
        color: #F3F1EA !important;
        background-color: #161B18 !important;
        border-top: 1px solid #2B332D !important;
        cursor: pointer !important;
      }
      .pac-item:first-child { border-top: none !important; }
      .pac-item:hover, .pac-item-selected {
        background-color: #1D2420 !important;
      }
      .pac-item-query {
        color: #F3F1EA !important;
        font-size: 13px !important;
      }
      .pac-matched { color: #D4AF6A !important; font-weight: 600 !important; }
      .pac-item span:not(.pac-item-query):not(.pac-matched) { color: #67716A !important; }
      .pac-icon { display: none !important; }
      ${CHRISTMAS_THEME ? CHRISTMAS_CSS : ""}
    `}</style>
  );
}

/* ============================================================================
   HEADER + NAV
============================================================================ */
function Header({ currentUser, onNav, onLogin, setMenuOpen, onSecretAdmin }) {
  // Puerta oculta: 5 toques al logo en menos de 2.5s abren el acceso de
  // administrador. Nunca interfiere con el toque normal (que sigue llevando
  // a inicio) — solo se activa si alguien toca deliberadamente varias veces
  // seguidas, cosa que un cliente normal jamás hace por accidente.
  const tapTimes = useRef([]);
  function handleLogoTap() {
    const now = Date.now();
    tapTimes.current = [...tapTimes.current, now].filter((t) => now - t < 2500);
    if (tapTimes.current.length >= 5) {
      tapTimes.current = [];
      onSecretAdmin();
      return;
    }
    onNav(currentUser ? "dashboard" : "landing");
  }

  return (
    <header className="ch-header">
      <button className="ch-logo" style={{ background: "none", border: "none", cursor: "pointer" }} onClick={handleLogoTap}>
        <LogoMark />
        <div style={{ textAlign: "left" }}>
          <div className="ch-logo-name">The King Shop</div>
          {currentUser && <div className="ch-greet">Hola, {currentUser.name}</div>}
        </div>
      </button>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        {!currentUser && (
          <button className="ch-btn ch-btn-secondary" style={{ padding: "8px 16px", fontSize: 13 }} onClick={onLogin}>
            Iniciar sesión
          </button>
        )}
        <button style={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 10, width: 38, height: 38, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }} onClick={() => setMenuOpen(true)}>
          <Menu size={18} color="var(--text)" />
        </button>
      </div>

    </header>
  );
}

/* El menú va montado como hermano del header (nunca dentro de él) para que su
   position: fixed se mida contra la ventana y no contra la barra superior. */
function SideMenu({ open, currentUser, onNav, onLogout, onClose }) {
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onEsc = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onEsc);
    return () => { document.body.style.overflow = prev; window.removeEventListener("keydown", onEsc); };
  }, [open, onClose]);

  if (!open) return null;
  const go = (v) => { onClose(); onNav(v); };

  return (
    <div className="ch-side-menu" role="dialog" aria-modal="true" aria-label="Menú">
      <div className="ch-side-backdrop" onClick={onClose} />
      <div className="ch-side-shell">
        <div className="ch-side-panel">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
            <span className="ch-serif" style={{ fontSize: 17 }}>Menú</span>
            <button aria-label="Cerrar menú" style={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 9, width: 34, height: 34, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }} onClick={onClose}>
              <X size={18} color="var(--text)" />
            </button>
          </div>
          <button className="ch-side-link" onClick={() => go("dashboard")}><Home size={17} /> Inicio</button>
          <button className="ch-side-link" onClick={() => go("promotions")}><Tag size={17} /> Promociones</button>
          <button className="ch-side-link" onClick={() => go("catalog")}><ShoppingBag size={17} /> Catálogo</button>
          <button className="ch-side-link" onClick={() => go("rewards")}><Gift size={17} /> Catálogo de recompensas</button>
          <button className="ch-side-link" onClick={() => go("myRewards")}><Star size={17} /> Mis recompensas</button>
          <button className="ch-side-link" onClick={() => go("pointsHistory")}><Wallet size={17} /> Mis puntos</button>
          <button className="ch-side-link" onClick={() => go("orders")}><Package size={17} /> Mis pedidos</button>
          <button className="ch-side-link" onClick={() => go("referrals")}><Users size={17} /> Referidos</button>
          <button className="ch-side-link" onClick={() => go("profile")}><User size={17} /> Mi perfil</button>
          <a className="ch-side-link ch-link-plain" href={waLink("Hola, quiero hacer un pedido.")} target="_blank" rel="noopener noreferrer" onClick={onClose}><MessageCircle size={17} /> WhatsApp</a>
          {currentUser && (
            <button className="ch-side-link" style={{ color: "var(--rust)" }} onClick={() => { onClose(); onLogout(); }}><LogOut size={17} /> Cerrar sesión</button>
          )}
        </div>
      </div>
    </div>
  );
}

function BottomNav({ view, onNav }) {
  const items = [
    { id: "dashboard", label: "Inicio", icon: Home },
    { id: "promotions", label: "Promos", icon: Tag },
    { id: "catalog", label: "Catálogo", icon: ShoppingBag },
    { id: "rewards", label: "Recompensas", icon: Gift },
    { id: "pointsHistory", label: "Mis puntos", icon: Wallet },
    { id: "profile", label: "Perfil", icon: User },
  ];
  return (
    <nav className="ch-bottom-nav">
      {items.map((it) => {
        const Icon = it.icon;
        const active = view === it.id || (it.id === "dashboard" && view === "landing");
        return (
          <button key={it.id} className={"ch-bottom-item" + (active ? " active" : "")} onClick={() => onNav(it.id)}>
            <Icon size={18} strokeWidth={active ? 2.2 : 1.7} />
            {it.label}
          </button>
        );
      })}
    </nav>
  );
}

/* ============================================================================
   VERIFICACIÓN DE EDAD (primera pantalla, obligatoria antes de todo)
============================================================================ */
function AgeGate({ denied, onConfirm }) {
  if (denied) {
    return (
      <div className="ch-agegate">
        <LogoMark style={{ width: 92, height: 92, fontSize: 30, margin: "0 auto 18px" }} />
        <h1 className="ch-serif" style={{ fontSize: 22, margin: "0 0 10px" }}>Acceso restringido</h1>
        <p style={{ color: "var(--text-dim)", fontSize: 14, maxWidth: 300, margin: "0 auto" }}>
          Este sitio ofrece productos exclusivos para personas mayores de edad. No es posible continuar.
        </p>
      </div>
    );
  }
  return (
    <div className="ch-agegate">
      <LogoMark style={{ width: 92, height: 92, fontSize: 30, margin: "0 auto 18px" }} />
      <h1 className="ch-serif" style={{ fontSize: 24, margin: "0 0 10px" }}>¿Eres mayor de edad?</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 14, maxWidth: 300, margin: "0 auto 26px" }}>
        Este sitio contiene productos de vapeo destinados únicamente a personas mayores de edad. Confirma tu edad para continuar.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, width: "100%", maxWidth: 280, margin: "0 auto" }}>
        <button className="ch-btn ch-btn-primary ch-btn-block" onClick={() => onConfirm(true)}>Sí, soy mayor de edad</button>
        <button className="ch-btn ch-btn-ghost ch-btn-block" onClick={() => onConfirm(false)}>No</button>
      </div>
      <p style={{ color: "var(--text-faint)", fontSize: 11, maxWidth: 280, margin: "22px auto 0" }}>
        Al continuar declaras bajo tu responsabilidad que cuentas con la mayoría de edad legal en tu país de residencia.
      </p>
    </div>
  );
}

/* ============================================================================
   LANDING (pública, para tráfico NFC / visitantes sin sesión)
============================================================================ */
/* Tira horizontal de sugerencias — la misma en Landing y Dashboard, para que
   una persona invitada y una ya logueada vean exactamente lo mismo cerca del
   inicio. onSelect manda al catálogo directo al sabor elegido. */
function MerchandisingRow({ picks, onSelect }) {
  if (picks.length === 0) return null;
  return (
    <div style={{ marginTop: 22 }}>
      {/* Etiqueta pedida por el negocio: "Lo más vendido". El criterio real de
          orden sigue siendo el de mayor stock restante (lo que menos rota),
          igual que la lógica de caducidad próxima primero — el nombre visible
          es una decisión de marketing del dueño, el orden interno no cambió. */}
      <h2 className="ch-section-title" style={{ marginBottom: 8 }}>Lo más vendido</h2>
      <div style={{ display: "flex", gap: 10, overflowX: "auto", paddingBottom: 4, marginLeft: -18, marginRight: -18, paddingLeft: 18, paddingRight: 18 }}>
        {picks.map(({ product, remaining, model }) => (
          <button
            key={product.id}
            onClick={() => onSelect(model?.id)}
            style={{
              flexShrink: 0, width: 132, textAlign: "left", background: "var(--surface)",
              border: "1px solid var(--border)", borderRadius: 14, padding: 12, cursor: "pointer",
              fontFamily: "'Inter', sans-serif", color: "var(--text)",
            }}
          >
            <div style={{ fontWeight: 600, fontSize: 12.5, marginTop: 8, lineHeight: 1.3 }}>{model?.name}</div>
            <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 2 }}>{product.name}</div>
            <div style={{ fontSize: 12.5, color: "var(--gold)", marginTop: 6, fontWeight: 600 }}>{formatMoney(product.price)}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

function Landing({ onNav, merchandisingPicks, onGoToModel }) {
  return (
    <div style={{ paddingBottom: 20 }}>
      <div style={{ marginTop: 30, textAlign: "center" }}>
        <LogoMark style={{ width: 92, height: 92, fontSize: 30, margin: "0 auto 18px" }} />
        {/* El titular es la entrega el mismo día: es la ventaja real frente a
            proveedores que tardan 1 o 2 días, así que va primero y en grande.
            "Todo lo que buscas..." pasa a ser el subtítulo de apoyo. */}
        <h1 className="ch-serif" style={{ fontSize: 30, lineHeight: 1.15, margin: "0 0 10px" }}>
          Haz tu pedido y recíbelo el mismo día.
        </h1>
        <p style={{ color: "var(--text-dim)", fontSize: 14.5, maxWidth: 320, margin: "0 auto" }}>
          Todo lo que buscas, en un solo lugar.
        </p>
        <div style={{
          display: "inline-flex", alignItems: "center", gap: 6, marginTop: 14,
          background: "rgba(212,175,106,0.12)", border: "1px solid var(--gold-dim)",
          borderRadius: 999, padding: "6px 14px", fontSize: 12, color: "var(--gold)", fontWeight: 600,
        }}>
          <Star size={13} /> Entregamos el mismo día — otros tardan 1 o 2 días
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 26 }}>
        <button className="ch-btn ch-btn-primary ch-btn-block" onClick={() => onNav("catalog")}>Hacer pedido</button>
        <div style={{ display: "flex", gap: 10 }}>
          <button className="ch-btn ch-btn-secondary" style={{ flex: 1 }} onClick={() => onNav("rewards")}>Ver recompensas</button>
          <button className="ch-btn ch-btn-secondary" style={{ flex: 1 }} onClick={() => onNav("catalog")}>Ver catálogo</button>
        </div>
        <div style={{ display: "flex", gap: 10 }}>
          <button className="ch-btn ch-btn-ghost" style={{ flex: 1 }} onClick={() => onNav("login")}>Iniciar sesión</button>
          <button className="ch-btn ch-btn-ghost" style={{ flex: 1 }} onClick={() => onNav("register")}>Crear cuenta</button>
        </div>
      </div>

      <h2 className="ch-section-title" style={{ marginTop: 30 }}>Cómo funciona</h2>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 6 }}>
        {[
          ["Compra", "Cada pedido suma puntos a tu cuenta."],
          ["Acumula", "Consulta siempre cuánto tienes y qué te falta."],
          ["Canjea", "Usa tus puntos por recompensas reales."],
        ].map(([t, d]) => (
          <div key={t} className="ch-card" style={{ display: "flex", gap: 14, alignItems: "flex-start" }}>
            <Star size={18} color="var(--gold)" style={{ marginTop: 2, flexShrink: 0 }} />
            <div>
              <div style={{ fontWeight: 600, fontSize: 14.5 }}>{t}</div>
              <div style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 2 }}>{d}</div>
            </div>
          </div>
        ))}
      </div>

      <MerchandisingRow picks={merchandisingPicks} onSelect={onGoToModel} />

      <h2 className="ch-section-title" style={{ marginTop: 26 }}>Promo 2x por modelo</h2>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 10 }}>
        Toca un modelo para ir directo a su catálogo y aprovechar la promo.
      </p>
      <PromoByModelList onGoToModel={onGoToModel} />

      <div style={{ marginTop: 30, textAlign: "center" }}>
        <a className="ch-btn ch-btn-secondary" href={waLink("Hola, quiero hacer un pedido.")} target="_blank" rel="noopener noreferrer">
          <MessageCircle size={16} /> Escríbenos por WhatsApp
        </a>
      </div>
    </div>
  );
}


/* ============================================================================
   LOGIN / REGISTER / ONBOARDING
============================================================================ */
function LoginView({ onAuthLogin, onGoRegister, onCancel }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!email || !password) { setError("Ingresa tu correo y tu contraseña."); return; }
    setError("");
    setLoading(true);
    const result = await onAuthLogin({ email, password });
    setLoading(false);
    if (result?.error) setError(result.error);
  }

  return (
    <div style={{ paddingTop: 26 }}>
      <button onClick={onCancel} style={{ background: "none", border: "none", color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6, cursor: "pointer", padding: 0, marginBottom: 18 }}>
        <ArrowLeft size={16} /> Volver
      </button>
      <h1 className="ch-serif" style={{ fontSize: 26 }}>Bienvenido de nuevo</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4, marginBottom: 22 }}>
        Inicia sesión con tu correo y contraseña.
      </p>

      <div onKeyDown={(e) => { if (e.key === "Enter") submit(e); }}>
        <div className="ch-input-group">
          <label className="ch-label">Correo</label>
          <input className="ch-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="tucorreo@ejemplo.com" />
        </div>
        <div className="ch-input-group">
          <label className="ch-label">Contraseña</label>
          <div style={{ position: "relative" }}>
            <input className="ch-input" type={showPw ? "text" : "password"} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
            <button type="button" onClick={() => setShowPw((s) => !s)} style={{ position: "absolute", right: 12, top: 12, background: "none", border: "none", cursor: "pointer" }}>
              {showPw ? <EyeOff size={17} color="var(--text-dim)" /> : <Eye size={17} color="var(--text-dim)" />}
            </button>
          </div>
        </div>
        {error && <div style={{ color: "var(--rust)", fontSize: 13, marginBottom: 12 }}>{error}</div>}
        <button className="ch-btn ch-btn-primary ch-btn-block" type="button" onClick={submit} disabled={loading}>
          {loading ? "Entrando…" : "Iniciar sesión"}
        </button>
      </div>

      <div style={{ textAlign: "center", marginTop: 14, display: "flex", flexDirection: "column", gap: 8 }}>
        <button style={{ background: "none", border: "none", color: "var(--text-dim)", fontSize: 13, cursor: "pointer" }}>¿Olvidaste tu contraseña?</button>
        <button onClick={onGoRegister} style={{ background: "none", border: "none", color: "var(--gold)", fontSize: 13.5, fontWeight: 600, cursor: "pointer" }}>Crear cuenta</button>
      </div>
    </div>
  );
}

function RegisterView({ referrerName, onRegister, onCancel }) {
  const [form, setForm] = useState({ name: "", phone: "", email: "", password: "", confirm: "" });
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // Sin <form onSubmit>: en contextos donde el iframe va en sandbox el navegador
  // bloquea el envío del formulario y el botón "no hace nada". Con un botón
  // normal + onClick el registro siempre corre.
  async function submit(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!form.name || !form.phone || !form.email || !form.password) { setError("Completa todos los campos."); return; }
    if (form.password !== form.confirm) { setError("Las contraseñas no coinciden."); return; }
    if (form.password.length < 6) { setError("La contraseña debe tener al menos 6 caracteres."); return; }
    if (!accepted) { setError("Acepta los términos y condiciones para continuar."); return; }
    setError("");
    setLoading(true);
    const result = await onRegister(form);
    setLoading(false);
    if (result?.error) setError(result.error);
  }

  function onKeyDown(e) {
    if (e.key === "Enter") submit(e);
  }

  return (
    <div style={{ paddingTop: 26 }}>
      <button onClick={onCancel} style={{ background: "none", border: "none", color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6, cursor: "pointer", padding: 0, marginBottom: 18 }}>
        <ArrowLeft size={16} /> Volver
      </button>
      <h1 className="ch-serif" style={{ fontSize: 26 }}>Crear mi cuenta</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4, marginBottom: referrerName ? 14 : 22 }}>Regístrate en menos de un minuto.</p>
      {referrerName && (
        <div style={{ background: "rgba(212,175,106,0.10)", border: "1px solid var(--gold-dim)", borderRadius: 12, padding: "11px 14px", marginBottom: 20, fontSize: 12.5, lineHeight: 1.45 }}>
          Te invitó <strong>{referrerName}</strong>. Al crear tu cuenta queda registrada la invitación.
        </div>
      )}

      <div onKeyDown={onKeyDown}>
        <div className="ch-input-group"><label className="ch-label">Nombre</label><input className="ch-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
        <div className="ch-input-group">
          <label className="ch-label">Teléfono</label>
          <input className="ch-input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        </div>
        <div className="ch-input-group"><label className="ch-label">Email</label><input className="ch-input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
        <div className="ch-input-group"><label className="ch-label">Contraseña</label><input className="ch-input" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></div>
        <div className="ch-input-group"><label className="ch-label">Confirmar contraseña</label><input className="ch-input" type="password" value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} /></div>
        <label style={{ display: "flex", gap: 9, alignItems: "flex-start", fontSize: 12.5, color: "var(--text-dim)", marginBottom: 18 }}>
          <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} style={{ marginTop: 2 }} />
          Acepto términos y condiciones.
        </label>
        {error && <div style={{ color: "var(--rust)", fontSize: 13, marginBottom: 12 }}>{error}</div>}
        <button className="ch-btn ch-btn-primary ch-btn-block" type="button" onClick={submit} disabled={loading}>
          {loading ? "Creando cuenta…" : "Crear cuenta"}
        </button>
      </div>
    </div>
  );
}

function OnboardingView({ onFinish }) {
  const steps = [
    { title: "Acumula puntos", body: "Cada compra puede ayudarte a acercarte a nuevas recompensas." },
    { title: "Consulta tu progreso", body: "Siempre sabrás cuánto tienes y cuánto te falta." },
    { title: "Canjea beneficios", body: "Utiliza tus puntos cuando alcances una recompensa." },
  ];
  const [step, setStep] = useState(0);
  const last = step === steps.length - 1;
  return (
    <div style={{ minHeight: "80vh", display: "flex", flexDirection: "column", justifyContent: "center", padding: "0 4px" }}>
      <div className="ch-eyebrow" style={{ textAlign: "center" }}>¡Bienvenido! Tu cuenta está lista.</div>
      <h1 className="ch-serif" style={{ fontSize: 28, textAlign: "center", margin: "14px 0 8px" }}>{steps[step].title}</h1>
      <p style={{ color: "var(--text-dim)", textAlign: "center", fontSize: 14.5, maxWidth: 300, margin: "0 auto" }}>{steps[step].body}</p>

      <div style={{ display: "flex", justifyContent: "center", gap: 6, marginTop: 28 }}>
        {steps.map((_, i) => (
          <div key={i} style={{ width: i === step ? 22 : 7, height: 7, borderRadius: 999, background: i === step ? "var(--gold)" : "var(--border)", transition: "all .2s" }} />
        ))}
      </div>

      <button className="ch-btn ch-btn-primary ch-btn-block" style={{ marginTop: 34 }} onClick={() => (last ? onFinish() : setStep((s) => s + 1))}>
        {last ? "Comenzar" : "Siguiente"}
      </button>
    </div>
  );
}

/* ============================================================================
   DASHBOARD
============================================================================ */
function Dashboard({ customer, transactions, wallet, merchandisingPicks, onGoToModel, onNav }) {
  const pct = Math.min(100, Math.round((customer.pointsBalance / NEXT_REWARD_TARGET) * 100));
  const remaining = Math.max(0, NEXT_REWARD_TARGET - customer.pointsBalance);
  // Antes tomaba PROMOTIONS[0] sin importar su estado, así que una promo
  // apagada (active: false) igual se mostraba en el dashboard. Ahora toma
  // la primera que de verdad esté vigente.
  const promo = PROMOTIONS.find((p) => p.active);
  // La meta que se muestra es la recompensa activa más barata, así el hero
  // siempre apunta a lo que de verdad está más cerca.
  const nextReward = REWARDS.filter((r) => r.active).sort((a, b) => a.pointsCost - b.pointsCost)[0];

  return (
    <div style={{ paddingTop: 14 }}>
      <div className="ch-hero-points">
        <div style={{ fontSize: 13, color: "var(--text-dim)" }}>Tu saldo</div>
        <div className="ch-points-num">{formatPoints(customer.pointsBalance)} <span style={{ fontSize: 18, color: "var(--text-dim)", fontFamily: "Inter" }}>puntos</span></div>

        {remaining > 0 ? (
          <>
            <div style={{ fontSize: 13, color: "var(--text-dim)", marginTop: 14 }}>
              Te faltan <strong style={{ color: "var(--text)" }}>{formatPoints(remaining)}</strong> puntos para tu próxima recompensa.
            </div>
            <div className="ch-progress-track"><div className="ch-progress-fill" style={{ width: pct + "%" }} /></div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--text-faint)" }}>
              <span>{formatPoints(customer.pointsBalance)} / {formatPoints(NEXT_REWARD_TARGET)} puntos</span>
              <span>{pct}%</span>
            </div>
          </>
        ) : (
          <div style={{ fontSize: 13, color: "var(--green)", marginTop: 14 }}>Ya tienes puntos suficientes para tu próxima recompensa.</div>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 16 }}>
          <div>
            <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>Próxima recompensa</div>
            <div style={{ fontFamily: "Fraunces, serif", fontSize: 16 }}>{nextReward?.name || "Recompensa"}</div>
          </div>
          <button className="ch-btn ch-btn-secondary" style={{ padding: "9px 16px", fontSize: 13 }} onClick={() => onNav("rewards")}>Ver recompensa</button>
        </div>
      </div>

      {wallet?.available > 0 && (
        <button
          onClick={() => onNav("myRewards")}
          style={{ width: "100%", textAlign: "left", marginTop: 14, background: "rgba(212,175,106,0.10)", border: "1px solid var(--gold-dim)", borderRadius: 14, padding: "13px 15px", display: "flex", alignItems: "center", gap: 12, cursor: "pointer", fontFamily: "'Inter', sans-serif", color: "var(--text)" }}
        >
          <div style={{ fontSize: 22 }}>💳</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 600 }}>Tienes {formatMoney(wallet.available)} de crédito</div>
            <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Se descuenta al pagar tu próximo pedido</div>
          </div>
          <ChevronRight size={17} color="var(--text-dim)" />
        </button>
      )}

      <MerchandisingRow picks={merchandisingPicks} onSelect={onGoToModel} />

      <div className="ch-quick-grid">
        <button className="ch-quick-btn" onClick={() => onNav("catalog")}><ShoppingBag size={19} color="var(--gold)" />Hacer pedido</button>
        <button className="ch-quick-btn" onClick={() => onNav("rewards")}><Gift size={19} color="var(--gold)" />Ver recompensas</button>
        <button className="ch-quick-btn" onClick={() => onNav("catalog")}><Package size={19} color="var(--gold)" />Ver catálogo</button>
        <button className="ch-quick-btn" onClick={() => onNav("referrals")}><Users size={19} color="var(--gold)" />Invitar a un amigo</button>
      </div>

      {promo && (
        <>
          <h2 className="ch-section-title">Beneficio exclusivo</h2>
          <div className="ch-promo-card">
            <div className="ch-eyebrow">Beneficio exclusivo</div>
            <div style={{ fontFamily: "Fraunces, serif", fontSize: 17, marginBottom: 6 }}>{promo.title}</div>
            <div style={{ color: "var(--text-dim)", fontSize: 13.5, marginBottom: 14 }}>{promo.description}</div>
            <button className="ch-btn ch-btn-secondary" style={{ padding: "9px 16px", fontSize: 13 }} onClick={() => onNav("catalog")}>Ver beneficio</button>
          </div>
        </>
      )}

    </div>
  );
}

function ActivityRow({ t }) {
  const positive = t.amount > 0;
  return (
    <div className="ch-activity-row">
      <div className="ch-activity-icon" style={{ background: positive ? "rgba(127,184,138,0.14)" : "rgba(196,120,95,0.14)" }}>
        {positive ? <TrendingUp size={16} color="var(--green)" /> : <TrendingDown size={16} color="var(--rust)" />}
      </div>
      <div>
        <div style={{ fontSize: 13.5, fontWeight: 500 }}>{t.description}</div>
        <div style={{ fontSize: 12, color: "var(--text-faint)" }}>{formatDate(t.createdAt)}</div>
      </div>
      <div className="ch-activity-amt" style={{ color: positive ? "var(--green)" : "var(--rust)" }}>
        {positive ? "+" : ""}{formatPoints(t.amount)}
      </div>
    </div>
  );
}

function EmptyRow({ text }) {
  return <div style={{ textAlign: "center", color: "var(--text-faint)", fontSize: 13.5, padding: "20px 0" }}>{text}</div>;
}

/* ============================================================================
   RECOMPENSAS
============================================================================ */
function RewardsView({ balance, redemptions, onOpenRedeem, onGoMyRewards }) {
  const loggedIn = balance !== null;
  return (
    <div style={{ paddingTop: 20 }}>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Recompensas</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4 }}>Usa tus puntos para obtener beneficios.</p>

      {loggedIn ? (
        <div className="ch-card" style={{ marginTop: 16, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ fontSize: 13.5, color: "var(--text-dim)" }}>Mis puntos</span>
          <span className="ch-serif" style={{ fontSize: 20 }}>{formatPoints(balance)}</span>
        </div>
      ) : (
        <div className="ch-card" style={{ marginTop: 16, fontSize: 13, color: "var(--text-dim)" }}>
          Inicia sesión para ver tu progreso personal en cada recompensa.
        </div>
      )}

      <div style={{ marginTop: 20 }}>
        {REWARDS.map((r) => {
          const status = loggedIn ? rewardStatus(r, balance) : (r.active ? "browse" : "unavailable");
          // Cada recompensa se canjea UNA vez por cliente, para siempre — incluido
          // el crédito. Antes, en cuanto se agotaba el saldo del crédito volvía a
          // aparecer como disponible, y con eso alguien podía quedarse canjeando
          // el mismo premio en ciclo en vez de ir por los demás. Ahora, una vez
          // canjeada, queda marcada como tuya aunque el saldo llegue a $0.
          const redeemedEntry = redemptions.find((rd) => rd.rewardId === r.id);
          return (
            <div key={r.id} className="ch-reward-card">
              <div className="ch-reward-art"><ArtIcon kind={r.image} className="" /></div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 14.5 }}>{r.name}</div>
                <div style={{ color: "var(--text-dim)", fontSize: 12.5, margin: "3px 0 8px" }}>{r.description}</div>
                <div style={{ fontSize: 12.5, color: "var(--text-faint)", marginBottom: 8 }}>{formatPoints(r.pointsCost)} puntos</div>
                {typeof r.creditValue === "number" && (
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)", background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px", marginBottom: 10, lineHeight: 1.5 }}>
                    Cubre hasta el <strong>{Math.round(CREDIT_MAX_PERCENT * 100)}%</strong> del total de cada pedido — nunca lo cubre completo. Lo que no se use se queda en tu cuenta para tu siguiente compra. No aplica al costo de envío.
                  </div>
                )}

                {redeemedEntry && (
                  <>
                    <span className="ch-tag ch-tag-redeemed">
                      {typeof redeemedEntry.creditValue === "number"
                        ? `Ya es tuya · ${formatMoney(redeemedEntry.creditRemaining)} disponibles`
                        : `Canjeada · ${formatDate(redeemedEntry.createdAt)}`}
                    </span>
                    <div style={{ marginTop: 10 }}>
                      <button className="ch-btn ch-btn-secondary" style={{ padding: "8px 16px", fontSize: 13 }} onClick={onGoMyRewards}>
                        Ver en Mis recompensas
                      </button>
                    </div>
                  </>
                )}
                {!redeemedEntry && status === "available" && (
                  <>
                    <span className="ch-tag ch-tag-available" style={{ marginRight: 8 }}>Puedes canjear esta recompensa</span>
                    <div style={{ marginTop: 10 }}>
                      <button className="ch-btn ch-btn-primary" style={{ padding: "8px 16px", fontSize: 13 }} onClick={() => onOpenRedeem(r)}>Canjear</button>
                    </div>
                  </>
                )}
                {!redeemedEntry && status === "almost" && (
                  <>
                    <span className="ch-tag ch-tag-almost">Te faltan {formatPoints(r.pointsCost - balance)} puntos</span>
                    <div style={{ marginTop: 10 }}>
                      <button className="ch-btn ch-btn-secondary" style={{ padding: "8px 16px", fontSize: 13 }} onClick={() => onOpenRedeem(r)}>Ver progreso</button>
                    </div>
                  </>
                )}
                {!redeemedEntry && status === "unavailable" && (
                  <span className="ch-tag ch-tag-unavailable">No disponible temporalmente</span>
                )}
                {!redeemedEntry && status === "browse" && (
                  <div style={{ marginTop: 10 }}>
                    <button className="ch-btn ch-btn-secondary" style={{ padding: "8px 16px", fontSize: 13 }} onClick={() => onOpenRedeem(r)}>Iniciar sesión para canjear</button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ============================================================================
   MIS RECOMPENSAS — lo que el cliente YA tiene en la mano
   El catálogo (RewardsView) es "a qué puedo aspirar". Esta vista es "qué es
   mío y cómo lo uso". El crédito de tienda aparece arriba con su saldo vivo
   y un botón que lleva directo al catálogo para gastarlo.
============================================================================ */
function MyRewardsView({ redemptions, wallet, onGoCatalog, onGoRewards }) {
  const rewardById = (id) => REWARDS.find((r) => r.id === id);
  const credits = redemptions.filter((r) => typeof r.creditValue === "number");
  const others = redemptions.filter((r) => typeof r.creditValue !== "number");

  return (
    <div style={{ paddingTop: 20 }}>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Mis recompensas</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4 }}>
        Lo que ya canjeaste y cómo usarlo.
      </p>

      {wallet.available > 0 && (
        <div className="ch-card" style={{ marginTop: 18, borderColor: "var(--gold-dim)" }}>
          <div style={{ fontSize: 12, color: "var(--text-dim)" }}>Crédito disponible en la tienda</div>
          <div className="ch-serif" style={{ fontSize: 30, color: "var(--gold)", margin: "4px 0 10px" }}>
            {formatMoney(wallet.available)}
          </div>
          <p style={{ fontSize: 12.5, color: "var(--text-dim)", lineHeight: 1.5, marginBottom: 14 }}>
            Se descuenta solo al hacer tu pedido: elígelo en la pantalla de pago y el total baja al momento.
            Cubre hasta el {Math.round(CREDIT_MAX_PERCENT * 100)}% del total de cada pedido, no el pedido completo ni el envío;
            lo que no uses se queda disponible.
          </p>
          <button className="ch-btn ch-btn-primary ch-btn-block" onClick={onGoCatalog}>
            Canjear ahora — ir al catálogo
          </button>
        </div>
      )}

      {redemptions.length === 0 ? (
        <div className="ch-card" style={{ marginTop: 18, textAlign: "center", padding: "30px 18px" }}>
          <Gift size={26} color="var(--text-faint)" />
          <div style={{ fontSize: 14, marginTop: 10 }}>Todavía no has canjeado nada</div>
          <p style={{ fontSize: 12.5, color: "var(--text-dim)", marginTop: 6, lineHeight: 1.5 }}>
            Cuando canjees una recompensa aparecerá aquí, lista para usarse.
          </p>
          <button className="ch-btn ch-btn-secondary" style={{ marginTop: 14 }} onClick={onGoRewards}>
            Ver recompensas disponibles
          </button>
        </div>
      ) : (
        <div style={{ marginTop: 18 }}>
          {[...credits, ...others].map((rd) => {
            const reward = rewardById(rd.rewardId);
            const isCredit = typeof rd.creditValue === "number";
            const spent = (rd.usedOn || []).reduce((sm, u) => sm + u.amount, 0);
            return (
              <div key={rd.id} className="ch-reward-card">
                <div className="ch-reward-art"><ArtIcon kind={reward?.image} className="" /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 14.5 }}>{reward?.name || "Recompensa"}</div>
                  <div style={{ fontSize: 11.5, color: "var(--text-faint)", margin: "3px 0 8px" }}>
                    Canjeada el {formatDate(rd.createdAt)} · {formatPoints(rd.pointsUsed)} puntos
                  </div>

                  {isCredit ? (
                    rd.creditRemaining > 0 ? (
                      <>
                        <span className="ch-tag ch-tag-available">
                          Disponible: {formatMoney(rd.creditRemaining)}
                        </span>
                        {spent > 0 && (
                          <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 6 }}>
                            Ya usaste {formatMoney(spent)} de esta recompensa.
                          </div>
                        )}
                        <div style={{ marginTop: 10 }}>
                          <button className="ch-btn ch-btn-primary" style={{ padding: "8px 16px", fontSize: 13 }} onClick={onGoCatalog}>
                            Canjear ahora
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <span className="ch-tag ch-tag-redeemed">Crédito usado por completo</span>
                        <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 6 }}>
                          Aplicado en {(rd.usedOn || []).length} pedido{(rd.usedOn || []).length === 1 ? "" : "s"}.
                        </div>
                      </>
                    )
                  ) : (
                    <>
                      <span className="ch-tag ch-tag-almost">{rd.status}</span>
                      <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 8 }}>
                        Código: <strong>{rd.code}</strong> — muéstralo por WhatsApp para recibirla.
                      </div>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function RedeemModal({ reward, balance, step, code, onCancel, onConfirm, onClose, onGoMyRewards }) {
  if (!reward) return null;
  const after = balance - reward.pointsCost;
  return (
    <div className="ch-modal-backdrop" onClick={step === "confirm" ? onCancel : undefined}>
      <div className="ch-modal" onClick={(e) => e.stopPropagation()}>
        {step === "confirm" && (
          <>
            <h2 className="ch-serif" style={{ fontSize: 19, marginBottom: 6 }}>¿Quieres canjear {formatPoints(reward.pointsCost)} puntos por esta recompensa?</h2>
            <div style={{ color: "var(--text-dim)", fontSize: 13.5, marginBottom: 18 }}>{reward.name}</div>
            <div className="ch-card" style={{ marginBottom: 20 }}>
              <Row label="Saldo actual" value={`${formatPoints(balance)} puntos`} />
              <Row label="Costo" value={`${formatPoints(reward.pointsCost)} puntos`} />
              <Row label="Saldo después" value={`${formatPoints(Math.max(after, 0))} puntos`} bold />
            </div>
            {typeof reward.creditValue === "number" && (
              <div style={{ fontSize: 12, color: "var(--text-dim)", background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 10, padding: "10px 12px", marginBottom: 16, lineHeight: 1.5 }}>
                Este crédito cubre hasta el <strong>{Math.round(CREDIT_MAX_PERCENT * 100)}%</strong> del total de cada pedido, nunca el pedido completo, y no cubre el envío. Lo que no uses se queda disponible para tu siguiente compra.
              </div>
            )}
            {after < 0 && <div style={{ color: "var(--rust)", fontSize: 13, marginBottom: 14 }}>Aún no tienes puntos suficientes para este canje.</div>}
            <div style={{ display: "flex", gap: 10 }}>
              <button className="ch-btn ch-btn-ghost" style={{ flex: 1 }} onClick={onCancel}>Cancelar</button>
              <button className="ch-btn ch-btn-primary" style={{ flex: 1 }} onClick={onConfirm} disabled={after < 0}>Confirmar canje</button>
            </div>
          </>
        )}
        {step === "success" && (
          <div style={{ textAlign: "center" }}>
            <div style={{ width: 52, height: 52, borderRadius: 999, background: "rgba(127,184,138,0.15)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
              <Check size={26} color="var(--green)" />
            </div>
            <h2 className="ch-serif" style={{ fontSize: 20, marginBottom: 18 }}>¡Recompensa desbloqueada!</h2>
            <div className="ch-card" style={{ textAlign: "left", marginBottom: 16 }}>
              <Row label="Recompensa" value={reward.name} />
              {typeof reward.creditValue !== "number" && <Row label="Código" value={code} bold />}
              <Row label="Fecha" value={formatDate(localDateStr())} />
              <Row
                label="Estado"
                value={typeof reward.creditValue === "number" ? "Saldo disponible en tu cuenta" : "Pendiente de entrega"}
                bold={typeof reward.creditValue === "number"}
              />
            </div>
            {typeof reward.creditValue === "number" && (
              <p style={{ fontSize: 12.5, color: "var(--text-dim)", lineHeight: 1.5, marginBottom: 18, textAlign: "left" }}>
                Tu crédito ya está en la cuenta. En la pantalla de pago podrás usarlo — recuerda que cubre
                hasta el {Math.round(CREDIT_MAX_PERCENT * 100)}% de cada pedido, así que ajusta tu carrito según cuánto quieras aprovechar.
              </p>
            )}
            <div style={{ display: "flex", gap: 10 }}>
              <button className="ch-btn ch-btn-ghost" style={{ flex: 1 }} onClick={onClose}>Cerrar</button>
              <button className="ch-btn ch-btn-primary" style={{ flex: 1 }} onClick={onGoMyRewards}>Ver mis recompensas</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({ label, value, bold }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid var(--border)", fontSize: 13.5 }}>
      <span style={{ color: "var(--text-dim)" }}>{label}</span>
      <span style={{ fontWeight: bold ? 700 : 500 }}>{value}</span>
    </div>
  );
}

/* ============================================================================
   CATÁLOGO
============================================================================ */
function QuantityStepper({ qty, onDecrement, onIncrement, size = "md" }) {
  const dim = size === "sm" ? 26 : 32;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: size === "sm" ? 6 : 10 }}>
      <button
        onClick={onDecrement}
        disabled={qty === 0}
        style={{ width: dim, height: dim, borderRadius: 999, border: "1px solid var(--border)", background: "var(--surface-2)", color: "var(--text)", display: "flex", alignItems: "center", justifyContent: "center", cursor: qty === 0 ? "not-allowed" : "pointer", opacity: qty === 0 ? 0.4 : 1 }}
      >
        <Minus size={size === "sm" ? 12 : 14} />
      </button>
      <span className="ch-serif" style={{ fontSize: size === "sm" ? 14 : 16, minWidth: 18, textAlign: "center" }}>{qty}</span>
      <button
        onClick={onIncrement}
        style={{ width: dim, height: dim, borderRadius: 999, border: "1px solid var(--gold-dim)", background: "var(--gold)", color: "#14150F", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}
      >
        <Plus size={size === "sm" ? 12 : 14} />
      </button>
    </div>
  );
}

function CartBar({ count, total, onView }) {
  return (
    <button onClick={onView} className="ch-cart-bar">
      <span className="ch-cart-bar-count">{count}</span>
      <span style={{ flex: 1, textAlign: "left", fontSize: 13.5, fontWeight: 600 }}>Ver pedido</span>
      <span className="ch-serif" style={{ fontSize: 15 }}>{formatMoney(total)}</span>
      <ChevronRight size={17} />
    </button>
  );
}

/* ============================================================================
   PROMOCIONES (todas las promos de todos los modelos, en un solo lugar)
============================================================================ */
// Lista de promos 2x por modelo — la comparten la página de Promociones y el
// inicio (Landing), para no mantener el mismo bloque dos veces.
function PromoByModelList({ onGoToModel }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {MODELS.filter((m) => m.available !== false && !isUpsellModel(m)).map((m) => (
        <button key={m.id} className="ch-promo-model-card" onClick={() => onGoToModel(m.id)}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 600 }}>{m.name}</div>
            <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{m.subtitle}</div>
          </div>
          <div style={{ textAlign: "right", flexShrink: 0 }}>
            <div className="ch-serif" style={{ fontSize: 15, color: "var(--gold)" }}>2x {formatMoney(m.priceDuo)}</div>
            <div style={{ fontSize: 10.5, color: "var(--text-faint)" }}>antes {formatMoney(m.priceSingle * 2)}</div>
          </div>
          <ChevronRight size={16} color="var(--text-faint)" />
        </button>
      ))}
    </div>
  );
}

function PromotionsView({ onGoToModel }) {
  const activePromotions = PROMOTIONS.filter((p) => p.active);
  return (
    <div style={{ paddingTop: 20 }}>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Promociones</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4 }}>Todo lo que está en promo ahora mismo, en un solo lugar.</p>

      {activePromotions.length > 0 && (
        <>
          <h2 className="ch-section-title">Promociones generales</h2>
          {activePromotions.map((p) => (
            <div key={p.id} className="ch-promo-card" style={{ marginTop: 10 }}>
              <div className="ch-eyebrow">Vigente hasta {formatDate(p.endDate)}</div>
              <div style={{ fontFamily: "Fraunces, serif", fontSize: 17, marginBottom: 4 }}>{p.title}</div>
              <div style={{ color: "var(--text-dim)", fontSize: 13.5 }}>{p.description}</div>
            </div>
          ))}
        </>
      )}

      <h2 className="ch-section-title">Promo 2x por modelo</h2>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 10 }}>
        Toca un modelo para ir directo a su catálogo y aprovechar la promo.
      </p>
      <PromoByModelList onGoToModel={onGoToModel} />
    </div>
  );
}

function CatalogView({ activeModelId, onChangeModel, cart, onChangeQty, stockLevels }) {
  // Público: solo se muestran modelos activos con al menos un sabor en stock,
  // y dentro de cada modelo solo los sabores con stock. Lo que está en 0 no se
  // ve; cuando se le ponga stock desde el panel de admin reaparece solo.
  const visibleModels = MODELS.filter(
    (m) => m.available !== false && !isUpsellModel(m) && (PRODUCTS_BY_MODEL[m.id] || []).some((p) => isAvailable(p, stockLevels))
  );
  const model = visibleModels.find((m) => m.id === activeModelId) || visibleModels[0];
  const products = model ? (PRODUCTS_BY_MODEL[model.id] || []).filter((p) => isAvailable(p, stockLevels)) : [];
  const modelTabsRef = useRef(null);
  const scrollModelTabs = (dir) => {
    modelTabsRef.current?.scrollBy({ left: dir * 220, behavior: "smooth" });
  };

  if (!model) {
    return (
      <div style={{ paddingTop: 20 }}>
        <h1 className="ch-serif" style={{ fontSize: 24 }}>Catálogo</h1>
        <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4 }}>
          Por ahora no hay productos disponibles. Vuelve pronto, estamos reabasteciendo.
        </p>
      </div>
    );
  }

  return (
    <div style={{ paddingTop: 20 }}>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Catálogo</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4 }}>The King Shop — elige tu modelo, sabor y cantidad.</p>

      <div className="ch-model-tabs-wrap">
        <button
          type="button"
          aria-label="Modelos anteriores"
          className="ch-model-tabs-arrow ch-model-tabs-arrow-left"
          onClick={() => scrollModelTabs(-1)}
        >
          <ChevronLeft size={16} />
        </button>
        <div className="ch-model-tabs" ref={modelTabsRef}>
          {visibleModels.map((m) => {
            const qtyInModel = PRODUCTS_BY_MODEL[m.id].reduce((s, p) => s + (cart[p.id] || 0), 0);
            return (
              <button
                key={m.id}
                className={"ch-model-tab" + (m.id === activeModelId ? " ch-model-tab-active" : "")}
                onClick={() => onChangeModel(m.id)}
                style={m.available === false ? { opacity: 0.55 } : undefined}
              >
                <span>{m.name}{m.available === false ? " (Agotado)" : ""}</span>
                {qtyInModel > 0 && <span className="ch-model-tab-badge">{qtyInModel}</span>}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          aria-label="Más modelos"
          className="ch-model-tabs-arrow ch-model-tabs-arrow-right"
          onClick={() => scrollModelTabs(1)}
        >
          <ChevronRight size={16} />
        </button>
      </div>

      <div className="ch-model-reference">
        {model.referenceImage ? (
          <img src={model.referenceImage} alt={model.name} />
        ) : (
          <div className="ch-model-reference-placeholder">
            <span>Imagen de referencia próximamente</span>
          </div>
        )}
      </div>

      <div className="ch-card" style={{ marginTop: 14 }}>
        <div className="ch-serif" style={{ fontSize: 18 }}>{model.name}</div>
        <div style={{ fontSize: 12, color: "var(--text-faint)", marginTop: 2 }}>{model.subtitle}</div>

        <div style={{ display: "flex", justifyContent: "space-between", gap: 10, marginTop: 14 }}>
          <div style={{ textAlign: "center", flex: 1 }}>
            <div className="ch-serif" style={{ fontSize: 18 }}>{formatMoney(model.priceSingle)}</div>
            <div style={{ fontSize: 11, color: "var(--text-faint)" }}>1 pieza</div>
          </div>
          <div style={{ width: 1, background: "var(--border)" }} />
          <div style={{ textAlign: "center", flex: 1 }}>
            <div className="ch-serif" style={{ fontSize: 18, color: "var(--gold)" }}>{formatMoney(model.priceDuo)}</div>
            <div style={{ fontSize: 11, color: "var(--text-faint)" }}>2 piezas</div>
          </div>
        </div>

        {model.specs.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 14 }}>
            {model.specs.map((s, i) => (
              <span key={i} className="ch-tag" style={{ background: "var(--surface-2)", color: "var(--text-dim)" }}>
                {s.label}: {s.value}
              </span>
            ))}
          </div>
        )}

        {model.available === false && (
          <div className="ch-tag ch-tag-unavailable" style={{ marginTop: 14, display: "inline-block" }}>
            Agotado temporalmente
          </div>
        )}
      </div>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: 8 }}>
        Envíos a domicilio con costo extra · Efectivo o transferencia · La promo 2x de {model.name} se aplica automáticamente al combinar sus sabores (no se mezcla con otros modelos).
      </p>

      <div className="ch-section-title" style={{ marginTop: 20, marginBottom: 0 }}>Sabores disponibles</div>
      <div className="ch-flavor-list">
        {products.map((p) => {
          const qty = cart[p.id] || 0;
          const available = isAvailable(p, stockLevels);
          const remaining = remainingStock(p, stockLevels);
          return (
            <div key={p.id} className="ch-flavor-row">
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600 }}>{p.name}</div>
                {!available ? (
                  <span className="ch-tag ch-tag-unavailable" style={{ marginTop: 4, display: "inline-block" }}>Agotado temporalmente</span>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="ch-serif" style={{ fontSize: 14, color: "var(--gold)" }}>{formatMoney(p.price)}</span>
                    {remaining <= 5 && (
                      <span style={{ fontSize: 11, color: "var(--text-faint)" }}>· quedan {remaining}</span>
                    )}
                  </div>
                )}
              </div>
              {available && (
                <QuantityStepper size="sm" qty={qty} onDecrement={() => onChangeQty(p.id, -1)} onIncrement={() => qty < remaining && onChangeQty(p.id, 1)} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ProductDetailView({ product, onBack, qty, onChangeQty, onAdd, stockLevels }) {
  const [localQty, setLocalQty] = useState(1);
  if (!product) return <LockedState onLogin={onBack} message="Selecciona un producto desde el catálogo." cta="Volver al catálogo" />;
  const model = MODELS.find((m) => m.id === product.modelId);
  const available = isAvailable(product, stockLevels);
  const remaining = remainingStock(product, stockLevels);
  return (
    <div style={{ paddingTop: 20 }}>
      <button onClick={onBack} style={{ background: "none", border: "none", color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6, cursor: "pointer", padding: 0, marginBottom: 16 }}>
        <ArrowLeft size={16} /> Volver
      </button>
      <div className="ch-product-art" style={{ height: 200, borderRadius: "var(--radius-m)", fontSize: 60 }}>
        <ArtIcon kind={product.image} />
      </div>
      {model && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 14, fontSize: 12, color: "var(--text-faint)" }}>
          <span>{model.name} · {model.subtitle}</span>
        </div>
      )}
      <h1 className="ch-serif" style={{ fontSize: 24, marginTop: 6 }}>{product.name}</h1>
      <div className="ch-serif" style={{ fontSize: 20, color: "var(--gold)", margin: "6px 0" }}>{formatMoney(product.price)}</div>
      {model && (
        <p style={{ color: "var(--text-faint)", fontSize: 12, marginTop: -4, marginBottom: 8 }}>
          Promo de este modelo: 2 piezas por {formatMoney(model.priceDuo)}
        </p>
      )}
      {available && remaining <= 5 && (
        <div style={{ fontSize: 12.5, color: "var(--text-faint)", marginTop: 2 }}>Quedan {remaining} en stock.</div>
      )}
      {qty > 0 && <div style={{ fontSize: 12.5, color: "var(--gold)", marginTop: 6 }}>Ya tienes {qty} en tu pedido.</div>}

      {!available ? (
        <div className="ch-card" style={{ marginTop: 18, textAlign: "center", color: "var(--text-dim)", fontSize: 13.5 }}>
          Este producto no está disponible temporalmente.
        </div>
      ) : (
        <div style={{ marginTop: 24 }}>
          <div className="ch-card" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
            <span style={{ fontSize: 13.5, color: "var(--text-dim)" }}>Cantidad</span>
            <QuantityStepper qty={localQty} onDecrement={() => setLocalQty((q) => Math.max(1, q - 1))} onIncrement={() => setLocalQty((q) => Math.min(remaining, q + 1))} />
          </div>
          <button className="ch-btn ch-btn-primary ch-btn-block" onClick={() => onAdd(product, localQty)}>
            Añadir al pedido · {formatMoney(product.price * localQty)}
          </button>
        </div>
      )}
    </div>
  );
}

function CartView({ cartList, pricing, onChangeQty, onBack, onGoToCheckout }) {
  if (cartList.length === 0) {
    return (
      <div style={{ paddingTop: 20 }}>
        <button onClick={onBack} style={{ background: "none", border: "none", color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6, cursor: "pointer", padding: 0, marginBottom: 16 }}>
          <ArrowLeft size={16} /> Volver
        </button>
        <LockedState onLogin={onBack} message="Tu pedido está vacío. Agrega sabores desde el catálogo." cta="Ir al catálogo" />
      </div>
    );
  }
  return (
    <div style={{ paddingTop: 20 }}>
      <button onClick={onBack} style={{ background: "none", border: "none", color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6, cursor: "pointer", padding: 0, marginBottom: 16 }}>
        <ArrowLeft size={16} /> Seguir comprando
      </button>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Tu pedido</h1>

      {pricing.modelBreakdown.map((mb) => (
        <div key={mb.modelId} style={{ marginTop: 20 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 10 }}>
            <span className="ch-serif" style={{ fontSize: 15 }}>{mb.model.name}</span>
            {mb.model.subtitle && <span style={{ fontSize: 11, color: "var(--text-faint)" }}>· {mb.model.subtitle}</span>}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {mb.items.map((item) => (
              <div key={item.product.id} className="ch-card" style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <div className="ch-reward-art" style={{ width: 44, height: 44 }}><ArtIcon kind={item.product.image} /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>{item.product.name}</div>
                  <div style={{ fontSize: 12, color: "var(--text-faint)" }}>{formatMoney(item.product.price)} c/u</div>
                </div>
                <QuantityStepper size="sm" qty={item.qty} onDecrement={() => onChangeQty(item.product.id, -1)} onIncrement={() => onChangeQty(item.product.id, 1)} />
              </div>
            ))}
          </div>

          <div className="ch-card" style={{ marginTop: 10 }}>
            <Row label={`Subtotal (${mb.totalQty} piezas a precio individual)`} value={formatMoney(mb.naiveTotal)} />
            {mb.bundles > 0 && (
              <Row label={`Promoción 2x${formatMoney(mb.model.priceDuo)} aplicada (x${mb.bundles})`} value={"–" + formatMoney(mb.savings)} />
            )}
            <Row label={`Total ${mb.model.name}`} value={formatMoney(mb.total)} bold />
          </div>
        </div>
      ))}

      <div className="ch-card" style={{ marginTop: 20 }}>
        <Row label="Total del pedido" value={formatMoney(pricing.total)} bold />
        {pricing.savings > 0 && <Row label="Ahorro total por promociones" value={"–" + formatMoney(pricing.savings)} />}
        <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 8, lineHeight: 1.5 }}>
          Desglose: {describeBundleBreakdown(pricing)}.
        </div>
      </div>

      <button
        className="ch-btn ch-btn-primary ch-btn-block"
        style={{ marginTop: 18 }}
        onClick={onGoToCheckout}
      >
        Continuar con el pedido <ChevronRight size={16} />
      </button>
    </div>
  );
}

/* ----------------------------------------------------------------------------
   VENTANA DE UPSELLS
   1) Pregunta con las imágenes juntas: "Sí, quiero" / "Por ahora no".
   2) Si dice que sí: elige el producto, luego la presentación y la cantidad.
   Cerrar (X o fuera de la ventana) regresa al carrito sin agregar nada.
---------------------------------------------------------------------------- */
function UpsellPhoto({ src, height }) {
  return (
    <span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "100%", height, borderRadius: 12, overflow: "hidden", background: src ? "#fff" : "var(--surface-2)" }}>
      {src ? <img src={src} alt="" style={{ width: "100%", height: "100%", objectFit: "contain" }} /> : <Gift size={30} color="var(--gold)" />}
    </span>
  );
}
function UpsellPrices({ options }) {
  return options.map((o) => (
    <span key={o.product.id} style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "baseline", flexWrap: "wrap", fontSize: 12.5, marginTop: 3 }}>
      <span style={{ color: "var(--text-dim)" }}>{o.label}</span>
      <span className="ch-serif" style={{ fontSize: 15.5, color: "var(--gold)" }}>{formatMoney(o.model.priceSingle)}</span>
    </span>
  ));
}

function UpsellModal({ groups, cartList, onClose, onFinish }) {
  const [index, setIndex] = useState(0);
  const [choosing, setChoosing] = useState(false);
  const [openName, setOpenName] = useState(null); // producto que se está eligiendo
  const [picks, setPicks] = useState({}); // { "grupo|producto": { id, qty } }
  useEffect(() => {
    const onEsc = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [onClose]);

  const group = groups[index];
  const keyOf = (pr, g = group) => `${g.name}|${pr.name}`;
  const open = group.products.find((pr) => pr.name === openName) || null;
  const openPick = open && picks[keyOf(open)];
  const openOption = openPick && open.options.find((o) => o.product.id === openPick.id);
  const setPick = (pr, pick) => setPicks((all) => {
    const next = { ...all };
    if (pick && pick.qty > 0) next[keyOf(pr)] = pick; else delete next[keyOf(pr)];
    return next;
  });

  // Lo que sube el pedido con lo elegido en esta pregunta (promo de 2 incluida).
  const chosen = group.products.flatMap((pr) => {
    const pick = picks[keyOf(pr)];
    const option = pick && pr.options.find((o) => o.product.id === pick.id);
    return option ? [{ product: option.product, qty: pick.qty }] : [];
  });
  const merged = cartList.map((i) => ({ ...i }));
  for (const c of chosen) {
    const existing = merged.find((i) => i.product.id === c.product.id);
    if (existing) existing.qty += c.qty; else merged.push({ ...c });
  }
  const extra = computeCartPricing(merged).total - computeCartPricing(cartList).total;

  function goNext(finalPicks) {
    if (index + 1 < groups.length) {
      setPicks(finalPicks); setIndex(index + 1); setChoosing(false); setOpenName(null);
      return;
    }
    onFinish(Object.fromEntries(Object.values(finalPicks).map((p) => [p.id, p.qty])));
  }
  function decline() {
    const rest = { ...picks };
    group.products.forEach((pr) => delete rest[keyOf(pr)]);
    goNext(rest);
  }
  function accept() {
    setChoosing(true);
    if (group.products.length === 1) setOpenName(group.products[0].name);
  }

  const grid = { display: "grid", gridTemplateColumns: group.products.length === 1 ? "1fr" : "1fr 1fr", gap: 10 };
  return (
    <div className="ch-modal-backdrop" onClick={onClose}>
      <div
        className="ch-modal" role="dialog" aria-modal="true" aria-labelledby="ch-upsell-title"
        onClick={(e) => e.stopPropagation()}
        style={{ maxHeight: "90vh", display: "flex", flexDirection: "column" }}
      >
        <div style={{ display: "flex", gap: 12, alignItems: "flex-start", marginBottom: 14 }}>
          <h2 id="ch-upsell-title" className="ch-serif" style={{ fontSize: 20, lineHeight: 1.25, margin: 0, flex: 1 }}>
            {choosing ? "¿Cuál quieres?" : `¿Quieres añadir a tu carrito nuestro nuevo producto “${group.name}”?`}
          </h2>
          <button type="button" aria-label="Cerrar" onClick={onClose} style={{ background: "none", border: "none", padding: 6, margin: -6, cursor: "pointer", color: "var(--text-dim)" }}>
            <X size={20} />
          </button>
        </div>

        <div style={{ overflowY: "auto", flex: "1 1 auto", minHeight: 0 }}>
          {!choosing ? (
            <div style={grid}>
              {group.products.map((pr) => (
                <div key={pr.name} style={{ minWidth: 0 }}>
                  <UpsellPhoto src={pr.image} height={150} />
                  <div style={{ fontSize: 14, fontWeight: 600, margin: "8px 0 2px", lineHeight: 1.3 }}>{pr.name}</div>
                  <UpsellPrices options={pr.options} />
                </div>
              ))}
            </div>
          ) : (
            <>
              <div style={grid}>
                {group.products.map((pr) => {
                  const pick = picks[keyOf(pr)];
                  const isOpen = open === pr;
                  return (
                    <button
                      key={pr.name} type="button" aria-pressed={isOpen} onClick={() => setOpenName(pr.name)}
                      className={"ch-pay-option" + (isOpen ? " ch-pay-option-active" : "")}
                      style={{ position: "relative", display: "block", margin: 0, padding: 10, textAlign: "left", fontFamily: "inherit", color: "inherit", minWidth: 0 }}
                    >
                      <UpsellPhoto src={pr.image} height={104} />
                      <span style={{ display: "block", fontSize: 13.5, fontWeight: 600, margin: "8px 0 2px", lineHeight: 1.3 }}>{pr.name}</span>
                      <UpsellPrices options={pr.options} />
                      {pick && (
                        <span style={{ position: "absolute", top: 6, right: 6, minWidth: 24, height: 24, padding: "0 7px", borderRadius: 999, background: "var(--gold)", color: "#14150F", border: "2px solid var(--surface)", fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>{pick.qty}</span>
                      )}
                    </button>
                  );
                })}
              </div>

              {open && (
                <div style={{ marginTop: 14 }}>
                  {open.description && <p style={{ fontSize: 12.5, color: "var(--text-dim)", lineHeight: 1.5, margin: "0 0 12px", whiteSpace: "pre-line" }}>{open.description}</p>}
                  <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 8 }}>¿En qué presentación?</div>
                  <div role="radiogroup" aria-label="Presentación" style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    {open.options.map((o) => {
                      const on = openOption === o;
                      const promo = o.model.priceDuo > 0 && o.model.priceDuo < o.model.priceSingle * 2;
                      return (
                        <button
                          key={o.product.id} type="button" role="radio" aria-checked={on}
                          onClick={() => setPick(open, { id: o.product.id, qty: Math.min(o.max, openPick?.qty || 1) })}
                          className={"ch-pay-option" + (on ? " ch-pay-option-active" : "")}
                          style={{ flex: "1 1 120px", margin: 0, fontFamily: "inherit", color: "inherit", textAlign: "left" }}
                        >
                          <span style={{ flex: 1, minWidth: 0 }}>
                            <span style={{ display: "block", fontSize: 13.5, fontWeight: 600 }}>{o.label}</span>
                            <span className="ch-serif" style={{ fontSize: 16, color: "var(--gold)" }}>{formatMoney(o.model.priceSingle)}</span>
                            {promo && <span style={{ display: "block", fontSize: 11.5, color: "var(--text-dim)" }}>2 por {formatMoney(o.model.priceDuo)}</span>}
                          </span>
                          <span className={"ch-pay-radio" + (on ? " ch-pay-radio-active" : "")} />
                        </button>
                      );
                    })}
                  </div>
                  {openOption && (
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 14 }}>
                      <span style={{ fontSize: 13, color: "var(--text-dim)" }}>{openPick.qty >= openOption.max ? "Es todo lo que queda" : "Cantidad"}</span>
                      <QuantityStepper
                        qty={openPick.qty}
                        onDecrement={() => setPick(open, { ...openPick, qty: openPick.qty - 1 })}
                        onIncrement={() => setPick(open, { ...openPick, qty: Math.min(openOption.max, openPick.qty + 1) })}
                      />
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 16 }}>
          {choosing ? (
            <button type="button" className="ch-btn ch-btn-primary ch-btn-block" disabled={chosen.length === 0} onClick={() => goNext(picks)}>
              {chosen.length > 0 ? `Añadir al carrito · +${formatMoney(extra)}` : open ? "Elige la presentación" : "Elige un producto"}
            </button>
          ) : (
            <button type="button" className="ch-btn ch-btn-primary ch-btn-block" onClick={accept}>Sí, quiero</button>
          )}
          <button type="button" className="ch-btn ch-btn-ghost ch-btn-block" onClick={decline}>Por ahora no</button>
        </div>
      </div>
    </div>
  );
}

// Campo de dirección con autocompletado y confirmación de Google Maps.
// El cliente escribe, Google le muestra un menú con direcciones reales que
// coinciden, y solo al ELEGIR una de esa lista queda "confirmada" — evita
// que un error de dedo o una calle mal escrita mande al repartidor a otro
// lado. Si el cliente vuelve a editar el texto a mano después de confirmar,
// se le quita la confirmación y tiene que volver a elegir de la lista.
function AddressAutocompleteInput({ value, confirmed, onChangeText, onSelectPlace }) {
  const inputRef = useRef(null);
  const autocompleteRef = useRef(null);
  const [mapsReady, setMapsReady] = useState(null); // null = cargando, true/false ya se supo

  useEffect(() => {
    let cancelled = false;
    loadGoogleMapsPlaces().then((ok) => {
      if (cancelled) return;
      setMapsReady(ok);
      if (ok && inputRef.current && window.google?.maps?.places) {
        autocompleteRef.current = new window.google.maps.places.Autocomplete(inputRef.current, {
          fields: ["formatted_address", "geometry", "place_id"],
          componentRestrictions: { country: "mx" },
        });
        autocompleteRef.current.addListener("place_changed", () => {
          const place = autocompleteRef.current.getPlace();
          if (!place || !place.geometry || !place.geometry.location) return;
          const lat = place.geometry.location.lat();
          const lng = place.geometry.location.lng();
          const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}&query_place_id=${place.place_id}`;
          onSelectPlace({
            address: place.formatted_address || inputRef.current.value,
            placeId: place.place_id,
            lat, lng, mapsUrl,
          });
        });
      }
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div>
      <input
        ref={inputRef}
        className="ch-input"
        value={value}
        onChange={(e) => onChangeText(e.target.value)}
        placeholder="Empieza a escribir tu calle y número…"
        autoComplete="off"
      />
      {mapsReady === true && (
        confirmed ? (
          <div style={{ marginTop: 8, display: "inline-flex", alignItems: "center", gap: 6, background: "var(--surface-2)", border: "1px solid var(--border)", color: "var(--text-dim)", fontSize: 11.5, padding: "5px 10px", borderRadius: 999 }}>
            <Check size={12} /> Dirección confirmada con Google Maps
          </div>
        ) : (
          <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 6 }}>
            Elige tu dirección de la lista que aparece al escribir — así queda confirmada con Google Maps.
          </div>
        )
      )}
      {mapsReady === false && (
        <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 6 }}>
          No se pudo cargar el confirmador de direcciones — escribe tu dirección completa y con la mayor precisión posible.
        </div>
      )}
    </div>
  );
}

function CheckoutView({ cartList, pricing, checkoutInfo, setCheckoutInfo, creditAvailable = 0, onBack, waLink, buildCartMessage, onConfirm, navigateAfterConfirm }) {
  const [touched, setTouched] = useState(false);
  // Cotización de envío: se recalcula sola cada vez que el cliente confirma
  // una dirección de la lista de Google (así ya trae latitud/longitud).
  const [envio, setEnvio] = useState({ status: "idle", costo: null });
  useEffect(() => {
    const lat = checkoutInfo.addressLat;
    const lng = checkoutInfo.addressLng;
    if (!checkoutInfo.addressConfirmed || lat == null || lng == null) {
      setEnvio({ status: "idle", costo: null });
      return undefined;
    }
    let cancelled = false;
    setEnvio({ status: "loading", costo: null });
    cotizarEnvio(lat, lng).then((r) => { if (!cancelled) setEnvio(r); });
    return () => { cancelled = true; };
  }, [checkoutInfo.addressConfirmed, checkoutInfo.addressLat, checkoutInfo.addressLng]);
  const shippingCost = envio.status === "ok" ? envio.costo : null;
  if (cartList.length === 0) {
    return (
      <div style={{ paddingTop: 20 }}>
        <button onClick={onBack} style={{ background: "none", border: "none", color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6, cursor: "pointer", padding: 0, marginBottom: 16 }}>
          <ArrowLeft size={16} /> Volver
        </button>
        <LockedState onLogin={onBack} message="Tu pedido está vacío. Agrega sabores desde el catálogo." cta="Ir al catálogo" />
      </div>
    );
  }

  // Si el autocompletado de Google Maps cargó bien, exigimos que la
  // dirección venga confirmada de la lista (evita errores de escritura).
  // Si por algún motivo no cargó (sin internet en ese momento, bloqueado,
  // etc.), no se le bloquea el pedido al cliente por una falla ajena a él —
  // basta con que haya escrito algo.
  const mapsAvailable = typeof window !== "undefined" && !!window.google?.maps?.places;
  const isValid = !!checkoutInfo.paymentMethod && checkoutInfo.address.trim().length > 0 && (!mapsAvailable || checkoutInfo.addressConfirmed) && envio.status !== "fuera" && envio.status !== "loading";
  // El crédito se aplica entero hasta donde alcance, pero nunca por encima del
  // 30% del pedido (ver CREDIT_MAX_PERCENT) — es la regla que evita que una
  // compra salga gratis o que la tienda pierda dinero en ella.
  const creditCap = maxCreditForOrder(pricing.total);
  const creditUsed = checkoutInfo.useCredit ? creditAppliedFor(pricing.total, creditAvailable) : 0;
  const cappedByRule = checkoutInfo.useCredit && creditAvailable > creditCap;
  const toPay = pricing.total - creditUsed;
  const insuranceQty = countItems(cartList);
  const insurance = SEGURO_POR_ARTICULO * insuranceQty;
  const message = buildCartMessage(cartList, pricing, { ...checkoutInfo, creditUsed, toPay, shippingCost, insurance, insuranceQty, insuranceRate: SEGURO_POR_ARTICULO });

  function paymentIcon(icon) {
    if (icon === "cash") return <Banknote size={18} />;
    if (icon === "transfer") return <Landmark size={18} />;
    return <Banknote size={18} />;
  }

  function handleSend(e) {
    if (!isValid) {
      e.preventDefault();
      setTouched(true);
      return;
    }
    onConfirm({ ...checkoutInfo, shippingCost, insuranceRate: SEGURO_POR_ARTICULO });
    navigateAfterConfirm();
  }

  return (
    <div style={{ paddingTop: 20 }}>
      <button onClick={onBack} style={{ background: "none", border: "none", color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 6, cursor: "pointer", padding: 0, marginBottom: 16 }}>
        <ArrowLeft size={16} /> Volver al pedido
      </button>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Cómo quieres pagar y recibirlo</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13, marginTop: 4 }}>
        Esto se incluye en el mensaje que enviaremos por WhatsApp para confirmar tu pedido.
      </p>

      <div style={{ marginTop: 20 }}>
        <div className="ch-label" style={{ marginBottom: 10 }}>Método de pago</div>
        {PAYMENT_METHODS.map((m) => (
          <div
            key={m.id}
            className={"ch-pay-option" + (checkoutInfo.paymentMethod === m.id ? " ch-pay-option-active" : "")}
            onClick={() => setCheckoutInfo((c) => ({ ...c, paymentMethod: m.id }))}
          >
            <div className="ch-pay-option-icon">{paymentIcon(m.icon)}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>{m.label}</div>
              <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>{m.description}</div>
            </div>
            <div className={"ch-pay-radio" + (checkoutInfo.paymentMethod === m.id ? " ch-pay-radio-active" : "")} />
          </div>
        ))}
        {touched && !checkoutInfo.paymentMethod && (
          <div style={{ color: "var(--rust)", fontSize: 12, marginTop: 4 }}>Elige un método de pago.</div>
        )}
      </div>

      <div style={{ marginTop: 22 }}>
        <div className="ch-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <MapPin size={14} /> Dirección de entrega
        </div>
        <div className="ch-input-group" style={{ marginTop: 6 }}>
          <AddressAutocompleteInput
            value={checkoutInfo.address}
            confirmed={checkoutInfo.addressConfirmed}
            onChangeText={(text) =>
              setCheckoutInfo((c) => ({
                ...c,
                address: text,
                // Si edita el texto a mano, ya no cuenta como confirmada por
                // Maps hasta que vuelva a elegir una opción de la lista.
                addressConfirmed: false,
                addressPlaceId: "",
                addressLat: null,
                addressLng: null,
                addressMapsUrl: "",
              }))
            }
            onSelectPlace={({ address, placeId, lat, lng, mapsUrl }) =>
              setCheckoutInfo((c) => ({
                ...c,
                address,
                addressConfirmed: true,
                addressPlaceId: placeId,
                addressLat: lat,
                addressLng: lng,
                addressMapsUrl: mapsUrl,
              }))
            }
          />
        </div>
        {touched && !checkoutInfo.address.trim() && (
          <div style={{ color: "var(--rust)", fontSize: 12, marginTop: -10, marginBottom: 10 }}>Escribe la dirección de entrega.</div>
        )}
        {touched && mapsAvailable && checkoutInfo.address.trim() && !checkoutInfo.addressConfirmed && (
          <div style={{ color: "var(--rust)", fontSize: 12, marginTop: -10, marginBottom: 10 }}>Elige tu dirección de la lista para confirmarla.</div>
        )}
        <label className="ch-label">Referencia del lugar (opcional)</label>
        <textarea
          className="ch-input ch-textarea"
          value={checkoutInfo.reference}
          onChange={(e) => setCheckoutInfo((c) => ({ ...c, reference: e.target.value }))}
          placeholder="Ej. Casa color azul con portón negro, frente a la tienda OXXO · Depa 3B, edificio con fachada gris"
          rows={3}
        />
      </div>

      {creditAvailable > 0 && (
        <div className="ch-card" style={{ marginTop: 20, borderColor: "var(--gold-dim)" }}>
          <div style={{ display: "flex", gap: 11, alignItems: "flex-start" }}>
            <input
              type="checkbox"
              checked={!!checkoutInfo.useCredit}
              onChange={(e) => setCheckoutInfo((c) => ({ ...c, useCredit: e.target.checked }))}
              style={{ marginTop: 3, width: 17, height: 17, accentColor: "var(--gold)" }}
              id="ch-use-credit"
            />
            <label htmlFor="ch-use-credit" style={{ flex: 1, cursor: "pointer" }}>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                Usar mi crédito de {formatMoney(creditAvailable)}
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 3, lineHeight: 1.45 }}>
                Cubre hasta el {Math.round(CREDIT_MAX_PERCENT * 100)}% del total de tu pedido. Lo que no se use por este límite se queda en tu cuenta para tu siguiente compra.
              </div>
              {checkoutInfo.useCredit && (
                <div style={{ fontSize: 11.5, color: "var(--gold)", marginTop: 6 }}>
                  En este pedido de {formatMoney(pricing.total)} se aplican {formatMoney(creditUsed)}{cappedByRule ? ` (tope del ${Math.round(CREDIT_MAX_PERCENT * 100)}%)` : ""}.
                </div>
              )}
            </label>
          </div>
        </div>
      )}

      {/* Aviso de envío: siempre visible, para todos, y más notorio si hay
          crédito aplicado (para que quede claro que el envío no baja a $0). */}
      <div
        className="ch-card"
        style={{
          marginTop: 14,
          background: creditUsed > 0 ? "rgba(196,120,95,0.08)" : "var(--surface)",
          borderColor: creditUsed > 0 ? "var(--rust)" : "var(--border)",
          display: "flex", gap: 10, alignItems: "flex-start",
        }}
      >
        <MapPin size={16} color={creditUsed > 0 ? "var(--rust)" : "var(--text-dim)"} style={{ flexShrink: 0, marginTop: 1 }} />
        <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.5 }}>
          {envio.status === "loading" && "Calculando tu envío…"}
          {envio.status === "ok" && <>El envío se calcula según tu dirección y se suma al total{creditUsed > 0 ? <>. <strong>No se cubre con tu crédito</strong></> : ""}.</>}
          {envio.status === "fuera" && <span style={{ color: "var(--rust)" }}>Por ahora tu dirección queda fuera de nuestra zona de entrega. Prueba con otra dirección o escríbenos por WhatsApp.</span>}
          {envio.status === "idle" && "Elige tu dirección de la lista y aquí verás el costo de tu envío."}
          {envio.status === "error" && <>No pudimos calcular tu envío en este momento: lo cotizamos contigo por WhatsApp al confirmar. El envío <strong>no está incluido</strong> en este total.</>}
        </div>
      </div>

      {/* Aviso de comisión de seguro de producto: es obligatoria, por eso solo
          se notifica (sin casilla para aceptar o rechazar). */}
      <div className="ch-card" style={{ marginTop: 14, borderColor: "var(--gold-dim)", background: "rgba(212,175,106,0.06)" }}>
        <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
          <ShieldCheck size={18} color="var(--gold)" style={{ flexShrink: 0, marginTop: 1 }} />
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 13.5, fontWeight: 600 }}>Comisión de seguro de producto</div>
            <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.55, marginTop: 4 }}>
              Cada artículo de tu pedido lleva una cuota de <strong>{formatMoney(SEGURO_POR_ARTICULO)}</strong> que lo asegura contra
              robo por parte del repartidor o decomiso por parte de autoridades. Si algo así llegara a pasar,
              <strong> la reposición de tu producto no tiene ningún costo para ti</strong>.
            </div>
            <div style={{ fontSize: 12, color: "var(--gold)", marginTop: 8, lineHeight: 1.5 }}>
              {insuranceQty} artículo{insuranceQty === 1 ? "" : "s"} × {formatMoney(SEGURO_POR_ARTICULO)} = <strong>{formatMoney(insurance)}</strong>. Esta cuota es obligatoria y ya está incluida en tu total.
            </div>
          </div>
        </div>
      </div>

      <div className="ch-card" style={{ marginTop: 12 }}>
        <Row label="Subtotal del pedido" value={formatMoney(pricing.total)} />
        {creditUsed > 0 && (
          <Row label="Crédito de recompensas aplicado" value={"–" + formatMoney(creditUsed)} />
        )}
        <Row label={`Comisión de seguro de producto (${insuranceQty} × ${formatMoney(SEGURO_POR_ARTICULO)})`} value={formatMoney(insurance)} />
        {shippingCost !== null && <Row label="Envío" value={formatMoney(shippingCost)} />}
        <Row label="Total a pagar" value={formatMoney(toPay + (shippingCost ?? 0) + insurance)} bold />
        {creditUsed > 0 && creditAvailable - creditUsed > 0 && (
          <div style={{ fontSize: 11.5, color: "var(--gold)", paddingTop: 6 }}>
            Te quedan {formatMoney(creditAvailable - creditUsed)} de crédito para tu siguiente pedido.
          </div>
        )}
      </div>

      <a
        className="ch-btn ch-btn-primary ch-btn-block ch-link-plain"
        style={{ marginTop: 18, opacity: isValid ? 1 : 0.55 }}
        href={isValid ? waLink(message) : undefined}
        target="_blank" rel="noopener noreferrer"
        onClick={handleSend}
      >
        <MessageCircle size={16} /> Finalizar pedido por WhatsApp
      </a>
    </div>
  );
}

function OrderSuccessView({ order, onDone }) {
  return (
    <div style={{ paddingTop: 40, textAlign: "center" }}>
      <div style={{ width: 52, height: 52, borderRadius: 999, background: "rgba(127,184,138,0.15)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
        <Check size={26} color="var(--green)" />
      </div>
      <h1 className="ch-serif" style={{ fontSize: 22 }}>¡Tu pedido fue registrado!</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 6 }}>Lo enviamos por WhatsApp para confirmar entrega y pago.</p>

      <div className="ch-card" style={{ textAlign: "left", marginTop: 20 }}>
        {order.items.map((it, i) => <Row key={i} label={`${it.qty} x ${it.name}`} value="" />)}
        <Row label="Subtotal" value={formatMoney(order.subtotal ?? order.pricing.total)} />
        {order.creditUsed > 0 && <Row label="Crédito de recompensas" value={"–" + formatMoney(order.creditUsed)} />}
        {seguroDe(order.items, order.insuranceRate) > 0 && <Row label={`Comisión de seguro de producto (${countItems(order.items)} × ${formatMoney(order.insuranceRate)})`} value={formatMoney(seguroDe(order.items, order.insuranceRate))} />}
        {typeof order.shippingCost === "number" && <Row label="Envío" value={formatMoney(order.shippingCost)} />}
        <Row label="Total a pagar" value={formatMoney((order.total ?? order.pricing.total) + (typeof order.shippingCost === "number" ? order.shippingCost : 0) + seguroDe(order.items, order.insuranceRate))} bold />
        {order.pointsEarned !== null && <Row label="Puntos obtenidos" value={"+" + formatPoints(order.pointsEarned)} bold />}
      </div>

      {(order.paymentMethod || order.address) && (
        <div className="ch-card" style={{ textAlign: "left", marginTop: 12 }}>
          {order.paymentMethod && <Row label="Método de pago" value={PAYMENT_METHODS.find((m) => m.id === order.paymentMethod)?.label || order.paymentMethod} />}
          {order.address && (
            <div style={{ padding: "8px 0" }}>
              <div style={{ color: "var(--text-dim)", fontSize: 13.5, marginBottom: 4 }}>Dirección</div>
              <div style={{ fontSize: 13, lineHeight: 1.5 }}>{order.address}</div>
              {order.reference && <div style={{ fontSize: 12, color: "var(--text-faint)", marginTop: 4 }}>Referencia: {order.reference}</div>}
            </div>
          )}
        </div>
      )}

      <button className="ch-btn ch-btn-primary ch-btn-block" style={{ marginTop: 22 }} onClick={onDone}>
        {order.guest ? "Volver al catálogo" : "Ver mis pedidos"}
      </button>
    </div>
  );
}

/* ============================================================================
   PEDIDOS
============================================================================ */
function OrdersView({ orders, transactions, onGoHistory, onRetrySync }) {
  return (
    <div style={{ paddingTop: 20 }}>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Mis pedidos</h1>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: 18 }}>
        <h2 className="ch-section-title" style={{ margin: 0 }}>Actividad reciente</h2>
      </div>
      <div className="ch-card" style={{ marginTop: 10, marginBottom: 22 }}>
        {(!transactions || transactions.length === 0) && <EmptyRow text="Aún no tienes movimientos." />}
        {(transactions || []).slice(0, 4).map((t) => <ActivityRow key={t.id} t={t} />)}
        {transactions && transactions.length > 0 && (
          <button onClick={onGoHistory} className="ch-btn ch-btn-ghost ch-btn-block" style={{ marginTop: 14 }}>Ver historial completo</button>
        )}
      </div>

      <h2 className="ch-section-title" style={{ margin: "0 0 10px" }}>Pedidos</h2>
      {orders.length === 0 ? (
        <div className="ch-card" style={{ marginTop: 20 }}><EmptyRow text="Aún no tienes pedidos. Explora el catálogo para hacer el primero." /></div>
      ) : (
        <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 12 }}>
          {orders.map((o) => (
            <div key={o.id} className="ch-card">
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ fontWeight: 600, fontSize: 14 }}>Pedido #{o.id.replace(/\D/g, "").slice(-5) || "10482"}</span>
                <span className="ch-tag ch-tag-almost">{o.status}</span>
              </div>
              <div style={{ color: "var(--text-faint)", fontSize: 12.5, margin: "4px 0 10px" }}>{formatDate(o.date)}</div>
              {o.items && o.items.length > 0 && (
                <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 8 }}>
                  {o.items.map((it, i) => <div key={i}>{it.qty} x {it.name}</div>)}
                </div>
              )}
              {o.creditUsed > 0 && <Row label="Subtotal" value={formatMoney(o.subtotal ?? o.total)} />}
              {o.creditUsed > 0 && <Row label="Crédito de recompensas" value={"–" + formatMoney(o.creditUsed)} />}
              <Row label={o.creditUsed > 0 ? "Total a pagar" : "Total"} value={formatMoney(o.total)} />
              {seguroDe(o.items, o.insuranceRate) > 0 && <Row label={`Comisión de seguro de producto (${countItems(o.items)} × ${formatMoney(o.insuranceRate)})`} value={formatMoney(seguroDe(o.items, o.insuranceRate))} />}
              {typeof o.shippingCost === "number" && <Row label="Envío" value={formatMoney(o.shippingCost)} />}
              {(seguroDe(o.items, o.insuranceRate) > 0 || typeof o.shippingCost === "number") && <Row label="Total con envío y seguro" value={formatMoney(o.total + (typeof o.shippingCost === "number" ? o.shippingCost : 0) + seguroDe(o.items, o.insuranceRate))} bold />}
              <Row label="Puntos obtenidos" value={"+" + formatPoints(o.pointsEarned)} bold />
              {o.paymentMethod && <Row label="Pago" value={PAYMENT_METHODS.find((m) => m.id === o.paymentMethod)?.label || o.paymentMethod} />}
              {o.address && (
                <div style={{ padding: "8px 0 0" }}>
                  <div style={{ color: "var(--text-dim)", fontSize: 12.5, marginBottom: 3 }}>Dirección</div>
                  <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>{o.address}{o.reference ? ` · ${o.reference}` : ""}</div>
                </div>
              )}
              {o.syncError && o.status === "Pendiente" && !o.dbOrderId && (
                <div style={{ marginTop: 10, padding: "10px 12px", borderRadius: 10, background: "rgba(196,120,95,0.08)", border: "1px solid var(--rust)" }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--rust)" }}>⚠️ No se sincronizó con el panel</div>
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 4, lineHeight: 1.45, wordBreak: "break-word" }}>{o.syncError}</div>
                  {onRetrySync && (
                    <button onClick={() => onRetrySync(o)} className="ch-btn ch-btn-secondary" style={{ marginTop: 8 }}>Reintentar</button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ============================================================================
   REFERIDOS
============================================================================ */
function ReferralsView({ customer, stats, onCopy, onShared }) {
  const [copied, setCopied] = useState(false);
  const link = referralLink(customer.referralCode);

  // Copiado real al portapapeles, con respaldo para navegadores viejos o
  // contextos sin permiso (el enlace nunca se queda sin copiar).
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = link;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (e2) { /* sin portapapeles */ }
      document.body.removeChild(ta);
    }
    setCopied(true);
    onCopy();
    onShared();
    window.setTimeout(() => setCopied(false), 1800);
  }

  // Compartir nativo (WhatsApp, mensajes, etc.) donde el dispositivo lo permita.
  async function share() {
    const text = `Te comparto The King Shop. Entra con mi enlace y los dos ganamos puntos: ${link}`;
    if (navigator.share) {
      try { await navigator.share({ title: "The King Shop", text, url: link }); onShared(); return; } catch (e) { return; }
    }
    window.open(waLink(text), "_blank", "noopener,noreferrer");
    onShared();
  }

  return (
    <div style={{ paddingTop: 20 }}>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Invita a un amigo</h1>
      <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4 }}>
        Ganas {formatPoints(REFERRAL_POINTS_REFERRER)} puntos cuando tu invitado hace su primera compra. Él empieza con {formatPoints(REFERRAL_POINTS_REFERRED)}.
      </p>

      <div className="ch-card" style={{ marginTop: 18, textAlign: "center" }}>
        <div style={{ fontSize: 12, color: "var(--text-dim)" }}>Tu código</div>
        <div className="ch-serif" style={{ fontSize: 24, margin: "6px 0 14px" }}>{customer.referralCode}</div>
        <div style={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 10, padding: "10px 12px", fontSize: 12, color: "var(--text-dim)", marginBottom: 14, wordBreak: "break-all" }}>
          {link}
        </div>
        <div style={{ display: "flex", gap: 10 }}>
          <button className="ch-btn ch-btn-secondary" style={{ flex: 1 }} onClick={copy}>
            {copied ? <><Check size={15} /> Copiado</> : <><Copy size={15} /> Copiar enlace</>}
          </button>
          <button className="ch-btn ch-btn-primary" style={{ flex: 1 }} onClick={share}>Compartir</button>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 18 }}>
        <StatBox label="Veces compartido" value={stats.invited} />
        <StatBox label="Se registraron" value={stats.registered} />
        <StatBox label="Ya compraron" value={stats.purchased} />
        <StatBox label="Puntos ganados" value={formatPoints(stats.pointsEarned)} />
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>Tus invitados</div>
      <div className="ch-card">
        {stats.friends.length === 0 ? (
          <EmptyRow text="Todavía nadie se registra con tu enlace." />
        ) : stats.friends.map((f) => (
          <div key={f.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>{f.name}</div>
              <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>
                Se registró el {formatDate(f.joinedAt)}
                {f.firstPurchaseAt ? ` · compró el ${formatDate(f.firstPurchaseAt)}` : ""}
              </div>
            </div>
            <span className={"ch-tag " + (f.rewarded ? "ch-tag-available" : "ch-tag-almost")} style={{ flexShrink: 0 }}>
              {f.rewarded ? `+${formatPoints(REFERRAL_POINTS_REFERRER)} pts` : "Falta su 1ª compra"}
            </span>
          </div>
        ))}
      </div>

      <p style={{ color: "var(--text-faint)", fontSize: 12, marginTop: 16, lineHeight: 1.5 }}>
        El enlace deja marcada la invitación en la cuenta de tu amigo desde que se registra. Los puntos se acreditan
        cuando su primera compra queda confirmada, así haya sido por la página o por WhatsApp.
      </p>
    </div>
  );
}
function StatBox({ label, value }) {
  return (
    <div className="ch-card" style={{ textAlign: "center" }}>
      <div className="ch-serif" style={{ fontSize: 22 }}>{value}</div>
      <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 4 }}>{label}</div>
    </div>
  );
}

/* ============================================================================
   PERFIL
============================================================================ */
function ProfileView({ customer, onSave, onLogout }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ name: customer.name, phone: customer.phone, email: customer.email || "" });

  function save() {
    onSave(form);
    setEditing(false);
  }

  return (
    <div style={{ paddingTop: 20 }}>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Mi perfil</h1>

      <div className="ch-card" style={{ marginTop: 18 }}>
        {editing ? (
          <>
            <div className="ch-input-group"><label className="ch-label">Nombre</label><input className="ch-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div className="ch-input-group"><label className="ch-label">Teléfono</label><input className="ch-input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></div>
            <div className="ch-input-group"><label className="ch-label">Email</label><input className="ch-input" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
            <div style={{ display: "flex", gap: 10 }}>
              <button className="ch-btn ch-btn-ghost" style={{ flex: 1 }} onClick={() => setEditing(false)}>Cancelar</button>
              <button className="ch-btn ch-btn-primary" style={{ flex: 1 }} onClick={save}>Guardar</button>
            </div>
          </>
        ) : (
          <>
            <Row label="Nombre" value={customer.name} />
            <Row label="Teléfono" value={customer.phone} />
            <Row label="Email" value={customer.email} />
            <Row label="Fecha de registro" value={formatDate(customer.createdAt)} />
            <Row label="ID de cliente" value={customer.id} />
            <Row label="Nivel" value={customer.membershipLevel} />
            <button className="ch-btn ch-btn-secondary ch-btn-block" style={{ marginTop: 16 }} onClick={() => setEditing(true)}>Editar perfil</button>
          </>
        )}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 14 }}>
        <StatBox label="Puntos actuales" value={formatPoints(customer.pointsBalance)} />
        <StatBox label="Total gastado" value={formatMoney(customer.totalSpent)} />
        <StatBox label="Número de compras" value={customer.totalPurchases} />
        <StatBox label="Última compra" value={customer.lastPurchase ? formatDate(customer.lastPurchase) : "—"} />
      </div>

      <button className="ch-btn ch-btn-ghost ch-btn-block" style={{ marginTop: 22 }} onClick={onLogout}>
        <LogOut size={16} /> Cerrar sesión
      </button>
    </div>
  );
}

/* ============================================================================
   HISTORIAL DE PUNTOS
============================================================================ */
function PointsHistoryView({ customer, transactions, filter, setFilter }) {
  const earned = transactions.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0);
  const used = transactions.filter((t) => t.amount < 0).reduce((s, t) => s + Math.abs(t.amount), 0);

  const filters = [
    { id: "all", label: "Todos" },
    { id: "earned", label: "Ganados" },
    { id: "used", label: "Utilizados" },
    { id: "bonus", label: "Bonificaciones" },
  ];

  return (
    <div style={{ paddingTop: 20 }}>
      <h1 className="ch-serif" style={{ fontSize: 24 }}>Mis puntos</h1>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginTop: 16 }}>
        <StatBox label="Saldo actual" value={formatPoints(customer.pointsBalance)} />
        <StatBox label="Ganados" value={formatPoints(earned)} />
        <StatBox label="Utilizados" value={formatPoints(used)} />
      </div>

      <div style={{ display: "flex", gap: 8, marginTop: 20, overflowX: "auto", paddingBottom: 2 }}>
        {filters.map((f) => (
          <button key={f.id} onClick={() => setFilter(f.id)}
            className={"ch-btn " + (filter === f.id ? "ch-btn-primary" : "ch-btn-secondary")}
            style={{ padding: "8px 14px", fontSize: 12.5, whiteSpace: "nowrap" }}>
            {f.label}
          </button>
        ))}
      </div>

      <div className="ch-card" style={{ marginTop: 16 }}>
        {transactions.length === 0 ? <EmptyRow text="Sin movimientos en este filtro." /> : transactions.map((t) => <ActivityRow key={t.id} t={t} />)}
      </div>
    </div>
  );
}

/* ============================================================================
   ESTADO BLOQUEADO (sin sesión en zonas protegidas)
============================================================================ */
function LockedState({ onLogin, message, cta }) {
  return (
    <div className="ch-locked">
      <div style={{ width: 52, height: 52, borderRadius: 999, background: "var(--surface-2)", border: "1px solid var(--border)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 18px" }}>
        <Lock size={22} color="var(--text-dim)" />
      </div>
      <p style={{ color: "var(--text-dim)", fontSize: 14.5, marginBottom: 20 }}>
        {message || "Inicia sesión para consultar tu cuenta."}
      </p>
      <button className="ch-btn ch-btn-primary" onClick={onLogin}>{cta || "Iniciar sesión"}</button>
    </div>
  );
}

/* ============================================================================
   PANEL DE ADMINISTRADOR (reportes internos — NO es para clientes)
   ⚠️ Importante: esta vista hoy es accesible desde el menú como cualquier
   otra. Antes de usarla en producción hay que protegerla con un inicio de
   sesión de administrador separado (roles/permiso), para que ningún cliente
   pueda verla. Con el estado actual (en memoria del navegador) los números
   son demo/locales; para que reflejen a todos los clientes reales hace falta
   mover customers/orders a un backend (ver nota de arquitectura al final).
============================================================================ */
function AdminOrdersTab({ stats, customers, onConfirmOrder, onCancelOrder, onUpdateOrderItemQty, onApplyPromoToOrder, onRefresh, refreshing, soundOn, onToggleSound, rewardsToDeliver = [], onMarkRewardDelivered, onOpenHistory }) {
  const customerById = (id) => customers.find((c) => c.id === id);
  const [confirmingId, setConfirmingId] = useState(null);
  const [confirmError, setConfirmError] = useState(null); // { orderId, text }
  const [syncInfo, setSyncInfo] = useState(null); // resultado de la última lectura a Supabase

  async function handleRefresh() {
    if (!onRefresh) return;
    setSyncInfo(null);
    const r = await onRefresh();
    setSyncInfo(r || null);
  }
  useEffect(() => { handleRefresh(); }, []);

  async function handleCancel(order) {
    if (!window.confirm("¿Cancelar este pedido? No se descuenta stock ni se dan puntos.")) return;
    setConfirmingId(order.id);
    setConfirmError(null);
    const result = await onCancelOrder(order.customerId, order.id);
    setConfirmingId(null);
    if (!result?.ok) setConfirmError({ orderId: order.id, text: result?.error || "No se pudo cancelar el pedido." });
  }

  async function handleConfirm(order) {
    setConfirmingId(order.id);
    setConfirmError(null);
    const result = await onConfirmOrder(order.customerId, order.id);
    setConfirmingId(null);
    if (!result.ok) setConfirmError({ orderId: order.id, text: result.error || "No se pudo confirmar el pedido." });
  }

  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 18, marginBottom: 10 }}>
        <div className="ch-section-title" style={{ marginTop: 0, marginBottom: 0, flex: "1 1 160px", minWidth: 0 }}>
          Pedidos por confirmar {stats.pendingOrders.length > 0 && `(${stats.pendingOrders.length})`}
        </div>
        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
          {onToggleSound && (
            <button
              onClick={onToggleSound}
              title={soundOn ? "Sonido de pedidos nuevos activado" : "Sonido silenciado"}
              style={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 10, padding: "6px 10px", fontSize: 12, color: "var(--text-dim)", cursor: "pointer", fontFamily: "'Inter', sans-serif", whiteSpace: "nowrap" }}
            >
              {soundOn ? "🔔 Sonido" : "🔕 Silencio"}
            </button>
          )}
          {onRefresh && (
            <button
              onClick={handleRefresh}
              disabled={refreshing}
              style={{ background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 10, padding: "6px 10px", fontSize: 12, color: "var(--text-dim)", cursor: refreshing ? "default" : "pointer", fontFamily: "'Inter', sans-serif", whiteSpace: "nowrap" }}
            >
              {refreshing ? "Actualizando…" : "Actualizar"}
            </button>
          )}
        </div>
      </div>
      <p style={{ color: "var(--text-faint)", fontSize: 12, marginTop: -6, marginBottom: 10 }}>
        Ajusta cantidades si algo cambió en WhatsApp, y confirma solo cuando el pago ya se haya recibido —
        ahí se descuenta el stock real y se otorgan los puntos. El panel se actualiza solo cada
        20 segundos y suena una campanita cuando llega un pedido nuevo (toca cualquier parte de la
        página una vez para que el navegador permita el sonido).
      </p>
      {syncInfo && (syncInfo.error || (syncInfo.diag && (!syncInfo.diag.hasSession || !syncInfo.diag.isAdmin || syncInfo.diag.clientesError))) && (
        <div style={{ fontSize: 11.5, lineHeight: 1.5, padding: "8px 10px", borderRadius: 10, marginBottom: 10, background: syncInfo.error || (syncInfo.diag && !syncInfo.diag.isAdmin) ? "rgba(196,120,95,0.08)" : "var(--surface-2)", border: "1px solid " + (syncInfo.error || (syncInfo.diag && !syncInfo.diag.isAdmin) ? "var(--rust)" : "var(--border)"), color: "var(--text-dim)", wordBreak: "break-word" }}>
          {syncInfo.error && <>⚠️ {syncInfo.error}</>}
          {syncInfo.diag && (
            <>
              {!syncInfo.diag.hasSession && <div>⚠️ Esta pestaña no tiene sesión de Supabase. Cierra sesión de admin y vuelve a entrar con correo y contraseña.</div>}
              {syncInfo.diag.hasSession && !syncInfo.diag.isAdmin && <div>⚠️ La sesión activa no es de administrador (¿quedó una cuenta de cliente abierta en este navegador?). Cierra sesión y entra como admin.</div>}
              {syncInfo.diag.clientesError && <div>⚠️ No se pudieron leer los clientes: {syncInfo.diag.clientesError}</div>}
            </>
          )}
        </div>
      )}
      {stats.pendingOrders.length === 0 ? (
        <div className="ch-card"><EmptyRow text="No hay pedidos pendientes por confirmar." /></div>
      ) : stats.pendingOrders.map((order) => {
        const customer = customerById(order.customerId);
        return (
          <div key={order.id} className="ch-card" style={{ marginBottom: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
              <div style={{ fontWeight: 600, fontSize: 14.5 }}>
                {customer?.name || "Cliente"}
                {customer?.status === "provisional" && <span style={{ color: "var(--gold)", fontWeight: 600 }}> · Sin registrar</span>}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-faint)" }}>Folio {order.id} · {formatDate(order.date)}{order.orderTime ? ` · ${formatTime(order.orderTime)}` : ""}</div>
            </div>
            {customer?.phone && (
              <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 2 }}>{customer.phone}</div>
            )}
            <div style={{ marginTop: 10 }}>
              {order.items.map((item, idx) => (
                <div key={idx} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                  <div style={{ fontSize: 13, flex: 1, minWidth: 0 }}>{item.name} <span style={{ color: "var(--text-faint)" }}>· {formatMoney(item.price)} c/u</span></div>
                  <QuantityStepper
                    size="sm"
                    qty={item.qty}
                    onDecrement={() => onUpdateOrderItemQty(order.customerId, order.id, idx, item.qty - 1)}
                    onIncrement={() => onUpdateOrderItemQty(order.customerId, order.id, idx, item.qty + 1)}
                  />
                </div>
              ))}
            </div>
            <div style={{ borderTop: "1px solid var(--border)", marginTop: 8, paddingTop: 8 }}>
              {(() => {
                const promo = computeItemsPricing(order.items);
                const currentSubtotal = order.subtotal ?? (order.total + (order.creditUsed || 0));
                if (promo.subtotal === currentSubtotal) {
                  return promo.savings > 0 ? (
                    <div style={{ fontSize: 12, color: "var(--green)", marginBottom: 6 }}>Promo 2x aplicada · ahorro {formatMoney(promo.savings)}</div>
                  ) : null;
                }
                return (
                  <div style={{ marginBottom: 8 }}>
                    <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 6 }}>
                      Este pedido no trae la promo 2x: con ella el subtotal sería {formatMoney(promo.subtotal)} (ahorro {formatMoney(currentSubtotal - promo.subtotal)}).
                    </div>
                    <button className="ch-btn ch-btn-secondary ch-btn-block" onClick={() => onApplyPromoToOrder(order.customerId, order.id)}>Aplicar promoción a este pedido</button>
                  </div>
                );
              })()}
              {order.creditUsed > 0 && (
                <>
                  {/* Aviso para quien cobra: este pedido trae crédito aplicado,
                      el cliente NO debe pagar el subtotal. */}
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, color: "var(--text-dim)" }}>
                    <span>Subtotal de productos</span><span>{formatMoney(order.subtotal ?? order.total)}</span>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, color: "var(--gold)", marginTop: 3 }}>
                    <span>Crédito de recompensas aplicado</span><span>–{formatMoney(order.creditUsed)}</span>
                  </div>
                </>
              )}
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, marginTop: order.creditUsed > 0 ? 6 : 0 }}>
                <span style={{ color: "var(--text-dim)" }}>{order.creditUsed > 0 ? "Cobrar al cliente" : "Total"}</span>
                <span className="ch-serif" style={{ color: "var(--gold)" }}>{formatMoney(order.total)}</span>
              </div>
              {seguroDe(order.items, order.insuranceRate) > 0 && (
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginTop: 6 }}>
                  <span style={{ color: "var(--text-dim)" }}>Comisión de seguro ({countItems(order.items)} × {formatMoney(order.insuranceRate)})</span>
                  <span>{formatMoney(seguroDe(order.items, order.insuranceRate))}</span>
                </div>
              )}
              {typeof order.shippingCost === "number" ? (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginTop: 6 }}>
                    <span style={{ color: "var(--text-dim)" }}>Envío (repartidor)</span>
                    <span>{formatMoney(order.shippingCost)}</span>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, marginTop: 6 }}>
                    <span style={{ color: "var(--text-dim)" }}>Total con envío{seguroDe(order.items, order.insuranceRate) > 0 ? " y seguro" : ""}</span>
                    <span className="ch-serif" style={{ color: "var(--gold)" }}>{formatMoney(order.total + order.shippingCost + seguroDe(order.items, order.insuranceRate))}</span>
                  </div>
                </>
              ) : order.origin !== "whatsapp" ? (
                <div style={{ fontSize: 12, color: "var(--text-faint)", marginTop: 6 }}>Envío: sin registrar</div>
              ) : null}
            </div>
            {confirmError?.orderId === order.id && (
              <div style={{ color: "var(--rust)", fontSize: 12, marginTop: 8 }}>{confirmError.text}</div>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
              <button className="ch-btn ch-btn-ghost" style={{ flex: 1 }} disabled={confirmingId === order.id} onClick={() => handleCancel(order)}>Cancelar</button>
              <button className="ch-btn ch-btn-primary" style={{ flex: 1 }} disabled={confirmingId === order.id} onClick={() => handleConfirm(order)}>
                {confirmingId === order.id ? "Confirmando…" : "Confirmar pagado"}
              </button>
            </div>
          </div>
        );
      })}

      {rewardsToDeliver.length > 0 && (
        <>
          <div className="ch-section-title" style={{ marginTop: 22 }}>Recompensas por entregar ({rewardsToDeliver.length})</div>
          {rewardsToDeliver.map((rw) => {
            const def = REWARDS.find((r) => r.id === rw.rewardId);
            return (
              <div key={rw.id} className="ch-card" style={{ marginBottom: 10 }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{def?.name || rw.rewardId}</div>
                <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginTop: 4, lineHeight: 1.5 }}>
                  {rw.customerName}{rw.customerPhone ? ` · ${rw.customerPhone}` : ""}{rw.customerEmail ? ` · ${rw.customerEmail}` : ""}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 2 }}>Código {rw.code} · canjeada el {formatDate(rw.createdAt)}</div>
                <button
                  className="ch-btn ch-btn-secondary"
                  style={{ marginTop: 10 }}
                  onClick={async () => {
                    const r = await onMarkRewardDelivered(rw.dbId);
                    if (r && r.error) setConfirmError({ orderId: "reward_" + rw.id, text: r.error });
                  }}
                >
                  Marcar como entregada
                </button>
                {confirmError?.orderId === "reward_" + rw.id && (
                  <div style={{ color: "var(--rust)", fontSize: 12, marginTop: 8 }}>{confirmError.text}</div>
                )}
              </div>
            );
          })}
        </>
      )}

      <button className="ch-btn ch-btn-secondary ch-btn-block" style={{ marginTop: 22 }} onClick={onOpenHistory}>
        <Clock size={16} /> Ver historial de pedidos
      </button>
    </div>
  );
}

/* ============================================================================
   HISTORIAL DE PEDIDOS
   Los mismos datos que se ven al confirmar, para consultarlos después. Usa la
   misma fecha que Estadísticas (el día en que se pidió), así los números de un
   día siempre coinciden en las dos pestañas.
============================================================================ */
function AdminHistoryTab({ allOrders, customers }) {
  const today = localDateStr();
  const yesterday = localDateStr(new Date(Date.now() - 86400000));
  const [status, setStatus] = useState("Completado");
  const [day, setDay] = useState(""); // "" = todos los días
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(30);
  const customerById = (id) => customers.find((c) => c.id === id);

  const q = search.trim().toLowerCase();
  const rows = allOrders
    .filter((o) => status === "todos" || o.status === status)
    .filter((o) => !day || o.date === day)
    .filter((o) => {
      if (!q) return true;
      const c = customerById(o.customerId);
      return [c?.name, c?.phone, o.id, o.address].some((v) => String(v || "").toLowerCase().includes(q));
    })
    .sort((a, b) => (a.date === b.date ? String(b.orderTime || "").localeCompare(String(a.orderTime || "")) : a.date < b.date ? 1 : -1));
  const pieces = rows.reduce((n, o) => n + countItems(o.items), 0);
  const total = rows.reduce((n, o) => n + (o.total || 0), 0);

  const chip = (on) => ({
    background: on ? "var(--gold)" : "var(--surface-2)", color: on ? "#14150F" : "var(--text-dim)",
    border: "1px solid var(--border)", borderRadius: 999, padding: "8px 14px", fontSize: 12.5, fontWeight: 600,
    fontFamily: "'Inter', sans-serif", cursor: "pointer",
  });
  const change = (fn) => (v) => { fn(v); setLimit(30); };

  return (
    <div>
      <div className="ch-section-title" style={{ marginTop: 18, marginBottom: 10 }}>Historial de pedidos</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {[["Completado", "Entregados"], ["Pendiente", "Pendientes"], ["Cancelado", "Cancelados"], ["todos", "Todos"]].map(([id, label]) => (
          <button key={id} type="button" aria-pressed={status === id} style={chip(status === id)} onClick={() => change(setStatus)(id)}>{label}</button>
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10, alignItems: "center" }}>
        {[["", "Todos los días"], [today, "Hoy"], [yesterday, "Ayer"]].map(([id, label]) => (
          <button key={label} type="button" aria-pressed={day === id} style={chip(day === id)} onClick={() => change(setDay)(id)}>{label}</button>
        ))}
        <input type="date" aria-label="Elegir día" className="ch-input" value={day} max={today} onChange={(e) => change(setDay)(e.target.value)} style={{ width: 160, padding: "7px 10px", fontSize: 12.5, colorScheme: "dark" }} />
      </div>
      <input className="ch-input" aria-label="Buscar pedido" value={search} onChange={(e) => change(setSearch)(e.target.value)} placeholder="Buscar por cliente, teléfono, folio o dirección" style={{ marginTop: 10 }} />

      <div className="ch-card" style={{ margin: "14px 0", padding: "10px 18px" }}>
        <Row label="Pedidos" value={rows.length} bold />
        <Row label="Piezas" value={pieces} />
        <Row label="Venta (sin envío ni seguro)" value={formatMoney(total)} bold />
      </div>

      {rows.length === 0 && <div className="ch-card"><EmptyRow text="No hay pedidos con estos filtros." /></div>}
      {rows.slice(0, limit).map((o) => <HistoryOrderCard key={o.id} order={o} customer={customerById(o.customerId)} />)}
      {rows.length > limit && (
        <button type="button" className="ch-btn ch-btn-secondary ch-btn-block" onClick={() => setLimit((n) => n + 30)}>Ver más ({rows.length - limit})</button>
      )}
    </div>
  );
}

function HistoryOrderCard({ order, customer }) {
  const statusColor = order.status === "Completado" ? "var(--green)" : order.status === "Cancelado" ? "var(--text-dim)" : "var(--gold)";
  const insurance = seguroDe(order.items, order.insuranceRate);
  const shipping = typeof order.shippingCost === "number" ? order.shippingCost : null;
  const promo = (order.items || []).reduce((n, i) => n + i.price * i.qty, 0) - (order.subtotal ?? order.total + (order.creditUsed || 0));
  return (
    <div className="ch-card" style={{ marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "baseline" }}>
        <div style={{ fontWeight: 600, fontSize: 14.5, minWidth: 0 }}>
          {customer?.name || "Cliente"}
          {customer?.status === "provisional" && <span style={{ color: "var(--gold)" }}> · Sin registrar</span>}
        </div>
        <span style={{ color: statusColor, fontWeight: 600, fontSize: 12.5, flexShrink: 0 }}>{order.status === "Completado" ? "Entregado" : order.status}</span>
      </div>
      {customer?.phone && <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginTop: 2 }}>{customer.phone}</div>}
      <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 4, lineHeight: 1.5 }}>
        Folio {order.id} · {order.origin === "whatsapp" ? "Venta manual (WhatsApp)" : "Página"}
        <br />Pedido: {formatDate(order.date)}{order.orderTime ? `, ${formatTime(order.orderTime)}` : ""}
        {order.confirmedAt && order.status === "Completado" && <><br />Confirmado: {formatDate(localDateStr(order.confirmedAt))}, {formatTime(order.confirmedAt)}</>}
      </div>

      <div style={{ marginTop: 10 }}>
        {(order.items || []).map((it, idx) => {
          const model = MODELS.find((m) => m.id === resolveItemModelId(it));
          return (
            <div key={idx} style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 13, padding: "5px 0" }}>
              <span style={{ minWidth: 0 }}>
                <strong>{it.qty} x</strong> {it.name}
                {model && <span style={{ color: "var(--text-dim)" }}> · {`${model.name} ${model.subtitle || ""}`.trim()}</span>}
              </span>
              <span style={{ color: "var(--text-dim)", flexShrink: 0 }}>{formatMoney(it.price)} c/u</span>
            </div>
          );
        })}
      </div>

      <div style={{ borderTop: "1px solid var(--border)", marginTop: 6 }}>
        {promo > 0 && <Row label="Descuento por promo 2x" value={"–" + formatMoney(promo)} />}
        {order.creditUsed > 0 && <Row label="Crédito de recompensas" value={"–" + formatMoney(order.creditUsed)} />}
        <Row label="Productos" value={formatMoney(order.total)} />
        {insurance > 0 && <Row label={`Seguro (${countItems(order.items)} × ${formatMoney(order.insuranceRate)})`} value={formatMoney(insurance)} />}
        {shipping !== null && <Row label="Envío (repartidor)" value={formatMoney(shipping)} />}
        <Row label={order.status === "Completado" ? "Total cobrado" : "Total"} value={formatMoney(order.total + insurance + (shipping || 0))} bold />
        <Row label="Método de pago" value={paymentLabel(order.paymentMethod)} />
      </div>
      {order.address && (
        <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginTop: 8, lineHeight: 1.5 }}>
          <MapPin size={13} style={{ verticalAlign: "-2px" }} /> {order.address}
          {order.reference && <div>Referencia: {order.reference}</div>}
        </div>
      )}
    </div>
  );
}

function AdminBreakdownRow({ rowKey, label, qty, maxQty, color, buyers, expandedKey, onToggle }) {
  const isOpen = expandedKey === rowKey;
  return (
    <div style={{ marginBottom: 12 }}>
      <button
        onClick={() => onToggle(isOpen ? null : rowKey)}
        style={{ background: "none", border: "none", padding: 0, width: "100%", textAlign: "left", cursor: "pointer", color: "var(--text)" }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 4 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <ChevronDown size={13} style={{ transform: isOpen ? "rotate(180deg)" : "none", color: "var(--text-faint)" }} />
            {label}
          </span>
          <span style={{ color: "var(--text-dim)" }}>{qty} pzs</span>
        </div>
        <div style={{ height: 6, background: "var(--surface-2)", borderRadius: 999, overflow: "hidden" }}>
          <div style={{ height: "100%", width: `${(qty / maxQty) * 100}%`, background: color, borderRadius: 999 }} />
        </div>
      </button>
      {isOpen && (
        <div style={{ marginTop: 8, marginLeft: 17, borderLeft: "2px solid var(--border)", paddingLeft: 10 }}>
          {[...buyers].sort((a, b) => (a.date < b.date ? 1 : -1)).map((b, i) => (
            <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--text-dim)", padding: "3px 0" }}>
              <span>{b.customerName}{b.flavor ? ` · ${b.flavor}` : ""}</span>
              <span>{b.qty} pzs · {formatDate(b.date)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------------------
   GRÁFICA DE VENTAS POR DÍA
   Barras en SVG puro (sin librerías de gráficas) para que funcione igual
   dentro de la app que en cualquier build. Se puede alternar entre piezas
   vendidas, número de pedidos e ingresos: la altura de la barra cambia,
   la lectura no.
---------------------------------------------------------------------------- */
function SalesChart({ dailyStats }) {
  const [metric, setMetric] = useState("units");
  const METRICS = [
    { id: "units", label: "Piezas", get: (d) => d.units, fmt: (v) => `${v} pzs` },
    { id: "orders", label: "Pedidos", get: (d) => d.orders.length, fmt: (v) => `${v}` },
    { id: "revenue", label: "Ingresos", get: (d) => d.revenue, fmt: (v) => formatMoney(v) },
  ];
  const active = METRICS.find((m) => m.id === metric);

  // Los últimos 14 días con venta, del más viejo al más nuevo.
  const data = useMemo(() => [...dailyStats].slice(0, 14).reverse(), [dailyStats]);
  const max = Math.max(1, ...data.map(active.get));
  const todayStr = localDateStr();

  const W = 320, H = 132, padB = 18, padT = 10;
  const slot = data.length ? W / data.length : W;
  const barW = Math.min(26, Math.max(8, slot * 0.58));

  return (
    <>
      <div className="ch-section-title" style={{ marginTop: 22, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span>Movimiento por día</span>
        <div style={{ display: "flex", gap: 4 }}>
          {METRICS.map((m) => (
            <button
              key={m.id}
              onClick={() => setMetric(m.id)}
              style={{
                background: metric === m.id ? "var(--gold)" : "var(--surface-2)",
                color: metric === m.id ? "#14150F" : "var(--text-dim)",
                border: "1px solid var(--border)", borderRadius: 999,
                padding: "3px 10px", fontSize: 11, fontWeight: 600,
                fontFamily: "'Inter', sans-serif", cursor: "pointer",
              }}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      <div className="ch-card" style={{ paddingBottom: 12 }}>
        {data.length === 0 ? (
          <EmptyRow text="Todavía no hay ventas para graficar." />
        ) : (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 8 }}>
              <span style={{ fontSize: 11.5, color: "var(--text-faint)" }}>Máximo del periodo</span>
              <span className="ch-serif" style={{ fontSize: 16, color: "var(--gold)" }}>{active.fmt(max)}</span>
            </div>
            <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img"
              aria-label={`Gráfica de ${active.label.toLowerCase()} por día`}>
              {[0, 0.5, 1].map((t) => (
                <line key={t} x1="0" x2={W} y1={padT + (H - padT - padB) * t} y2={padT + (H - padT - padB) * t}
                  stroke="var(--border)" strokeWidth="1" />
              ))}
              {data.map((d, i) => {
                const v = active.get(d);
                const h = Math.max(2, ((H - padT - padB) * v) / max);
                const x = i * slot + (slot - barW) / 2;
                const y = H - padB - h;
                const isToday = d.date === todayStr;
                return (
                  <g key={d.date}>
                    <title>{`${formatDate(d.date)}: ${active.fmt(v)}`}</title>
                    <rect x={x} y={y} width={barW} height={h} rx="3"
                      fill={isToday ? "var(--gold)" : "var(--gold-dim)"} />
                    <text x={x + barW / 2} y={H - 6} textAnchor="middle"
                      fontSize="8.5" fill={isToday ? "var(--gold)" : "var(--text-faint)"}
                      fontFamily="Inter, sans-serif">
                      {d.date.slice(8, 10)}/{d.date.slice(5, 7)}
                    </text>
                  </g>
                );
              })}
            </svg>
            <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 2 }}>
              Últimos {data.length} día{data.length === 1 ? "" : "s"} con venta. La barra dorada es hoy.
            </div>
          </>
        )}
      </div>
    </>
  );
}

/* ----------------------------------------------------------------------------
   GENERADOR DE REPORTE
   Un solo botón, un solo archivo: se elige el periodo y sale el Excel con
   todos los pedidos de ese periodo. No se genera nada por venta individual.
---------------------------------------------------------------------------- */
function SalesReportPanel({ customers, orders, dailyStats }) {
  const todayStr = localDateStr();
  const daysAgo = (n) => {
    return localDateStr(new Date(Date.now() - n * 86400000));
  };
  const monthStart = todayStr.slice(0, 8) + "01";

  // Periodo personalizado: el admin elige "Desde" y "Hasta" en el calendario.
  const [customFrom, setCustomFrom] = useState(todayStr);
  const [customTo, setCustomTo] = useState(todayStr);
  const customValid = !!customFrom && !!customTo && customFrom <= customTo;
  const fullDate = (d) => new Date(d + "T12:00:00").toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric" });
  const customLabel = !customValid ? "Periodo personalizado"
    : customFrom === customTo ? fullDate(customFrom) : `${fullDate(customFrom)} al ${fullDate(customTo)}`;

  const RANGES = [
    { id: "today", label: "Hoy", from: todayStr, to: todayStr, rangeLabel: `Hoy — ${formatDate(todayStr)}` },
    { id: "week", label: "Últimos 7 días", from: daysAgo(6), to: todayStr, rangeLabel: `${formatDate(daysAgo(6))} al ${formatDate(todayStr)}` },
    { id: "month", label: "Este mes", from: monthStart, to: todayStr, rangeLabel: `${formatDate(monthStart)} al ${formatDate(todayStr)}` },
    { id: "all", label: "Todo el historial", from: null, to: null, rangeLabel: "Histórico completo" },
    { id: "custom", label: "Personalizado", from: customFrom, to: customTo, rangeLabel: customLabel },
  ];
  const [rangeId, setRangeId] = useState("today");
  const range = RANGES.find((r) => r.id === rangeId);

  // Con fechas incompletas o al revés no se calcula nada (y menos "todo el historial").
  const rangeInvalid = rangeId === "custom" && !customValid;
  const preview = useMemo(
    () => rangeInvalid
      ? { report: [], totals: { units: 0, revenue: 0, credit: 0, invest: 0, profit: 0, missingCost: false }, count: 0 }
      : buildSalesReport(customers, orders, { from: range.from, to: range.to }),
    [customers, orders, range.from, range.to, rangeInvalid]
  );

  return (
    <>
      <div className="ch-section-title" style={{ marginTop: 22 }}>Reporte de ventas</div>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 8 }}>
        Elige el periodo (o pon fechas exactas en “Personalizado”) y descarga un solo archivo con
        un renglón por pedido: producto, precio, repartidor, método de pago, inversión y ganancia.
      </p>
      <div className="ch-card">
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 14 }}>
          {RANGES.map((r) => (
            <button
              key={r.id}
              onClick={() => setRangeId(r.id)}
              style={{
                background: rangeId === r.id ? "var(--gold)" : "var(--surface-2)",
                color: rangeId === r.id ? "#14150F" : "var(--text-dim)",
                border: "1px solid var(--border)", borderRadius: 999,
                padding: "6px 12px", fontSize: 12, fontWeight: 600,
                fontFamily: "'Inter', sans-serif", cursor: "pointer",
              }}
            >
              {r.label}
            </button>
          ))}
        </div>

        {rangeId === "custom" && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
            <label style={{ flex: 1, minWidth: 130, fontSize: 12, color: "var(--text-dim)" }}>
              Desde
              <input
                type="date" className="ch-input" value={customFrom}
                max={customTo || undefined}
                onChange={(e) => setCustomFrom(e.target.value)}
                style={{ marginTop: 4, colorScheme: "dark" }}
              />
            </label>
            <label style={{ flex: 1, minWidth: 130, fontSize: 12, color: "var(--text-dim)" }}>
              Hasta
              <input
                type="date" className="ch-input" value={customTo}
                min={customFrom || undefined}
                onChange={(e) => setCustomTo(e.target.value)}
                style={{ marginTop: 4, colorScheme: "dark" }}
              />
            </label>
          </div>
        )}

        <Row label="Pedidos en el periodo" value={preview.count} />
        <Row label="Piezas" value={preview.totals.units} />
        <Row label="Venta total" value={formatMoney(preview.totals.revenue)} />
        {preview.totals.credit > 0 && (
          <Row label="Crédito de recompensas aplicado" value={"–" + formatMoney(preview.totals.credit)} />
        )}
        <Row label="Inversión" value={formatMoney(preview.totals.invest)} />
        <Row label="Ganancia estimada" value={formatMoney(preview.totals.profit)} bold />

        {preview.totals.missingCost && (
          <div style={{ fontSize: 11.5, color: "var(--rust)", marginTop: 8, lineHeight: 1.45 }}>
            Hay modelos sin inversión capturada. Esas piezas salen con “—” en el Excel y no suman a la ganancia.
          </div>
        )}

        <button
          className="ch-btn ch-btn-primary ch-btn-block"
          style={{ marginTop: 14 }}
          disabled={preview.count === 0 || rangeInvalid}
          onClick={() => exportSalesReport(customers, orders, { from: range.from, to: range.to, rangeLabel: range.rangeLabel })}
        >
          Descargar reporte en Excel
        </button>
        {rangeInvalid && (
          <div style={{ fontSize: 11.5, color: "var(--rust)", marginTop: 8, textAlign: "center" }}>
            Elige las dos fechas: “Desde” no puede ser después de “Hasta”.
          </div>
        )}
        {!rangeInvalid && preview.count === 0 && (
          <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 8, textAlign: "center" }}>
            No hay ventas confirmadas en este periodo.
          </div>
        )}
      </div>
    </>
  );
}

function AdminStatsTab({ stats, stockLevels, customers, orders }) {
  const [expandedKey, setExpandedKey] = useState(null);
  const dailyStats = useMemo(() => computeDailyStats(customers, orders), [customers, orders]);
  const todayStr = localDateStr();

  return (
    <div>
      <div className="ch-section-title" style={{ marginTop: 18 }}>Números globales</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <StatBox label="Clientes" value={stats.totalCustomers} />
        <StatBox label="Ingresos totales" value={formatMoney(stats.totalRevenue)} />
        <StatBox label="Pedidos confirmados" value={stats.totalOrders} />
        <StatBox label="Ticket promedio" value={formatMoney(stats.avgOrderValue)} />
        <StatBox label="LTV promedio / cliente" value={formatMoney(stats.avgLTV)} />
        <StatBox label="Compras / cliente (prom.)" value={stats.avgPurchasesPerCustomer.toFixed(1)} />
        <StatBox label="Piezas por pedido (prom.)" value={stats.avgUnitsPerOrder.toFixed(1)} />
        <StatBox label="Puntos en circulación" value={formatPoints(stats.pointsOutstanding)} />
      </div>

      <SalesChart dailyStats={dailyStats} />

      <SalesReportPanel customers={customers} orders={orders} dailyStats={dailyStats} />

      <div className="ch-section-title" style={{ marginTop: 22 }}>Ventas por día</div>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 8 }}>
        Solo pedidos confirmados. Cada uno cuenta en el día en que el cliente lo pidió, aunque lo confirmes después.
      </p>
      <div className="ch-card">
        {dailyStats.length === 0 ? (
          <EmptyRow text="Todavía no hay ventas confirmadas." />
        ) : dailyStats.map((day) => (
          <div key={day.date} style={{ padding: "9px 0", borderBottom: "1px solid var(--border)" }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              {formatDate(day.date)}{day.date === todayStr && <span style={{ color: "var(--gold)", fontWeight: 600 }}> · Hoy</span>}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, color: "var(--text-faint)", marginTop: 2 }}>
              <span>
                {day.orders.length} pedido{day.orders.length === 1 ? "" : "s"} · {day.units} pzs · Página {day.appOrders} / WhatsApp {day.waOrders}
                {day.creditUsed > 0 && <span style={{ color: "var(--gold)" }}> · crédito {formatMoney(day.creditUsed)}</span>}
              </span>
              <span style={{ color: "var(--gold)", fontWeight: 600 }}>{formatMoney(day.revenue)}</span>
            </div>
          </div>
        ))}
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>Programa de referidos</div>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 8 }}>
        Quién está trayendo clientes. Se cuenta cuando el invitado se registra con el enlace y se paga cuando compra.
      </p>
      <div className="ch-card">
        {(() => {
          const rows = customers
            .filter((c) => c.status === "active")
            .map((c) => ({ c, st: computeReferralStats(customers, orders, c.id, 0) }))
            .filter((r) => r.st.registered > 0)
            .sort((a, b) => b.st.purchased - a.st.purchased || b.st.registered - a.st.registered);
          return rows.length === 0 ? (
            <EmptyRow text="Todavía nadie ha traído a un invitado por enlace." />
          ) : rows.map(({ c, st }) => (
            <Row
              key={c.id}
              label={c.name}
              value={`${st.registered} registrado${st.registered === 1 ? "" : "s"} · ${st.purchased} compró · ${formatPoints(st.pointsEarned)} pts`}
            />
          ));
        })()}
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>Inventario con stock bajo</div>
      <div className="ch-card">
        {(() => {
          const low = PRODUCTS
            .map((p) => ({ p, remaining: stockLevels?.[p.id] ?? p.stock }))
            .filter((r) => r.remaining <= 5)
            .sort((a, b) => a.remaining - b.remaining);
          const model = (id) => MODELS.find((m) => m.id === id);
          return low.length === 0 ? (
            <EmptyRow text="Ningún sabor está por agotarse." />
          ) : low.map(({ p, remaining }) => (
            <Row
              key={p.id}
              label={`${model(p.modelId)?.name} — ${p.name}`}
              value={remaining === 0 ? "Agotado" : `${remaining} pzs`}
              bold={remaining === 0}
            />
          ));
        })()}
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>Canal de venta</div>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 8 }}>
        Qué tan avanzada va la migración de WhatsApp a la página.
      </p>
      <div className="ch-card">
        {(() => {
          const { app, whatsapp } = stats.channelBreakdown;
          const totalOrders = app.orders + whatsapp.orders;
          const pct = (n) => totalOrders > 0 ? Math.round((n / totalOrders) * 100) : 0;
          return (
            <>
              <Row label="Página" value={`${app.orders} pedido${app.orders === 1 ? "" : "s"} (${pct(app.orders)}%) · ${formatMoney(app.revenue)}`} />
              <Row label="WhatsApp (venta manual)" value={`${whatsapp.orders} pedido${whatsapp.orders === 1 ? "" : "s"} (${pct(whatsapp.orders)}%) · ${formatMoney(whatsapp.revenue)}`} />
            </>
          );
        })()}
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>
        Clientes por registrar {stats.provisionalCustomers.length > 0 ? `(${stats.provisionalCustomers.length})` : ""}
      </div>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 8 }}>
        Compraron por WhatsApp y todavía no crean su cuenta en la página — ya tienen puntos esperándolos.
      </p>
      <div className="ch-card">
        {stats.provisionalCustomers.length === 0 ? (
          <EmptyRow text="No hay cuentas provisionales pendientes de reclamar." />
        ) : stats.provisionalCustomers.map((c) => (
          <Row
            key={c.id}
            label={`${c.name} · ${c.phone} · ${c.totalPurchases} compra${c.totalPurchases === 1 ? "" : "s"}`}
            value={`${formatPoints(c.pointsBalance)} pts`}
          />
        ))}
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>Clientes por valor de vida (LTV)</div>
      <div className="ch-card">
        {stats.topCustomers.length === 0 ? (
          <EmptyRow text="Todavía no hay clientes con compras." />
        ) : stats.topCustomers.map((c, i) => (
          <Row
            key={c.id}
            label={`${i + 1}. ${c.name}${c.status === "provisional" ? " (sin registrar)" : ""} · ${c.totalPurchases} compra${c.totalPurchases === 1 ? "" : "s"} · ${c.membershipLevel}`}
            value={formatMoney(c.totalSpent)}
            bold={i === 0}
          />
        ))}
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>Clientes por nivel de membresía</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {Object.entries(stats.membershipBreakdown).map(([level, count]) => (
          <span key={level} className="ch-tag" style={{ background: "var(--surface-2)", color: "var(--text-dim)" }}>
            {level}: {count}
          </span>
        ))}
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>Modelos más vendidos</div>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 8 }}>Toca uno para ver quién lo compró.</p>
      <div className="ch-card">
        {stats.modelPopularity.length === 0 ? (
          <EmptyRow text="Aún no hay piezas vendidas registradas." />
        ) : stats.modelPopularity.map((r) => (
          <AdminBreakdownRow
            key={r.model.id}
            rowKey={`model:${r.model.id}`}
            label={`${r.model.name}`}
            qty={r.qty}
            maxQty={stats.maxModelQty}
            color="var(--gold)"
            buyers={r.buyers}
            expandedKey={expandedKey}
            onToggle={setExpandedKey}
          />
        ))}
      </div>

      <div className="ch-section-title" style={{ marginTop: 22 }}>Sabores más vendidos</div>
      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: -6, marginBottom: 8 }}>Toca uno para ver quién lo compró — útil para detectar patrones y contactar de forma personalizada.</p>
      <div className="ch-card">
        {stats.flavorPopularity.length === 0 ? (
          <EmptyRow text="Aún no hay sabores vendidos registrados." />
        ) : stats.flavorPopularity.map((r) => (
          <AdminBreakdownRow
            key={r.name}
            rowKey={`flavor:${r.name}`}
            label={r.name}
            qty={r.qty}
            maxQty={stats.maxFlavorQty}
            color="var(--green)"
            buyers={r.buyers}
            expandedKey={expandedKey}
            onToggle={setExpandedKey}
          />
        ))}
      </div>

      <p style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: 18, lineHeight: 1.5 }}>
        Estos reportes se calculan a partir de los mismos datos de clientes y pedidos que ya usa la app.
        Para verlos consolidados de TODOS los clientes (no solo de este navegador) hace falta mover
        clientes/pedidos a una base de datos compartida (backend) — hoy viven solo en memoria de cada sesión.
      </p>
    </div>
  );
}

function AdminManualSaleTab({ customers, stockLevels, onRegisterManualSale }) {
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [paymentMethod, setPaymentMethod] = useState(PAYMENT_METHODS[0].id);
  const [catalogTab, setCatalogTab] = useState(MODELS[0].id);
  const [manualCart, setManualCart] = useState({}); // { productId: qty }
  const [feedback, setFeedback] = useState(null); // { type: 'success' | 'error', text }
  const modelTabsRef = useRef(null);
  const scrollModelTabs = (dir) => {
    modelTabsRef.current?.scrollBy({ left: dir * 220, behavior: "smooth" });
  };

  const phoneMatch = findCustomerByPhone(customers, phone);
  const model = MODELS.find((m) => m.id === catalogTab) || MODELS[0];
  const products = PRODUCTS_BY_MODEL[model.id] || [];

  function changeQty(productId, delta) {
    setManualCart((c) => {
      const current = c[productId] || 0;
      const cap = stockLevels?.[productId] ?? 0;
      const next = delta > 0 ? Math.min(cap, current + delta) : Math.max(0, current + delta);
      const copy = { ...c };
      if (next === 0) delete copy[productId]; else copy[productId] = next;
      return copy;
    });
  }

  const cartList = useMemo(
    () => Object.entries(manualCart).map(([id, qty]) => ({ product: PRODUCTS.find((p) => p.id === id), qty })).filter((i) => i.product && i.qty > 0),
    [manualCart]
  );
  const cartCount = cartList.reduce((s, i) => s + i.qty, 0);
  const pricing = useMemo(() => computeCartPricing(cartList), [cartList]);
  const [saving, setSaving] = useState(false);

  async function submit() {
    setSaving(true);
    const result = await onRegisterManualSale({ phone, name, cartList, paymentMethod });
    setSaving(false);
    if (!result.ok) {
      setFeedback({ type: "error", text: result.error });
      return;
    }
    setFeedback({
      type: "success",
      text: result.isNew
        ? `Venta registrada. Se creó una cuenta provisional (sin registrar) — ya tiene ${formatPoints(result.pointsEarned)} puntos esperándola.`
        : `Venta registrada. Se sumaron ${formatPoints(result.pointsEarned)} puntos a la cuenta existente.`,
    });
    setPhone("");
    setName("");
    setManualCart({});
    setPaymentMethod(PAYMENT_METHODS[0].id);
  }

  return (
    <div>
      <div className="ch-section-title" style={{ marginTop: 18 }}>Registrar venta manual</div>
      <p style={{ color: "var(--text-faint)", fontSize: 12, marginTop: -6, marginBottom: 12 }}>
        Para ventas cerradas por WhatsApp fuera de la página. Descuenta del mismo stock y otorga los mismos
        puntos que un pedido confirmado — así nunca hay dos números de inventario distintos.
      </p>

      <div className="ch-card">
        <div className="ch-input-group">
          <label className="ch-label">Teléfono del cliente</label>
          <input className="ch-input" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="55 1234 5678" />
          {phoneMatch && phoneMatch.status === "active" && (
            <div style={{ fontSize: 12, color: "var(--green)", marginTop: 6 }}>
              Cliente existente: {phoneMatch.name} · {formatPoints(phoneMatch.pointsBalance)} pts
            </div>
          )}
          {phoneMatch && phoneMatch.status === "provisional" && (
            <div style={{ fontSize: 12, color: "var(--gold)", marginTop: 6 }}>
              Ya tiene cuenta provisional (sin registrar): {phoneMatch.name} · {formatPoints(phoneMatch.pointsBalance)} pts acumulados
            </div>
          )}
          {phone.trim() && !phoneMatch && (
            <div style={{ fontSize: 12, color: "var(--text-faint)", marginTop: 6 }}>
              Cliente nuevo — se creará una cuenta provisional (sin registrar) con este teléfono como llave.
            </div>
          )}
        </div>
        <div className="ch-input-group" style={{ marginBottom: 0 }}>
          <label className="ch-label">Nombre</label>
          <input
            className="ch-input"
            value={phoneMatch ? phoneMatch.name : name}
            onChange={(e) => setName(e.target.value)}
            disabled={!!phoneMatch}
            placeholder="Nombre del cliente"
          />
        </div>
      </div>

      <div className="ch-section-title" style={{ marginTop: 18 }}>Método de pago</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {PAYMENT_METHODS.map((m) => (
          <button
            key={m.id}
            type="button"
            className={"ch-btn " + (paymentMethod === m.id ? "ch-btn-primary" : "ch-btn-secondary")}
            style={{ flex: "1 1 auto" }}
            onClick={() => setPaymentMethod(m.id)}
          >
            {m.label}
          </button>
        ))}
      </div>

      <div className="ch-section-title" style={{ marginTop: 20, marginBottom: 0 }}>Producto(s)</div>
      <div className="ch-model-tabs-wrap ch-model-tabs-wrap-always" style={{ marginTop: 10 }}>
        <button type="button" aria-label="Modelos anteriores" className="ch-model-tabs-arrow ch-model-tabs-arrow-left" onClick={() => scrollModelTabs(-1)}>
          <ChevronLeft size={16} />
        </button>
        <div className="ch-model-tabs" ref={modelTabsRef}>
          {MODELS.map((m) => {
            const qtyInModel = PRODUCTS_BY_MODEL[m.id].reduce((s, p) => s + (manualCart[p.id] || 0), 0);
            return (
              <button
                key={m.id}
                className={"ch-model-tab" + (m.id === catalogTab ? " ch-model-tab-active" : "")}
                onClick={() => setCatalogTab(m.id)}
                style={m.available === false ? { opacity: 0.55 } : undefined}
              >
                <span>{m.name}</span>
                {qtyInModel > 0 && <span className="ch-model-tab-badge">{qtyInModel}</span>}
              </button>
            );
          })}
        </div>
        <button type="button" aria-label="Más modelos" className="ch-model-tabs-arrow ch-model-tabs-arrow-right" onClick={() => scrollModelTabs(1)}>
          <ChevronRight size={16} />
        </button>
      </div>

      <div className="ch-flavor-list">
        {products.map((p) => {
          const qty = manualCart[p.id] || 0;
          const remaining = remainingStock(p, stockLevels);
          const available = model.available !== false && remaining > 0;
          return (
            <div key={p.id} className="ch-flavor-row">
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600 }}>{p.name}</div>
                {!available ? (
                  <span className="ch-tag ch-tag-unavailable" style={{ marginTop: 4, display: "inline-block" }}>Agotado</span>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="ch-serif" style={{ fontSize: 14, color: "var(--gold)" }}>{formatMoney(p.price)}</span>
                    <span style={{ fontSize: 11, color: "var(--text-faint)" }}>· quedan {remaining}</span>
                  </div>
                )}
              </div>
              {available && (
                <QuantityStepper size="sm" qty={qty} onDecrement={() => changeQty(p.id, -1)} onIncrement={() => qty < remaining && changeQty(p.id, 1)} />
              )}
            </div>
          );
        })}
      </div>

      {cartCount > 0 && (
        <div className="ch-card" style={{ marginTop: 14 }}>
          <div className="ch-section-title" style={{ marginTop: 0 }}>Resumen</div>
          {cartList.map((i) => (
            <Row key={i.product.id} label={`${i.qty} x ${i.product.name}`} value={formatMoney(i.product.price * i.qty)} />
          ))}
          {pricing.savings > 0 && (
            <div style={{ fontSize: 12, color: "var(--green)", marginTop: 4 }}>Ahorro por promo 2x: {formatMoney(pricing.savings)}</div>
          )}
          <div style={{ borderTop: "1px solid var(--border)", marginTop: 8, paddingTop: 8, display: "flex", justifyContent: "space-between", fontSize: 14 }}>
            <span style={{ color: "var(--text-dim)" }}>Total</span>
            <span className="ch-serif" style={{ color: "var(--gold)" }}>{formatMoney(pricing.total)}</span>
          </div>
          <div style={{ fontSize: 12, color: "var(--text-faint)", marginTop: 4 }}>
            Puntos que ganará: {formatPoints(Math.round(pricing.total * POINTS_PER_PURCHASE_RATE))}
          </div>
        </div>
      )}

      {feedback && (
        <div style={{ marginTop: 12, fontSize: 13, color: feedback.type === "success" ? "var(--green)" : "var(--rust)" }}>
          {feedback.text}
        </div>
      )}

      <button
        className="ch-btn ch-btn-primary ch-btn-block"
        style={{ marginTop: 14, opacity: (!phone.trim() || cartCount === 0 || saving) ? 0.5 : 1 }}
        disabled={!phone.trim() || cartCount === 0 || saving}
        onClick={submit}
      >
        {saving ? "Registrando…" : "Registrar venta"}
      </button>
    </div>
  );
}

/* ============================================================================
   STOCK (reposiciones y correcciones manuales)
   Pensado para que lo use cualquier persona del negocio, no solo quien
   entiende Supabase: botones grandes para sumar cuando llega mercancía, y
   un campo de "número exacto" para cuando se hace un conteo físico y hay
   que corregir. Cada cambio se guarda de inmediato en la tabla `sabores`
   (misma fuente que usa el catálogo y las ventas), así que se refleja para
   cualquiera que tenga la página abierta, no solo en esta sesión.
============================================================================ */
function AdminStockTab({ stockLevels, onSetStock }) {
  const [catalogTab, setCatalogTab] = useState(MODELS[0]?.id);
  const model = MODELS.find((m) => m.id === catalogTab) || MODELS[0];
  const products = PRODUCTS_BY_MODEL[model?.id] || [];
  const modelTabsRef = useRef(null);
  const scrollModelTabs = (dir) => {
    modelTabsRef.current?.scrollBy({ left: dir * 220, behavior: "smooth" });
  };
  const totalUnits = useMemo(
    () => PRODUCTS.reduce((s, p) => s + (stockLevels?.[p.id] ?? 0), 0),
    [stockLevels]
  );
  const outOfStockCount = useMemo(
    () => PRODUCTS.filter((p) => (stockLevels?.[p.id] ?? 0) === 0).length,
    [stockLevels]
  );

  return (
    <div>
      <div className="ch-section-title" style={{ marginTop: 18 }}>Ajustar stock</div>
      <p style={{ color: "var(--text-faint)", fontSize: 12, marginTop: -6, marginBottom: 12 }}>
        Usa los botones para sumar en cuanto llegue mercancía nueva, o escribe el número exacto si acabas de
        hacer un conteo físico. Se guarda directo en la base de datos — es el mismo número que ve la página y
        el que descuentan las ventas, no hay otro aparte.
      </p>

      <div style={{ display: "flex", gap: 10, marginBottom: 4 }}>
        <div className="ch-card" style={{ flex: 1, padding: "10px 12px" }}>
          <div style={{ fontSize: 11, color: "var(--text-faint)" }}>Unidades totales</div>
          <div className="ch-serif" style={{ fontSize: 18, marginTop: 2 }}>{totalUnits}</div>
        </div>
        <div className="ch-card" style={{ flex: 1, padding: "10px 12px" }}>
          <div style={{ fontSize: 11, color: "var(--text-faint)" }}>Sabores agotados</div>
          <div className="ch-serif" style={{ fontSize: 18, marginTop: 2, color: outOfStockCount > 0 ? "var(--rust)" : "var(--text)" }}>
            {outOfStockCount}
          </div>
        </div>
      </div>

      <div className="ch-model-tabs-wrap" style={{ marginTop: 14 }}>
        <button
          type="button"
          aria-label="Modelos anteriores"
          className="ch-model-tabs-arrow ch-model-tabs-arrow-left"
          onClick={() => scrollModelTabs(-1)}
        >
          <ChevronLeft size={16} />
        </button>
        <div className="ch-model-tabs" ref={modelTabsRef}>
          {MODELS.map((m) => (
            <button
              key={m.id}
              className={"ch-model-tab" + (m.id === catalogTab ? " ch-model-tab-active" : "")}
              onClick={() => setCatalogTab(m.id)}
              style={m.available === false ? { opacity: 0.55 } : undefined}
            >
              <span>{m.name}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-label="Más modelos"
          className="ch-model-tabs-arrow ch-model-tabs-arrow-right"
          onClick={() => scrollModelTabs(1)}
        >
          <ChevronRight size={16} />
        </button>
      </div>

      <div className="ch-flavor-list">
        {products.map((p) => (
          <AdminStockRow key={p.id} product={p} stock={stockLevels?.[p.id] ?? 0} onSetStock={onSetStock} />
        ))}
      </div>
    </div>
  );
}

function AdminStockRow({ product, stock, onSetStock }) {
  const [draft, setDraft] = useState(String(stock));
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState(null); // { type: 'ok' | 'error', text }

  // Si el número cambia desde afuera (otra pestaña, otra persona, o el
  // propio guardado), el campo de "número exacto" se refresca — así nunca
  // se queda mostrando un valor viejo que ya no es cierto.
  useEffect(() => { setDraft(String(stock)); }, [stock]);

  async function apply(newValue) {
    const clean = Math.max(0, Math.round(Number(newValue) || 0));
    setSaving(true);
    setNote(null);
    const result = await onSetStock(product.id, clean);
    setSaving(false);
    if (result.ok) {
      setNote({ type: "ok", text: "Guardado" });
      setTimeout(() => setNote(null), 1800);
    } else {
      setNote({ type: "error", text: result.error || "No se pudo guardar." });
    }
  }

  const smallBtn = { padding: "6px 10px", fontSize: 12, minWidth: 0 };

  return (
    <div className="ch-flavor-row" style={{ flexWrap: "wrap", rowGap: 8, columnGap: 10 }}>
      <div style={{ flex: "1 1 130px", minWidth: 0 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600 }}>{product.name}</div>
        <div style={{ fontSize: 11, marginTop: 2, color: stock === 0 ? "var(--rust)" : "var(--text-faint)" }}>
          {stock === 0 ? "Agotado" : `${stock} en stock`}
          {saving ? " · guardando…" : ""}
        </div>
        {note && (
          <div style={{ fontSize: 11, marginTop: 2, color: note.type === "ok" ? "var(--green)" : "var(--rust)" }}>
            {note.text}
          </div>
        )}
      </div>

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button className="ch-btn ch-btn-secondary" style={smallBtn} disabled={saving || stock === 0} onClick={() => apply(stock - 1)}>−1</button>
        <button className="ch-btn ch-btn-secondary" style={smallBtn} disabled={saving} onClick={() => apply(stock + 1)}>+1</button>
        <button className="ch-btn ch-btn-secondary" style={smallBtn} disabled={saving} onClick={() => apply(stock + 6)}>+6</button>
        <button className="ch-btn ch-btn-secondary" style={smallBtn} disabled={saving} onClick={() => apply(stock + 12)}>+12</button>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <input
          className="ch-input"
          type="number"
          min={0}
          inputMode="numeric"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          style={{ width: 64, padding: "6px 8px", fontSize: 13 }}
        />
        <button
          className="ch-btn ch-btn-primary"
          style={smallBtn}
          disabled={saving || draft === "" || Number(draft) === stock}
          onClick={() => apply(draft)}
        >
          Guardar
        </button>
      </div>
    </div>
  );
}

/* ============================================================================
   EDITOR DE PRODUCTOS (modelos y sabores)
   Un recuadro por modelo, colapsado por default. Al abrirlo se ve su lista
   de sabores con opción de añadir/eliminar, y arriba el nombre y los
   precios del modelo se editan directo (con botón Guardar). El precio es
   por modelo, no por sabor — así lo pidió el negocio: todos los sabores de
   un mismo modelo cuestan lo mismo.
============================================================================ */
function AdminProductsTab({ onAddModel, onUpdateModel, onDeleteModel, onAddFlavor, onDeleteFlavor }) {
  const [openModelId, setOpenModelId] = useState(null);
  const [showAddModel, setShowAddModel] = useState(false);

  return (
    <div>
      <div className="ch-section-title" style={{ marginTop: 18 }}>Modelos y sabores</div>
      <p style={{ color: "var(--text-faint)", fontSize: 12, marginTop: -6, marginBottom: 12 }}>
        Toca un modelo para ver y editar sus sabores. Los cambios se guardan directo en la base de datos
        (si el catálogo ya viene de Supabase); si sigues en el catálogo de ejemplo, el cambio solo dura
        mientras esta pestaña siga abierta.
      </p>

      {MODELS.map((model) => (
        <AdminModelCard
          key={model.id}
          model={model}
          isOpen={openModelId === model.id}
          onToggle={() => setOpenModelId((id) => (id === model.id ? null : model.id))}
          onUpdateModel={onUpdateModel}
          onDeleteModel={onDeleteModel}
          onAddFlavor={onAddFlavor}
          onDeleteFlavor={onDeleteFlavor}
        />
      ))}

      {showAddModel ? (
        <AddModelForm onAddModel={onAddModel} onDone={() => setShowAddModel(false)} />
      ) : (
        <button
          className="ch-btn ch-btn-secondary"
          style={{ width: "100%", marginTop: 12 }}
          onClick={() => setShowAddModel(true)}
        >
          + Añadir modelo nuevo
        </button>
      )}
    </div>
  );
}

function AdminModelCard({ model, isOpen, onToggle, onUpdateModel, onDeleteModel, onAddFlavor, onDeleteFlavor }) {
  const [editingHeader, setEditingHeader] = useState(false);
  const [name, setName] = useState(model.name);
  const [priceSingle, setPriceSingle] = useState(String(model.priceSingle ?? ""));
  const [priceDuo, setPriceDuo] = useState(String(model.priceDuo ?? ""));
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState(null); // { type: 'ok' | 'error', text }
  const [showAddFlavor, setShowAddFlavor] = useState(false);

  async function saveHeader() {
    setSaving(true);
    setNote(null);
    const result = await onUpdateModel(model.id, { name, priceSingle, priceDuo });
    setSaving(false);
    if (result.ok) {
      setEditingHeader(false);
      setNote({ type: "ok", text: result.offline ? "Guardado solo en esta sesión (catálogo de ejemplo)" : "Guardado en la base de datos" });
      setTimeout(() => setNote(null), 2600);
    } else {
      setNote({ type: "error", text: result.error || "No se pudo guardar." });
    }
  }

  async function handleDeleteModel() {
    const ok = window.confirm(`¿Eliminar "${model.name}" y todos sus sabores? Esto no se puede deshacer.`);
    if (!ok) return;
    setSaving(true);
    const result = await onDeleteModel(model.id);
    setSaving(false);
    if (!result.ok) setNote({ type: "error", text: result.error || "No se pudo eliminar." });
  }

  return (
    <div className="ch-card" style={{ marginTop: 10, padding: 0, overflow: "hidden" }}>
      <div
        style={{ display: "flex", alignItems: "center", gap: 10, padding: "13px 14px", cursor: "pointer" }}
        onClick={() => !editingHeader && onToggle()}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14.5, fontWeight: 600 }}>{model.name}</div>
          <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>
            {model.flavors.length} sabor{model.flavors.length === 1 ? "" : "es"} · ${model.priceSingle} / 2x ${model.priceDuo}
            {model.available === false ? " · pausado" : ""}
            {isUpsellModel(model) ? " · upsell (fuera del catálogo)" : ""}
          </div>
        </div>
        {isOpen ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
      </div>

      {isOpen && (
        <div style={{ padding: "0 14px 14px" }}>
          {editingHeader ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
              <input className="ch-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre del modelo" />
              <div style={{ display: "flex", gap: 8 }}>
                <input className="ch-input" type="number" value={priceSingle} onChange={(e) => setPriceSingle(e.target.value)} placeholder="Precio 1x" style={{ flex: 1 }} />
                <input className="ch-input" type="number" value={priceDuo} onChange={(e) => setPriceDuo(e.target.value)} placeholder="Precio 2x" style={{ flex: 1 }} />
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button className="ch-btn ch-btn-primary" style={{ flex: 1 }} disabled={saving} onClick={saveHeader}>Guardar</button>
                <button className="ch-btn ch-btn-secondary" style={{ flex: 1 }} disabled={saving} onClick={() => { setEditingHeader(false); setName(model.name); setPriceSingle(String(model.priceSingle ?? "")); setPriceDuo(String(model.priceDuo ?? "")); }}>Cancelar</button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
              <button className="ch-btn ch-btn-secondary" style={{ flex: 1, fontSize: 12.5 }} onClick={() => setEditingHeader(true)}>Editar nombre / precio</button>
              <button className="ch-btn ch-btn-secondary" style={{ flex: 1, fontSize: 12.5, color: "var(--rust)" }} disabled={saving} onClick={handleDeleteModel}>Eliminar modelo</button>
            </div>
          )}

          {note && (
            <div style={{ fontSize: 11.5, marginBottom: 10, color: note.type === "ok" ? "var(--green)" : "var(--rust)" }}>
              {note.text}
            </div>
          )}

          <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginBottom: 6, textTransform: "uppercase", letterSpacing: 0.4 }}>Sabores</div>
          <div className="ch-flavor-list">
            {model.flavors.map((flavor) => (
              <AdminFlavorRow
                key={flavor.productId || flavor.name}
                modelId={model.id}
                flavor={flavor}
                onDeleteFlavor={onDeleteFlavor}
              />
            ))}
            {model.flavors.length === 0 && (
              <div style={{ fontSize: 12.5, color: "var(--text-faint)", padding: "8px 0" }}>Este modelo todavía no tiene sabores.</div>
            )}
          </div>

          {showAddFlavor ? (
            <AddFlavorForm modelId={model.id} onAddFlavor={onAddFlavor} onDone={() => setShowAddFlavor(false)} />
          ) : (
            <button className="ch-btn ch-btn-secondary" style={{ width: "100%", marginTop: 8, fontSize: 12.5 }} onClick={() => setShowAddFlavor(true)}>
              + Añadir sabor
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AdminFlavorRow({ modelId, flavor, onDeleteFlavor }) {
  const [busy, setBusy] = useState(false);
  const productId = flavor.productId || buildProductId(modelId, flavor, 0);

  async function handleDelete() {
    const ok = window.confirm(`¿Eliminar el sabor "${flavor.name}"?`);
    if (!ok) return;
    setBusy(true);
    const result = await onDeleteFlavor(productId);
    setBusy(false);
    if (!result.ok) alert(result.error || "No se pudo eliminar.");
  }

  return (
    <div className="ch-flavor-row">
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13.5 }}>{flavor.name}</div>
        <div style={{ fontSize: 11, color: "var(--text-faint)" }}>{flavor.stock} en stock</div>
      </div>
      <button className="ch-btn ch-btn-secondary" style={{ padding: "6px 10px", fontSize: 12, color: "var(--rust)" }} disabled={busy} onClick={handleDelete}>
        Eliminar
      </button>
    </div>
  );
}

function AddFlavorForm({ modelId, onAddFlavor, onDone }) {
  const [name, setName] = useState("");
  const [stock, setStock] = useState("0");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setSaving(true);
    setError(null);
    const result = await onAddFlavor(modelId, { name, stock });
    setSaving(false);
    if (result.ok) onDone();
    else setError(result.error || "No se pudo agregar.");
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8, padding: 10, background: "var(--surface-2)", borderRadius: 10 }}>
      <div style={{ display: "flex", gap: 8 }}>
        <input className="ch-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre del sabor" style={{ flex: 2 }} />
        <input className="ch-input" type="number" min={0} value={stock} onChange={(e) => setStock(e.target.value)} placeholder="Stock inicial" style={{ flex: 1 }} />
      </div>
      {error && <div style={{ fontSize: 11.5, color: "var(--rust)" }}>{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button className="ch-btn ch-btn-primary" style={{ flex: 1, fontSize: 12.5 }} disabled={saving || !name.trim()} onClick={submit}>Guardar sabor</button>
        <button className="ch-btn ch-btn-secondary" style={{ flex: 1, fontSize: 12.5 }} disabled={saving} onClick={onDone}>Cancelar</button>
      </div>
    </div>
  );
}

function AddModelForm({ onAddModel, onDone }) {
  const [name, setName] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [priceSingle, setPriceSingle] = useState("");
  const [priceDuo, setPriceDuo] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setSaving(true);
    setError(null);
    const result = await onAddModel({ name, subtitle, priceSingle, priceDuo });
    setSaving(false);
    if (result.ok) onDone();
    else setError(result.error || "No se pudo agregar.");
  }

  return (
    <div className="ch-card" style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ fontSize: 13.5, fontWeight: 600 }}>Nuevo modelo</div>
      <input className="ch-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre (ej. WAX)" />
      <input className="ch-input" value={subtitle} onChange={(e) => setSubtitle(e.target.value)} placeholder="Subtítulo (ej. Dab Pen)" />
      <div style={{ display: "flex", gap: 8 }}>
        <input className="ch-input" type="number" value={priceSingle} onChange={(e) => setPriceSingle(e.target.value)} placeholder="Precio 1x" style={{ flex: 1 }} />
        <input className="ch-input" type="number" value={priceDuo} onChange={(e) => setPriceDuo(e.target.value)} placeholder="Precio 2x" style={{ flex: 1 }} />
      </div>
      {error && <div style={{ fontSize: 11.5, color: "var(--rust)" }}>{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button className="ch-btn ch-btn-primary" style={{ flex: 1 }} disabled={saving || !name.trim()} onClick={submit}>Crear modelo</button>
        <button className="ch-btn ch-btn-secondary" style={{ flex: 1 }} disabled={saving} onClick={onDone}>Cancelar</button>
      </div>
    </div>
  );
}

/* ============================================================================
   EDITOR DE UPSELLS
   Lo que se ofrece en la ventana que aparece al continuar el pedido.
============================================================================ */
// Sin precio de 2 piezas = cada pieza al precio normal.
function cleanUpsellPrices(priceSingle, priceDuo) {
  const single = Math.round(Number(priceSingle));
  if (!(single > 0)) return { error: "Escribe un precio mayor a 0." };
  const blank = priceDuo == null || String(priceDuo).trim() === "";
  const duo = blank ? single * 2 : Math.round(Number(priceDuo));
  if (!(duo > 0)) return { error: "Revisa el precio de 2 piezas." };
  if (duo > single * 2) return { error: "El precio de 2 piezas no puede ser mayor que comprar 2 por separado." };
  return { single, duo };
}

// Achica la foto antes de guardarla (480 px, fondo blanco) para que la ventana
// abra rápido. Se guarda dentro de la misma tabla `sabores`.
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, 480 / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.width * k));
      canvas.height = Math.max(1, Math.round(img.height * k));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("No se pudo abrir esa imagen. Prueba con una JPG o PNG.")); };
    img.src = url;
  });
}

function AdminUpsellsTab({ loadError, stockLevels, onSetStock, admin }) {
  const [creating, setCreating] = useState(false);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const groups = upsellGroups();
  const others = MODELS.filter((m) => !isUpsellModel(m));

  async function movePicked() {
    setBusy(true);
    setError(null);
    const r = await admin.addFromCatalog(pick);
    setBusy(false);
    if (r.ok) setPick(""); else setError(r.error);
  }

  return (
    <div>
      <div className="ch-section-title" style={{ marginTop: 18 }}>Upsells</div>
      <p style={{ color: "var(--text-dim)", fontSize: 12.5, marginTop: 0, marginBottom: 12, lineHeight: 1.5 }}>
        Se ofrecen en una ventana cada vez que un cliente continúa con su pedido. No aparecen en el catálogo.
        Para juntar dos upsells en una sola ventana, ponles el mismo nombre.
      </p>

      {loadError && (
        <div className="ch-card" style={{ borderColor: "var(--rust)", fontSize: 12.5, lineHeight: 1.5, marginBottom: 12 }}>
          No se pudieron leer los upsells. {/upsell/.test(loadError) ? "Falta correr el archivo upsells.sql en Supabase." : loadError}
        </div>
      )}
      {groups.length === 0 && !loadError && (
        <div className="ch-card" style={{ fontSize: 13, color: "var(--text-dim)" }}>
          Todavía no hay upsells. Crea uno nuevo o pasa aquí un producto del catálogo.
        </div>
      )}
      {groups.map((g) => (
        <AdminUpsellGroup key={g.name} group={g} stockLevels={stockLevels} onSetStock={onSetStock} admin={admin} />
      ))}

      {creating ? (
        <div className="ch-card" style={{ marginTop: 12 }}>
          <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 10 }}>Nuevo upsell</div>
          <UpsellProductForm askGroup admin={admin} active onDone={() => setCreating(false)} />
        </div>
      ) : (
        <button className="ch-btn ch-btn-primary ch-btn-block" style={{ marginTop: 12 }} onClick={() => setCreating(true)}>
          <Plus size={16} /> Crear upsell nuevo
        </button>
      )}

      <div className="ch-card" style={{ marginTop: 12 }}>
        <label className="ch-label" htmlFor="ch-upsell-pick">Pasar un producto del catálogo a upsells</label>
        <div style={{ display: "flex", gap: 8 }}>
          <select id="ch-upsell-pick" className="ch-input" value={pick} onChange={(e) => setPick(e.target.value)} style={{ flex: 1, minWidth: 0 }}>
            <option value="">Elige un producto</option>
            {others.map((m) => <option key={m.id} value={m.id}>{`${m.name} ${m.subtitle || ""}`.trim()}</option>)}
          </select>
          <button className="ch-btn ch-btn-secondary" style={{ padding: "11px 16px", fontSize: 13 }} disabled={!pick || busy} onClick={movePicked}>
            {busy ? "Pasando…" : "Pasar"}
          </button>
        </div>
        {error && <div style={{ fontSize: 12, color: "var(--rust)", marginTop: 8 }}>{error}</div>}
      </div>
    </div>
  );
}

function AdminUpsellGroup({ group, stockLevels, onSetStock, admin }) {
  const [name, setName] = useState(null); // texto en edición, o null
  const [editing, setEditing] = useState(null); // nombre del producto en edición, "" = nuevo
  const [addSobre, setAddSobre] = useState(false); // abrir el formulario con el sobre listo para llenar
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const canShow = group.products.some((pr) => pr.options.some((o) => isAvailable(o.product, stockLevels)));
  const status = !group.active
    ? { text: "Deshabilitado", color: "var(--text-dim)" }
    : canShow ? { text: "Habilitado", color: "var(--green)" } : { text: "Habilitado, pero sin stock: no se muestra", color: "var(--gold)" };
  const small = { flex: "1 1 auto", fontSize: 12.5, padding: "10px 14px" };

  async function run(action) {
    setBusy(true);
    setError(null);
    const r = await action();
    setBusy(false);
    if (!r.ok) setError(r.error || "No se pudo guardar.");
    return r.ok;
  }
  function confirmDelete(products, label) {
    if (!window.confirm(`¿Eliminar "${label}" con sus presentaciones y su stock? Esto no se puede deshacer.\n\nSi solo quieres dejar de ofrecerlo, usa el interruptor o pon su stock en 0.`)) return;
    run(() => admin.deleteProducts(products));
  }

  return (
    <div className="ch-card" style={{ marginTop: 10 }}>
      {name !== null ? (
        <div>
          <label style={{ display: "block", marginBottom: 10 }}><span className="ch-label">Nombre del upsell</span><input className="ch-input" value={name} onChange={(e) => setName(e.target.value)} /></label>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="ch-btn ch-btn-primary" style={small} disabled={busy || !name.trim()} onClick={async () => { if (await run(() => admin.renameGroup(group, name))) setName(null); }}>{busy ? "Guardando…" : "Guardar nombre"}</button>
            <button className="ch-btn ch-btn-secondary" style={small} disabled={busy} onClick={() => setName(null)}>Cancelar</button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 600 }}>{group.name}</div>
            <div style={{ fontSize: 12, color: status.color, marginTop: 2 }}>{status.text}</div>
          </div>
          <button
            type="button" role="switch" aria-checked={group.active} aria-label={`${group.active ? "Deshabilitar" : "Habilitar"} ${group.name}`}
            disabled={busy} onClick={() => run(() => admin.setActive(group, !group.active))}
            style={{ width: 48, height: 28, borderRadius: 999, flexShrink: 0, padding: 3, cursor: "pointer", border: "1px solid " + (group.active ? "var(--gold)" : "var(--text-faint)"), background: group.active ? "var(--gold)" : "var(--surface-2)", display: "flex", justifyContent: group.active ? "flex-end" : "flex-start", alignItems: "center" }}
          >
            <span style={{ width: 20, height: 20, borderRadius: 999, background: group.active ? "#14150F" : "var(--text-dim)" }} />
          </button>
        </div>
      )}
      {error && <div style={{ fontSize: 12, color: "var(--rust)", marginTop: 10 }}>{error}</div>}

      {group.products.map((pr) => (
        <div key={pr.name} style={{ borderTop: "1px solid var(--border)", marginTop: 14, paddingTop: 14 }}>
          {editing === pr.name ? (
            <UpsellProductForm original={pr} withSobre={addSobre} groupName={group.name} active={group.active} admin={admin} onDone={() => setEditing(null)} />
          ) : (
            <>
              <div style={{ display: "flex", gap: 12 }}>
                <div style={{ width: 64, flexShrink: 0 }}><UpsellPhoto src={pr.image} height={64} /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14.5, fontWeight: 600 }}>{pr.name}</div>
                  <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginTop: 2, lineHeight: 1.45, whiteSpace: "pre-line" }}>{pr.description || "Sin descripción"}</div>
                  {!pr.image && <div style={{ fontSize: 12, color: "var(--gold)", marginTop: 2 }}>Falta su imagen</div>}
                </div>
              </div>
              <div className="ch-flavor-list">
                {pr.options.map((o) => (
                  <AdminStockRow key={o.product.id} product={{ ...o.product, name: `${o.label} · ${formatMoney(o.model.priceSingle)}` }} stock={stockLevels?.[o.product.id] ?? 0} onSetStock={onSetStock} />
                ))}
              </div>
              {!pr.options.some((o) => /sobre/i.test(o.label)) && (
                <button className="ch-btn ch-btn-primary ch-btn-block" style={{ marginTop: 10, fontSize: 13 }} disabled={busy} onClick={() => { setAddSobre(true); setEditing(pr.name); }}>
                  <Plus size={15} /> Poner precio por sobre
                </button>
              )}
              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button className="ch-btn ch-btn-secondary" style={small} disabled={busy} onClick={() => { setAddSobre(false); setEditing(pr.name); }}>Editar producto</button>
                <button className="ch-btn ch-btn-secondary" style={{ ...small, color: "var(--rust)" }} disabled={busy} onClick={() => confirmDelete([pr], pr.name)}>Eliminar producto</button>
              </div>
            </>
          )}
        </div>
      ))}

      <div style={{ borderTop: "1px solid var(--border)", marginTop: 14, paddingTop: 14 }}>
        {editing === "" ? (
          <UpsellProductForm groupName={group.name} active={group.active} admin={admin} onDone={() => setEditing(null)} />
        ) : (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="ch-btn ch-btn-secondary" style={small} disabled={busy} onClick={() => setEditing("")}>Añadir producto</button>
            <button className="ch-btn ch-btn-secondary" style={small} disabled={busy} onClick={() => setName(group.name)}>Cambiar nombre</button>
            <button className="ch-btn ch-btn-secondary" style={small} disabled={busy} onClick={() => run(() => admin.backToCatalog(group))}>Regresar al catálogo</button>
            {group.products.length > 1 && (
              <button className="ch-btn ch-btn-secondary" style={{ ...small, color: "var(--rust)" }} disabled={busy} onClick={() => confirmDelete(group.products, group.name)}>Eliminar todo el upsell</button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const newUpsellOption = (label = "") => ({ key: Math.random(), label, priceSingle: "", priceDuo: "", stock: "" });
function UpsellProductForm({ original, withSobre, groupName, active, askGroup, admin, onDone }) {
  const [group, setGroup] = useState(groupName || "");
  const [name, setName] = useState(original?.name || "");
  const [description, setDescription] = useState(original?.description || "");
  const [image, setImage] = useState(original?.image || "");
  const [options, setOptions] = useState(() => original
    ? [...original.options.map((o) => ({
        key: o.product.id, option: o, label: o.label, priceSingle: String(o.model.priceSingle ?? ""),
        priceDuo: o.model.priceDuo > 0 && o.model.priceDuo < o.model.priceSingle * 2 ? String(o.model.priceDuo) : "",
      })), ...(withSobre ? [newUpsellOption("Sobre")] : [])]
    : [newUpsellOption("Caja"), newUpsellOption("Sobre")]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const change = (key, patch) => setOptions((list) => list.map((o) => (o.key === key ? { ...o, ...patch } : o)));

  async function pickImage(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    try { setImage(await shrinkImage(file)); } catch (err) { setError(err.message); }
  }

  async function submit() {
    const labels = options.map((o) => o.label.trim().toLowerCase());
    const badPrice = options.map((o) => cleanUpsellPrices(o.priceSingle, o.priceDuo).error).find(Boolean);
    const siblings = upsellGroups().find((g) => g.name === group.trim())?.products || [];
    const problem = !group.trim() ? "Ponle un nombre al upsell."
      : !name.trim() ? "Ponle un nombre al producto."
      : name.trim() !== original?.name && siblings.some((pr) => pr.name === name.trim()) ? "Ya hay un producto con ese nombre en este upsell."
      : labels.some((l) => !l) ? "Ponle nombre a cada presentación."
      : new Set(labels).size !== labels.length ? "Hay dos presentaciones con el mismo nombre."
      : badPrice || null;
    if (problem) { setError(problem); return; }
    const removed = (original?.options || []).filter((o) => !options.some((r) => r.option === o));
    if (removed.length > 0 && !window.confirm(`Se eliminará con su stock: ${removed.map((o) => o.label).join(", ")}. ¿Continuar?`)) return;
    setSaving(true);
    setError(null);
    const r = await admin.saveProduct({ groupName: group, active, original, form: { name, description, image, options } });
    setSaving(false);
    if (r.ok) onDone(); else setError(r.error || "No se pudo guardar.");
  }

  return (
    <div>
      {askGroup && (
        <label style={{ display: "block", marginBottom: 12 }}><span className="ch-label">Nombre del upsell (sale en la pregunta)</span><input className="ch-input" value={group} onChange={(e) => setGroup(e.target.value)} placeholder="Ej. Cereales" /></label>
      )}
      <label style={{ display: "block", marginBottom: 12 }}><span className="ch-label">Nombre del producto</span><input className="ch-input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label style={{ display: "block", marginBottom: 12 }}><span className="ch-label">Descripción</span><textarea className="ch-input ch-textarea" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 14 }}>
        <div style={{ width: 72, flexShrink: 0 }}><UpsellPhoto src={image} height={72} /></div>
        <label style={{ flex: 1, minWidth: 0 }}>
          <span className="ch-label">Imagen</span>
          <input type="file" accept="image/*" onChange={pickImage} style={{ width: "100%", fontSize: 12.5, color: "var(--text-dim)" }} />
        </label>
      </div>

      <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 8 }}>Presentaciones</div>
      {options.map((o) => (
        <div key={o.key} style={{ background: "var(--surface-2)", borderRadius: 12, padding: 12, marginBottom: 10 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
            <label style={{ flex: 1, minWidth: 0 }}><span className="ch-label">Presentación</span><input className="ch-input" value={o.label} onChange={(e) => change(o.key, { label: e.target.value })} placeholder="Ej. Sobre" /></label>
            {options.length > 1 && (
              <button type="button" aria-label={`Quitar ${o.label || "presentación"}`} className="ch-btn ch-btn-secondary" style={{ padding: 13 }} onClick={() => setOptions((list) => list.filter((x) => x.key !== o.key))}><X size={16} /></button>
            )}
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 8, alignItems: "flex-end" }}>
            <label style={{ flex: 1, minWidth: 0 }}><span className="ch-label">{o.label.trim() ? `Precio por ${o.label.trim().toLowerCase()}` : "Precio"}</span><input className="ch-input" type="number" min={1} inputMode="numeric" value={o.priceSingle} onChange={(e) => change(o.key, { priceSingle: e.target.value })} /></label>
            <label style={{ flex: 1, minWidth: 0 }}><span className="ch-label">2 por (opcional)</span><input className="ch-input" type="number" min={1} inputMode="numeric" value={o.priceDuo} onChange={(e) => change(o.key, { priceDuo: e.target.value })} /></label>
            {!o.option && (
              <label style={{ flex: 1, minWidth: 0 }}><span className="ch-label">Stock</span><input className="ch-input" type="number" min={0} inputMode="numeric" value={o.stock} onChange={(e) => change(o.key, { stock: e.target.value })} /></label>
            )}
          </div>
        </div>
      ))}
      <button type="button" className="ch-btn ch-btn-secondary ch-btn-block" style={{ fontSize: 12.5, marginBottom: 12 }} onClick={() => setOptions((list) => [...list, newUpsellOption(list.some((o) => /sobre/i.test(o.label)) ? "" : "Sobre")])}>
        <Plus size={14} /> Añadir presentación
      </button>

      {error && <div style={{ fontSize: 12, color: "var(--rust)", marginBottom: 10 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button className="ch-btn ch-btn-primary" style={{ flex: 1 }} disabled={saving} onClick={submit}>{saving ? "Guardando…" : "Guardar producto"}</button>
        <button className="ch-btn ch-btn-secondary" style={{ flex: 1 }} disabled={saving} onClick={onDone}>Cancelar</button>
      </div>
    </div>
  );
}

/* ============================================================================
   PUERTA DE ADMINISTRADOR
   Pantalla mínima, sin logo de cliente ni menú, para que quien llega aquí
   sepa que salió del recorrido normal de la tienda. Solo pide el código.
============================================================================ */
function AdminGateView({ onSuccess, onCancel }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [shake, setShake] = useState(false);
  const [checking, setChecking] = useState(false);

  async function submit(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!email.trim() || !password || checking) return;
    setChecking(true);
    setError("");
    const result = await signInAdmin(email.trim(), password);
    setChecking(false);
    if (result.ok) {
      onSuccess();
      return;
    }
    setError(result.error || "No se pudo iniciar sesión.");
    setShake(true);
    window.setTimeout(() => setShake(false), 400);
  }

  return (
    <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 24, background: "var(--bg)" }}>
      <style>{`@keyframes ch-shake { 0%,100%{transform:translateX(0)} 25%{transform:translateX(-6px)} 75%{transform:translateX(6px)} }`}</style>
      <div style={{ width: "100%", maxWidth: 320, animation: shake ? "ch-shake .35s" : "none" }}>
        <div style={{ textAlign: "center", marginBottom: 26 }}>
          <LogoMark style={{ margin: "0 auto 14px" }} />
          <div className="ch-serif" style={{ fontSize: 19 }}>Acceso de administrador</div>
          <div style={{ fontSize: 12.5, color: "var(--text-faint)", marginTop: 4 }}>Solo para dueños y personal autorizado.</div>
        </div>
        <div onKeyDown={(e) => { if (e.key === "Enter") submit(e); }}>
          <div className="ch-input-group">
            <label className="ch-label">Correo</label>
            <input
              className="ch-input"
              type="email"
              autoFocus
              value={email}
              onChange={(e) => { setEmail(e.target.value); setError(""); }}
            />
          </div>
          <div className="ch-input-group">
            <label className="ch-label">Contraseña</label>
            <input
              className="ch-input"
              type="password"
              value={password}
              onChange={(e) => { setPassword(e.target.value); setError(""); }}
            />
          </div>
          {error && <div style={{ color: "var(--rust)", fontSize: 12.5, marginTop: -6, marginBottom: 12 }}>{error}</div>}
          <button className="ch-btn ch-btn-primary ch-btn-block" type="button" disabled={checking} onClick={submit}>
            {checking ? "Verificando…" : "Entrar"}
          </button>
          <button className="ch-btn ch-btn-ghost ch-btn-block" type="button" style={{ marginTop: 10 }} disabled={checking} onClick={onCancel}>Volver a la tienda</button>
        </div>
      </div>
    </div>
  );
}

function AdminView({ customers, orders, stockLevels, onConfirmOrder, onCancelOrder, onUpdateOrderItemQty, onApplyPromoToOrder, onRegisterManualSale, onSetStock, catalogVersion, onAddModel, onUpdateModel, onDeleteModel, onAddFlavor, onDeleteFlavor, upsellError, upsellAdmin, onExit, onRefreshOrders, soundOn, onToggleSound, ordersLoading, rewardsToDeliver, onMarkRewardDelivered }) {
  const [tab, setTab] = useState("pedidos");
  const stats = useMemo(() => computeAdminStats(customers, orders), [customers, orders]);

  return (
    <div style={{ paddingTop: 20 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
        <div>
          <h1 className="ch-serif" style={{ fontSize: 24 }}>Panel de administrador</h1>
          <p style={{ color: "var(--text-dim)", fontSize: 13.5, marginTop: 4 }}>
            Pedidos, comportamiento y valor de vida (LTV) de tus clientes.
          </p>
        </div>
        <button
          onClick={onExit}
          style={{ flexShrink: 0, background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 10, padding: "8px 12px", fontSize: 12.5, color: "var(--text-dim)", cursor: "pointer", display: "flex", alignItems: "center", gap: 6, fontFamily: "'Inter', sans-serif" }}
        >
          <LogOut size={14} /> Salir
        </button>
      </div>
      <div className="ch-tag ch-tag-unavailable" style={{ marginTop: 10, display: "inline-block" }}>
        Solo para administradores — datos de la sesión actual
      </div>

      <div style={{ display: "flex", gap: 8, marginTop: 18, overflowX: "auto", paddingBottom: 4, WebkitOverflowScrolling: "touch" }}>
        <button
          className={"ch-btn " + (tab === "pedidos" ? "ch-btn-primary" : "ch-btn-secondary")}
          style={{ flex: "0 0 auto", padding: "11px 16px", fontSize: 13 }}
          onClick={() => setTab("pedidos")}
        >
          Pedidos{stats.pendingOrders.length > 0 ? ` (${stats.pendingOrders.length})` : ""}
        </button>
        <button
          className={"ch-btn " + (tab === "historial" ? "ch-btn-primary" : "ch-btn-secondary")}
          style={{ flex: "0 0 auto", padding: "11px 16px", fontSize: 13 }}
          onClick={() => setTab("historial")}
        >
          Historial
        </button>
        <button
          className={"ch-btn " + (tab === "venta" ? "ch-btn-primary" : "ch-btn-secondary")}
          style={{ flex: "0 0 auto", padding: "11px 16px", fontSize: 13 }}
          onClick={() => setTab("venta")}
        >
          Venta manual
        </button>
        <button
          className={"ch-btn " + (tab === "stock" ? "ch-btn-primary" : "ch-btn-secondary")}
          style={{ flex: "0 0 auto", padding: "11px 16px", fontSize: 13 }}
          onClick={() => setTab("stock")}
        >
          Stock
        </button>
        <button
          className={"ch-btn " + (tab === "productos" ? "ch-btn-primary" : "ch-btn-secondary")}
          style={{ flex: "0 0 auto", padding: "11px 16px", fontSize: 13 }}
          onClick={() => setTab("productos")}
        >
          Productos
        </button>
        <button
          className={"ch-btn " + (tab === "upsells" ? "ch-btn-primary" : "ch-btn-secondary")}
          style={{ flex: "0 0 auto", padding: "11px 16px", fontSize: 13 }}
          onClick={() => setTab("upsells")}
        >
          Upsells
        </button>
        <button
          className={"ch-btn " + (tab === "estadisticas" ? "ch-btn-primary" : "ch-btn-secondary")}
          style={{ flex: "0 0 auto", padding: "11px 16px", fontSize: 13 }}
          onClick={() => setTab("estadisticas")}
        >
          Estadísticas
        </button>
      </div>

      {tab === "pedidos" ? (
        <AdminOrdersTab
          stats={stats}
          customers={customers}
          onConfirmOrder={onConfirmOrder}
          onCancelOrder={onCancelOrder}
          onUpdateOrderItemQty={onUpdateOrderItemQty}
          onApplyPromoToOrder={onApplyPromoToOrder}
          onRefresh={onRefreshOrders}
          soundOn={soundOn}
          onToggleSound={onToggleSound}
          refreshing={ordersLoading}
          rewardsToDeliver={rewardsToDeliver}
          onMarkRewardDelivered={onMarkRewardDelivered}
          onOpenHistory={() => setTab("historial")}
        />
      ) : tab === "historial" ? (
        <AdminHistoryTab allOrders={stats.allOrders} customers={customers} />
      ) : tab === "venta" ? (
        <AdminManualSaleTab
          customers={customers}
          stockLevels={stockLevels}
          onRegisterManualSale={onRegisterManualSale}
        />
      ) : tab === "stock" ? (
        <AdminStockTab stockLevels={stockLevels} onSetStock={onSetStock} />
      ) : tab === "productos" ? (
        <AdminProductsTab
          key={catalogVersion}
          onAddModel={onAddModel}
          onUpdateModel={onUpdateModel}
          onDeleteModel={onDeleteModel}
          onAddFlavor={onAddFlavor}
          onDeleteFlavor={onDeleteFlavor}
        />
      ) : tab === "upsells" ? (
        <AdminUpsellsTab
          loadError={upsellError}
          stockLevels={stockLevels}
          onSetStock={onSetStock}
          admin={upsellAdmin}
        />
      ) : (
        <AdminStatsTab stats={stats} stockLevels={stockLevels} customers={customers} orders={orders} />
      )}
    </div>
  );
}

/* ============================================================================
   NOTA DE ARQUITECTURA (para el resumen de entrega, no se ejecuta)
   /services previstos: authService, customerService, orderService,
   rewardService, redemptionService, referralService, promotionService.
   Cada uno hoy lee/escribe sobre el estado de React de este archivo;
   migrar a backend significa reemplazar esas funciones por llamadas
   fetch/SDK sin tocar los componentes de UI.
============================================================================ */
