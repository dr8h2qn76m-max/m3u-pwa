"use strict";
// ============================================================================
// Les gestes et la matière de l'app : glisser, choix à lentille, panneaux, verre, couleurs des pochettes.
// Rien ici ne connaît les playlists. Les ressorts sont des courbes CSS (index.html : --spring et --soft).
// ============================================================================

const calm = matchMedia("(prefers-reduced-motion: reduce)");
const between = (low, x, high) => Math.max(low, Math.min(high, x));

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// ---------------------------------------------------------------- Glisser
// Suit un doigt posé sur un élément « selector ». Un simple appui reste un clic ordinaire ; après un vrai glissement, le clic
// que le navigateur ajoute est avalé, et « end » dit où le doigt s'est levé (dropped : faux si le geste a été interrompu).
function onDrag(selector, move, end) {
  let held = null, x0 = 0, y0 = 0, moved = false, endedAt = -1000;
  addEventListener("pointerdown", e => {
    if (!e.isPrimary) return; // un second doigt ne prend ni ne lâche rien
    held = e.target.closest ? e.target.closest(selector) : null;
    x0 = e.clientX; y0 = e.clientY; moved = false;
  });
  addEventListener("pointermove", e => {
    if (!held || !e.isPrimary) return;
    moved = moved || Math.hypot(e.clientX - x0, e.clientY - y0) > 4;
    if (!moved || held.disabled) return;
    held.classList.add("drag");
    move(held, e.clientX - x0, e.clientY - y0, e);
  });
  const stop = dropped => e => {
    if (!e.isPrimary) return;
    const node = held;
    held = null;
    if (!node || !moved || node.disabled) return;
    endedAt = e.timeStamp;
    node.classList.remove("drag");
    end(node, e.clientX - x0, e.clientY - y0, dropped, e);
  };
  addEventListener("pointerup", stop(true));
  addEventListener("pointercancel", stop(false));
  addEventListener("click", e => { if (e.isTrusted && e.detail && e.timeStamp - endedAt < 60) { e.preventDefault(); e.stopPropagation(); } }, true);
}

// L'interrupteur : 20 px séparent « non » de « oui ». Un doigt qui bouge à peine a voulu appuyer
const slid = (box, dx) => between(0, (box.checked ? 1 : 0) + dx / 20, 1);
onDrag(".switch", (box, dx) => box.style.setProperty("--x", slid(box, dx)), (box, dx, dy, dropped) => {
  box.style.removeProperty("--x");
  if (dropped && (Math.hypot(dx, dy) < 10 || (slid(box, dx) > 0.5) !== box.checked)) box.click();
});

// Le choix à lentille : la lentille suit le doigt, le choix se fait au lâcher
const choices = seg => [...seg.querySelectorAll("button:not([hidden])")];
const under = (seg, e) => { const r = seg.getBoundingClientRect(), n = choices(seg).length; return between(0, (e.clientX - r.left - 4) / ((r.width - 8) / n) - 0.5, n - 1); };
onDrag(".seg", (seg, dx, dy, e) => { if (!seg.querySelector("button:disabled")) seg.style.setProperty("--x", under(seg, e)); }, (seg, dx, dy, dropped, e) => {
  const button = choices(seg)[Math.round(under(seg, e))];
  if (dropped) button.click();
  seg.style.removeProperty("--x");
});

// ---------------------------------------------------------------- Panneaux
// Un panneau se ferme en le tirant vers le bas, en touchant à côté, ou avec Échap
onDrag(".grab", (grab, dx, dy) => { grab.closest("dialog").style.transform = `translateY(${Math.max(dy, dy / 8)}px)`; }, (grab, dx, dy, dropped) => {
  const d = grab.closest("dialog");
  d.style.transform = "";
  if (dropped && dy > 90) d.close();
});
document.querySelectorAll("dialog").forEach(d => {
  const beside = e => { const r = d.getBoundingClientRect(); return e.target === d && (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right); };
  let began = false; // ni une sélection de texte qui déborde du panneau, ni le second appui d'un double appui, pendant qu'il monte
  d.addEventListener("pointerdown", e => { began = beside(e) && settled(); });
  d.addEventListener("click", e => { if (e.target.closest(".title button") || began && e.detail && beside(e)) d.close(); });
});

// Le clavier d'un téléphone recouvre le bas de la page : la page se raccourcit d'autant, et les panneaux montent au-dessus
if (window.visualViewport) {
  // --keys : la hauteur du clavier. --kb : ce qu'il recouvre encore de la page, moins si elle a glissé au-dessus de lui.
  // innerHeight rapetisse sur iPhone quand la page glisse ; clientHeight ignore, sur Android, la barre d'adresse repliée
  const view = window.visualViewport, page = document.documentElement, touch = matchMedia("(pointer: coarse)");
  let { height } = view, width = page.clientWidth;
  const lift = () => {
    const keys = view.scale < 1.05 ? Math.max(0, Math.round(Math.max(innerHeight, page.clientHeight) - view.height)) : 0;
    page.style.setProperty("--keys", keys + "px");
    page.toggleAttribute("data-keys", keys > 120);
    page.style.setProperty("--kb", Math.max(0, keys - Math.round(view.offsetTop)) + "px");
    // Le clavier s'ouvre, ou le téléphone tourne avec lui : 120 points d'un coup, sans zoom, sur un écran tactile. Un défilement ou des
    // suggestions en font moins. Tourné sans clavier, la largeur change et rien ne recouvre la page. L'iPhone la fait glisser juste
    // après, d'où l'attente.
    const lost = height - view.height;
    if (touch.matches && view.scale < 1.05 && (keys > 120 ? Math.abs(lost) > 120 : lost > 120 && page.clientWidth === width)) setTimeout(() => dispatchEvent(new Event("keyboard")), 150);
    ({ height } = view);
    width = page.clientWidth;
  };
  view.addEventListener("resize", lift);
  view.addEventListener("scroll", lift);
}

// ---------------------------------------------------------------- Pochettes
// La couleur la plus vive d'une image, ni trop sombre ni trop pâle pour porter le rond blanc d'un interrupteur
function toneOf(img) {
  const canvas = el("canvas", { width: 10, height: 10 }), ctx = canvas.getContext("2d", { willReadFrequently: true });
  let best = [0, 0, 0.55], score = 0.06;
  try {
    ctx.drawImage(img, 0, 0, 10, 10);
    const { data } = ctx.getImageData(0, 0, 10, 10);
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255], max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
      if (d * (1 - Math.abs(l - 0.5)) <= score) continue;
      score = d * (1 - Math.abs(l - 0.5));
      best = [(max === r ? (g - b) / d + 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60 % 360, d / (1 - Math.abs(2 * l - 1)), l];
    }
  } catch { return ""; } // image d'un service qui ne laisse pas lire ses pixels
  return `hsl(${Math.round(best[0])} ${Math.round(best[1] ? between(45, best[1] * 100, 82) : 0)}% ${Math.round(between(42, best[2] * 100, 58))}%)`;
}

// Une image et sa couleur. Demandée d'abord de façon à pouvoir lire ses pixels ; sinon, telle quelle.
const tones = new Map();
function picture(url, onTone, more) {
  const img = el("img", { alt: "", draggable: false, decoding: "async", crossOrigin: "anonymous", ...more });
  img.addEventListener("load", () => { if (!tones.has(url)) tones.set(url, toneOf(img)); onTone(tones.get(url)); });
  img.addEventListener("error", () => { if (img.crossOrigin) { img.removeAttribute("crossorigin"); img.src = url; } else { const blank = el("span", { className: "blank" }); Object.assign(blank.dataset, img.dataset); img.replaceWith(blank); } });
  img.src = url;
  return img;
}

// Déplace un élément d'un état de la page à l'autre au lieu de le faire sauter
const SOFT = getComputedStyle(document.documentElement).getPropertyValue("--soft");
function glide(node, change) {
  const a = node.getBoundingClientRect(), box = node.parentNode.style;
  box.transition = "none"; // mesurer la place d'arrivée, pas celle du premier instant
  change();
  const b = node.getBoundingClientRect();
  box.transition = "";
  if (!calm.matches && a.width && b.width) node.animate([{ transform: `translate(${a.x - b.x}px, ${a.y - b.y}px) scale(${a.width / b.width})` }, { transform: "none" }], { duration: 650, easing: SOFT });
}

// ---------------------------------------------------------------- Verre
// Chrome, Edge et Android savent déformer ce qui passe derrière le bord du verre ; Safari garde le flou et les reflets.
// La carte dit, pour chaque point, de combien décaler l'image : rien au centre, de plus en plus vers le bord.
function bendMap(w, h, r, depth) {
  const canvas = el("canvas", { width: w, height: h }), ctx = canvas.getContext("2d"), image = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const px = x + 0.5 - w / 2, py = y + 0.5 - h / 2, qx = Math.abs(px) - (w / 2 - r), qy = Math.abs(py) - (h / 2 - r), corner = qx > 0 && qy > 0, far = corner ? Math.hypot(qx, qy) : Math.max(qx, qy);
    const push = r - far < 0 ? 0 : (1 - Math.min(1, (r - far) / depth)) ** 2 * 127, o = (y * w + x) * 4;
    image.data[o] = 128 - Math.sign(px) * (corner ? qx / far : qx > qy ? 1 : 0) * push;
    image.data[o + 1] = 128 - Math.sign(py) * (corner ? qy / far : qx > qy ? 0 : 1) * push;
    image.data[o + 2] = 128; image.data[o + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

const bends = /Chrome\//.test(navigator.userAgent) && !calm.matches && !matchMedia("(prefers-reduced-transparency: reduce)").matches;
function bend(node, id) {
  if (!bends) return;
  document.body.insertAdjacentHTML("beforeend", `<svg style="position:absolute;width:0;height:0" aria-hidden="true"><filter id="${id}" x="0" y="0" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
    <feImage x="0" y="0" preserveAspectRatio="none" result="m"/><feDisplacementMap in="SourceGraphic" in2="m" scale="46" xChannelSelector="R" yChannelSelector="G"/></filter></svg>`);
  const filter = $(id), map = filter.firstElementChild;
  let timer = 0;
  new ResizeObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(() => { // la carte se refait quand la taille est posée
      const w = node.offsetWidth, h = node.offsetHeight;
      if (!w) return;
      for (const n of [filter, map]) { n.setAttribute("width", w); n.setAttribute("height", h); }
      map.setAttribute("href", bendMap(w, h, Math.min(parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0, w / 2, h / 2), 18));
      node.style.backdropFilter = `blur(6px) url(#${id}) saturate(1.7)`;
    }, 120);
  }).observe(node);
}

// ---------------------------------------------------------------- QR code
// Le dessin d'un QR code (ISO/IEC 18004), en octets et en correction L : assez pour une adresse, sans bibliothèque.
// Rend le côté, en carrés, et le tracé SVG des carrés noirs ; rien si le texte est trop long (858 octets).
function qrCode(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const perBlock = [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28], blocks = [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8];
  const marks = v => v < 2 ? 0 : Math.floor(v / 7) + 2; // motifs d'alignement par côté
  const total = v => Math.floor(((16 * v + 128) * v + 64 - (v < 2 ? 0 : (25 * marks(v) - 10) * marks(v) - 55) - (v < 7 ? 0 : 36)) / 8);
  const room = v => total(v) - perBlock[v - 1] * blocks[v - 1];
  let v = 1;
  while (v <= 20 && bytes.length + (v < 10 ? 2 : 3) > room(v)) v++;
  if (v > 20) return null;

  // Les données : mode « octets », longueur, texte, puis du remplissage
  const bits = [], put = (value, n) => { for (let i = n - 1; i >= 0; i--) bits.push(value >> i & 1); };
  put(4, 4); put(bytes.length, v < 10 ? 8 : 16); bytes.forEach(b => put(b, 8)); put(0, Math.min(4, room(v) * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = Array.from({ length: bits.length / 8 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(""), 2));
  for (let pad = 236; data.length < room(v); pad ^= 253) data.push(pad);

  // La correction d'erreurs de Reed-Solomon, bloc par bloc, puis les blocs entrelacés
  const times = (a, b) => { let z = 0; for (let i = 7; i >= 0; i--) z = z << 1 ^ (z >> 7) * 285 ^ (b >> i & 1) * a; return z; };
  const ecc = perBlock[v - 1], n = blocks[v - 1], short = n - total(v) % n, length = Math.floor(total(v) / n) - ecc;
  let divisor = Array(ecc - 1).fill(0).concat(1), root = 1;
  for (let i = 0; i < ecc; i++) { divisor = divisor.map((d, j) => times(d, root) ^ (divisor[j + 1] || 0)); root = times(root, 2); }
  const parts = [];
  for (let i = 0, at = 0; i < n; i++) {
    const part = data.slice(at, at += length + (i < short ? 0 : 1)), rest = Array(ecc).fill(0);
    for (const b of part) { const f = b ^ rest.shift(); rest.push(0); divisor.forEach((d, j) => { rest[j] ^= times(d, f); }); }
    parts.push({ part, rest });
  }
  const words = [];
  for (let i = 0; i <= length; i++) for (const p of parts) if (i < p.part.length) words.push(p.part[i]);
  for (let i = 0; i < ecc; i++) for (const p of parts) words.push(p.rest[i]);

  // Le dessin : les repères d'abord, puis les données en zigzag, avec le masque 0
  const size = v * 4 + 17, dark = Array.from({ length: size }, () => Array(size).fill(null)), set = (x, y, on) => { if (dark[y] && x >= 0 && x < size) dark[y][x] = !!on; };
  const eye = (cx, cy) => { for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) { const d = Math.max(Math.abs(x), Math.abs(y)); set(cx + x, cy + y, d !== 2 && d !== 4); } };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  eye(3, 3); eye(size - 4, 3); eye(3, size - 4);
  const step = v < 2 ? 0 : Math.ceil((size - 13) / (marks(v) * 2 - 2)) * 2, spots = v < 2 ? [] : [6, ...Array.from({ length: marks(v) - 1 }, (_, i) => size - 7 - step * (marks(v) - 2 - i))];
  spots.forEach((cy, i) => spots.forEach((cx, j) => {
    if ((!i && !j) || (!i && j === spots.length - 1) || (i === spots.length - 1 && !j)) return; // la place des yeux
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(cx + x, cy + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
  }));
  const format = 0b111011111000100; // correction L, masque 0
  for (let i = 0; i < 15; i++) {
    const on = format >> i & 1;
    if (i < 6) set(8, i, on); else if (i < 8) set(8, i + 1, on); else if (i === 8) set(7, 8, on); else set(14 - i, 8, on);
    if (i < 8) set(size - 1 - i, 8, on); else set(8, size - 15 + i, on);
  }
  set(8, size - 8, true);
  if (v >= 7) {
    let rest = v;
    for (let i = 0; i < 12; i++) rest = rest << 1 ^ (rest >> 11) * 0x1F25;
    const version = v << 12 | rest;
    for (let i = 0; i < 18; i++) { const a = size - 11 + i % 3, b = Math.floor(i / 3); set(a, b, version >> i & 1); set(b, a, version >> i & 1); }
  }
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let k = 0; k < size; k++) for (const x of [right, right - 1]) {
      const y = (right + 1 & 2) === 0 ? size - 1 - k : k;
      if (dark[y][x] !== null) continue;
      dark[y][x] = !!((i < words.length * 8 ? words[i >> 3] >> 7 - (i & 7) & 1 : 0) ^ ((x + y) % 2 === 0));
      i++;
    }
  }
  return { size, path: dark.flatMap((line, y) => line.map((on, x) => on ? `M${x} ${y}h1v1h-1z` : "")).join("") };
}
