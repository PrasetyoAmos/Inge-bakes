import { TOKO, KURIR, BAYAR, TIER, RP_PER_POIN_DIDAPAT, NILAI_POIN, JAM_BATAS_BAYAR, HARI_PRODUKSI, KAPASITAS_HARIAN } from "./config.js";

const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
class Salah extends Error { constructor(m, s = 400) { super(m); this.status = s; } }
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const acak = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const tier = belanja => TIER.find(t => belanja >= t[1]);
const teks = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const bulat = (v, min, max) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new Salah("Angka tidak valid"); return n; };

const tglWIB = (tambah = 0) => new Date(Date.now() + 7 * 36e5 + tambah * 864e5).toISOString().slice(0, 10);
// Satu baris jurnal. nilaiSql menghasilkan rupiah; syaratSql memastikan hanya tercatat sekali.
const jur = (db, ref, ket, akun, sisi, nilaiSql, syaratSql = "1", ...arg) =>
  db.prepare(`INSERT INTO jurnal(waktu,ref,ket,akun,debit,kredit) SELECT ?,?,?,?,${sisi === "D" ? "v,0" : "0,v"} FROM (SELECT CAST(ROUND(${nilaiSql}) AS INTEGER) AS v) WHERE v>0 AND (${syaratSql})`)
    .bind(Date.now(), ref, ket, akun, ...arg);
const pasang = (db, ref, ket, debit, kredit, nilai) => [jur(db, ref, ket, debit, "D", String(Number(nilai))), jur(db, ref, ket, kredit, "K", String(Number(nilai)))];

async function hashSandi(sandi, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(sandi), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, k, 256));
}
// Kunci sesi: pakai SESSION_SECRET kalau ada, kalau tidak dibuat acak sekali dan disimpan di D1.
async function kunciSesi(env) {
  if (env.SESSION_SECRET?.length >= 32) return env.SESSION_SECRET;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS setelan(nama TEXT PRIMARY KEY, nilai TEXT NOT NULL)").run();
  await env.DB.prepare("INSERT OR IGNORE INTO setelan VALUES('session_secret',?)").bind(acak(32)).run();
  return (await env.DB.prepare("SELECT nilai FROM setelan WHERE nama='session_secret'").first()).nilai;
}
// Mode cek: admin terbuka tanpa sandi, hanya selama ADMIN_PASSWORD belum diisi dan tanggalnya belum lewat.
const adminTerbuka = env => !env.ADMIN_PASSWORD && !!env.TANPA_SANDI_SAMPAI && tglWIB() <= env.TANPA_SANDI_SAMPAI;
async function tanda(env, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(await kunciSesi(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
const buatToken = async (env, siapa, jam) => { const d = `${siapa}.${Date.now() + jam * 36e5}`; return `${d}.${await tanda(env, d)}`; };
async function bacaToken(env, req) {
  const [siapa, exp, sig] = (req.headers.get("authorization") || "").replace("Bearer ", "").split(".");
  if (!sig || Number(exp) < Date.now() || sig !== await tanda(env, `${siapa}.${exp}`)) return null;
  return siapa;
}
const log = (db, id, status, catatan, oleh) => db.prepare("INSERT INTO log_order(order_id,waktu,status,catatan,oleh) VALUES(?,?,?,?,?)").bind(id, Date.now(), status, catatan, oleh);

// Pesan stok untuk satu order. Atomik: CHECK(stok>=0) membatalkan seluruh batch kalau ada yang kurang.
async function pesanStok(db, id) {
  try {
    await db.batch([
      db.prepare(`UPDATE produk SET stok = stok - (SELECT qty FROM items WHERE order_id=?1 AND items.sku=produk.sku)
        WHERE sku IN (SELECT sku FROM items WHERE order_id=?1) AND EXISTS(SELECT 1 FROM orders WHERE id=?1 AND stok_dipesan=0 AND status!='batal')`).bind(id),
      db.prepare("UPDATE items SET hpp=(SELECT hpp FROM produk WHERE produk.sku=items.sku) WHERE order_id=?1 AND EXISTS(SELECT 1 FROM orders WHERE id=?1 AND stok_dipesan=0 AND status!='batal')").bind(id),
      db.prepare("UPDATE orders SET stok_dipesan=1 WHERE id=? AND stok_dipesan=0 AND status!='batal'").bind(id),
    ]);
    return true;
  } catch (e) { if (/CHECK constraint/i.test(e.message)) return false; throw e; }
}
// Masukkan order yang sudah dibayar ke antrian, atau ke pendingan kalau stok kurang.
async function antrikan(db, id, dari, oleh) {
  await pesanStok(db, id);
  const o = await db.prepare("SELECT stok_dipesan FROM orders WHERE id=?").bind(id).first();
  const status = o.stok_dipesan ? "antrian" : "pending", alasan = o.stok_dipesan ? "" : "Stok kurang";
  const r = await db.prepare("UPDATE orders SET status=?, alasan=?, antri_sejak=CASE WHEN antri_sejak=0 THEN ? ELSE antri_sejak END WHERE id=? AND status=?")
    .bind(status, alasan, Date.now(), id, dari).run();
  if (r.meta.changes) await log(db, id, status, alasan, oleh).run();
}
async function batalkan(db, id, dari, catatan, oleh) {
  const cocok = "EXISTS(SELECT 1 FROM orders WHERE id=?1 AND status=?2)";
  const lunas = `EXISTS(SELECT 1 FROM orders WHERE id=? AND status=? AND dibayar=1)`;
  const hasil = await db.batch([
    jur(db, id, "Refund order batal", "Uang muka pelanggan", "D", `(SELECT total FROM orders WHERE id='${id.replace(/\W/g, "")}')`, lunas, id, dari),
    jur(db, id, "Refund order batal", "Kas", "K", `(SELECT total FROM orders WHERE id='${id.replace(/\W/g, "")}')`, lunas, id, dari),
    db.prepare(`UPDATE produk SET hpp = (stok*hpp + (SELECT qty*hpp FROM items WHERE order_id=?1 AND items.sku=produk.sku)) / (stok + (SELECT qty FROM items WHERE order_id=?1 AND items.sku=produk.sku))
      WHERE sku IN (SELECT sku FROM items WHERE order_id=?1) AND ${cocok} AND (SELECT stok_dipesan FROM orders WHERE id=?1)=1`).bind(id, dari),
    db.prepare(`UPDATE produk SET stok = stok + (SELECT qty FROM items WHERE order_id=?1 AND items.sku=produk.sku)
      WHERE sku IN (SELECT sku FROM items WHERE order_id=?1) AND ${cocok} AND (SELECT stok_dipesan FROM orders WHERE id=?1)=1`).bind(id, dari),
    db.prepare(`UPDATE members SET poin = poin + (SELECT poin_pakai FROM orders WHERE id=?1) WHERE id=(SELECT member_id FROM orders WHERE id=?1) AND ${cocok}`).bind(id, dari),
    db.prepare("UPDATE orders SET status='batal', alasan=?3, stok_dipesan=0 WHERE id=?1 AND status=?2").bind(id, dari, catatan),
  ]);
  if (hasil[hasil.length - 1].meta.changes) await log(db, id, "batal", catatan, oleh).run();
}
async function kadaluarsa(db) {
  const { results } = await db.prepare("SELECT id FROM orders WHERE status='bayar' AND dibuat<? LIMIT 50").bind(Date.now() - JAM_BATAS_BAYAR * 36e5).all();
  for (const o of results) await batalkan(db, o.id, "bayar", "Lewat batas waktu bayar", "sistem");
}
// Setelah restock: lepaskan pendingan stok, yang paling lama antri lebih dulu.
async function lepasPendingan(db) {
  const { results } = await db.prepare("SELECT id FROM orders WHERE status='pending' AND alasan='Stok kurang' ORDER BY deadline, prioritas DESC, antri_sejak LIMIT 100").all();
  for (const o of results) await antrikan(db, o.id, "pending", "sistem");
}

async function buatOrder(db, b, member) {
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 30) throw new Salah("Keranjang kosong");
  if (!KURIR[b.kurir] || !BAYAR[b.bayar]) throw new Salah("Pilih kurir dan pembayaran");
  const a = {};
  for (const k of ["nama", "hp", "prov", "kota", "kec", "pos", "jalan", "catatan"]) {
    a[k] = teks(b.alamat?.[k]);
    if (!a[k] && k !== "catatan") throw new Salah("Alamat belum lengkap");
  }
  if (!/^(\+?62|0)8\d{7,12}$/.test(a.hp.replace(/[\s-]/g, "")) || !/^\d{5}$/.test(a.pos)) throw new Salah("Nomor HP atau kode pos tidak valid");
  const items = new Map();
  for (const i of b.items) items.set(String(i.sku), (items.get(String(i.sku)) || 0) + bulat(i.qty, 1, 200));
  let subtotal = 0, berat = 0;
  const baris = [];
  for (const [sku, qty] of items) { // harga selalu dari database, bukan dari browser
    const p = await db.prepare("SELECT * FROM produk WHERE sku=? AND aktif=1").bind(sku).first();
    if (!p) throw new Salah("Ada produk yang sudah tidak dijual");
    subtotal += p.harga * qty; berat += p.berat * qty;
    baris.push([sku, `${p.nama} (${p.ukuran})`, qty, p.harga]);
  }
  const deadline = String(b.tanggal || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline) || isNaN(Date.parse(deadline)) || deadline < tglWIB(HARI_PRODUKSI) || deadline > tglWIB(90))
    throw new Salah(`Tanggal kirim paling cepat ${tglWIB(HARI_PRODUKSI)}`);
  const jumlah = [...items.values()].reduce((x, y) => x + y, 0);
  const terisi = await db.prepare("SELECT COALESCE(SUM(i.qty),0) AS n FROM items i JOIN orders o ON o.id=i.order_id WHERE o.deadline=? AND o.status!='batal'").bind(deadline).first();
  if (terisi.n + jumlah > KAPASITAS_HARIAN) throw new Salah("Jadwal tanggal itu sudah penuh, pilih tanggal lain");
  const ongkir = KURIR[b.kurir][1] * Math.max(1, Math.ceil(berat / 1000));
  const t = member ? tier(member.belanja) : null;
  let diskon = t ? Math.floor(subtotal * t[2] / 100) : 0;
  const kode = teks(b.voucher, 30).toUpperCase();
  let v = null;
  if (kode) {
    v = await db.prepare("SELECT * FROM voucher WHERE kode=? AND aktif=1 AND kuota>0").bind(kode).first();
    if (!v || subtotal < v.min_belanja) throw new Salah(v ? `Voucher butuh belanja minimal Rp${v.min_belanja.toLocaleString("id-ID")}` : "Voucher tidak berlaku");
    diskon += Math.min(v.potongan, v.ongkir_saja ? ongkir : Math.max(0, subtotal - diskon));
  }
  const poin = member && b.pakaiPoin ? Math.min(member.poin, Math.floor((subtotal + ongkir - diskon) / 2 / NILAI_POIN)) : 0;
  diskon += poin * NILAI_POIN;
  const total = subtotal + ongkir - diskon;
  const id = "TM" + Date.now().toString(36).toUpperCase() + acak(2).toUpperCase(), kunci = acak(12);
  const status = b.bayar === "cod" ? "verifikasi" : "bayar";
  const stmts = [
    db.prepare("INSERT INTO orders(id,kunci,member_id,status,prioritas,subtotal,ongkir,diskon,poin_pakai,total,kurir,bayar,alamat,dibuat,deadline) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, kunci, member?.id ?? null, status, (b.kurir === "instan" ? 2 : 0) + (t?.[0] === "Gold" ? 1 : 0), subtotal, ongkir, diskon, poin, total, b.kurir, b.bayar, JSON.stringify(a), Date.now(), deadline),
    ...baris.map(x => db.prepare("INSERT INTO items(order_id,sku,nama,qty,harga) VALUES(?,?,?,?,?)").bind(id, ...x)),
    log(db, id, status, "Order masuk", member ? "member" : "tamu"),
  ];
  if (poin) stmts.push(db.prepare("UPDATE members SET poin=poin-? WHERE id=?").bind(poin, member.id)); // CHECK(poin>=0) mencegah dobel pakai
  if (v) stmts.push(db.prepare("UPDATE voucher SET kuota=kuota-1 WHERE kode=?").bind(v.kode)); // CHECK(kuota>=0)
  await db.batch(stmts);
  await pesanStok(db, id);
  return { id, kunci };
}
async function detail(db, id) {
  const o = await db.prepare("SELECT * FROM orders WHERE id=?").bind(id).first();
  if (!o) throw new Salah("Order tidak ditemukan", 404);
  o.alamat = JSON.parse(o.alamat);
  o.items = (await db.prepare("SELECT * FROM items WHERE order_id=?").bind(id).all()).results;
  o.log = (await db.prepare("SELECT waktu,status,catatan,oleh FROM log_order WHERE order_id=? ORDER BY id").bind(id).all()).results;
  o.kurirNama = KURIR[o.kurir][0]; o.bayarNama = BAYAR[o.bayar];
  return o;
}
// Alur ERP yang diizinkan: aksi -> [status asal, status tujuan]
const AKSI = {
  konfirmasi: [["bayar", "verifikasi"], null],
  produksi: [["antrian"], "produksi"],
  kemas: [["produksi"], "kemas"],
  kirim: [["kemas"], "kirim"],
  selesai: [["kirim"], "selesai"],
  tahan: [["antrian", "produksi", "kemas"], "pending"],
  lanjut: [["pending"], null],
  batal: [["bayar", "verifikasi", "antrian", "pending", "produksi", "kemas"], "batal"],
};
async function aksiAdmin(db, id, b) {
  const rule = AKSI[b.aksi], o = await db.prepare("SELECT * FROM orders WHERE id=?").bind(id).first();
  if (!rule || !o || !rule[0].includes(o.status)) throw new Salah("Aksi tidak bisa dilakukan pada status ini. Muat ulang.", 409);
  const catatan = teks(b.catatan);
  if ((b.aksi === "tahan" || b.aksi === "batal") && !catatan) throw new Salah("Isi alasannya");
  if (b.aksi === "kirim" && !teks(b.resi)) throw new Salah("Isi nomor resi atau nama kurir");
  if (b.aksi === "konfirmasi" && o.bayar !== "cod") {
    const syarat = "EXISTS(SELECT 1 FROM orders WHERE id=? AND dibayar=0 AND status IN ('bayar','verifikasi'))";
    await db.batch([
      jur(db, id, "Pembayaran diterima", "Kas", "D", String(Number(o.total)), syarat, id),
      jur(db, id, "Pembayaran diterima", "Uang muka pelanggan", "K", String(Number(o.total)), syarat, id),
      db.prepare("UPDATE orders SET dibayar=1 WHERE id=? AND dibayar=0 AND status IN ('bayar','verifikasi')").bind(id),
    ]);
  }
  if (b.aksi === "konfirmasi" || b.aksi === "lanjut") return antrikan(db, id, o.status, "admin");
  if (b.aksi === "batal") return batalkan(db, id, o.status, catatan, "admin");
  if (b.aksi === "selesai") {
    const ok = "EXISTS(SELECT 1 FROM orders WHERE id=? AND status='kirim')", n = v => String(Number(v));
    const hpp = "(SELECT SUM(qty*hpp) FROM items WHERE order_id=(SELECT id FROM orders WHERE rowid=" + Number((await db.prepare("SELECT rowid AS r FROM orders WHERE id=?").bind(id).first()).r) + "))";
    const j = (akun, sisi, nilai) => jur(db, id, "Order selesai", akun, sisi, nilai, ok, id);
    const stmts = [
      j(o.bayar === "cod" ? "Kas" : "Uang muka pelanggan", "D", n(o.total)), j("Potongan penjualan", "D", n(o.diskon)),
      j("Penjualan", "K", n(o.subtotal)), j("Pendapatan ongkir", "K", n(o.ongkir)),
      j("Harga pokok penjualan", "D", hpp), j("Persediaan barang jadi", "K", hpp),
    ];
    if (o.member_id) stmts.push(db.prepare(`UPDATE members SET belanja=belanja+?, poin=poin+? WHERE id=? AND ${ok}`)
      .bind(o.subtotal, Math.floor(Math.max(0, o.total - o.ongkir) / RP_PER_POIN_DIDAPAT), o.member_id, id));
    stmts.push(db.prepare("UPDATE orders SET status='selesai', dibayar=1 WHERE id=? AND status='kirim'").bind(id));
    await db.batch(stmts);
  } else {
    const r = await db.prepare("UPDATE orders SET status=?, alasan=?, resi=CASE WHEN ?='' THEN resi ELSE ? END WHERE id=? AND status=?")
      .bind(rule[1], b.aksi === "tahan" ? catatan : "", teks(b.resi), teks(b.resi), id, o.status).run();
    if (!r.meta.changes) throw new Salah("Order sudah berubah. Muat ulang.", 409);
  }
  if (b.aksi === "kirim" && b.biayaKurir) await db.batch(pasang(db, id, "Bayar kurir", "Beban ongkir", "Kas", bulat(b.biayaKurir, 0, 1e7)));
  await log(db, id, rule[1], catatan || teks(b.resi), "admin").run();
}

async function api(req, env, url) {
  const db = env.DB, path = url.pathname.slice(5), m = req.method;
  const b = m === "POST" ? await req.json().catch(() => { throw new Salah("Data tidak valid"); }) : {};
  if (path === "toko") return json({ toko: TOKO, kurir: KURIR, bayar: BAYAR, nilaiPoin: NILAI_POIN, minTanggal: tglWIB(HARI_PRODUKSI),
    produk: (await db.prepare("SELECT sku,pid,nama,ukuran,kategori,gambar,warna,deskripsi,harga,berat,stok FROM produk WHERE aktif=1 ORDER BY rowid").all()).results });

  if (path === "voucher") {
    const v = await db.prepare("SELECT kode,potongan,min_belanja,ongkir_saja FROM voucher WHERE kode=? AND aktif=1 AND kuota>0").bind(teks(url.searchParams.get("kode"), 30).toUpperCase()).first();
    if (!v) throw new Salah("Voucher tidak berlaku", 404);
    return json(v);
  }

  if (path === "daftar" && m === "POST") {
    const nama = teks(b.nama, 60), hp = teks(b.hp, 16).replace(/\D/g, "").replace(/^62/, "0"), sandi = String(b.sandi || "");
    if (!nama || !/^08\d{7,12}$/.test(hp) || sandi.length < 8 || sandi.length > 100) throw new Salah("Isi nama, nomor HP 08..., dan kata sandi minimal 8 karakter");
    const salt = acak(16);
    const r = await db.prepare("INSERT OR IGNORE INTO members(nama,hp,hash,salt,dibuat) VALUES(?,?,?,?,?)").bind(nama, hp, await hashSandi(sandi, salt), salt, Date.now()).run();
    if (!r.meta.changes) throw new Salah("Nomor HP sudah terdaftar");
    return json({ token: await buatToken(env, "m" + r.meta.last_row_id, 720) });
  }
  if (path === "masuk" && m === "POST") {
    const hp = teks(b.hp, 16).replace(/\D/g, "").replace(/^62/, "0");
    const u = await db.prepare("SELECT * FROM members WHERE hp=?").bind(hp).first();
    if (u && u.kunci_sampai > Date.now()) throw new Salah("Terlalu banyak percobaan. Coba lagi 15 menit lagi.", 429);
    if (!u || u.hash !== await hashSandi(String(b.sandi || ""), u.salt)) {
      if (u) await db.prepare("UPDATE members SET gagal=(gagal+1)%5, kunci_sampai=CASE WHEN gagal>=4 THEN ? ELSE 0 END WHERE id=?").bind(Date.now() + 9e5, u.id).run();
      throw new Salah("Nomor HP atau kata sandi salah", 401);
    }
    await db.prepare("UPDATE members SET gagal=0 WHERE id=?").bind(u.id).run();
    return json({ token: await buatToken(env, "m" + u.id, 720) });
  }
  if (path === "admin/masuk" && m === "POST") {
    if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 10) throw new Salah("ADMIN_PASSWORD belum diisi (minimal 10 karakter)", 500);
    if (await tanda(env, String(b.sandi || "")) !== await tanda(env, env.ADMIN_PASSWORD)) { await new Promise(r => setTimeout(r, 1500)); throw new Salah("Kata sandi salah", 401); }
    return json({ token: await buatToken(env, "admin", 12) });
  }

  const siapa = req.headers.has("authorization") ? await bacaToken(env, req) : null;
  const member = siapa?.startsWith("m") ? await db.prepare("SELECT id,nama,hp,poin,belanja FROM members WHERE id=?").bind(siapa.slice(1)).first() : null;
  if (req.headers.has("authorization") && !siapa) throw new Salah("Sesi habis, silakan masuk lagi", 401);

  if (path === "saya") {
    if (!member) throw new Salah("Silakan masuk", 401);
    const [nama, , diskon] = tier(member.belanja), berikut = [...TIER].reverse().find(t => t[1] > member.belanja);
    return json({ ...member, tier: nama, diskon, berikut: berikut ? [berikut[0], berikut[1] - member.belanja] : null,
      orders: (await db.prepare("SELECT id,kunci,status,total,dibuat FROM orders WHERE member_id=? ORDER BY dibuat DESC LIMIT 30").bind(member.id).all()).results });
  }
  if (path === "order" && m === "POST") return json(await buatOrder(db, b, member));
  let x = path.match(/^order\/(\w+)(\/bayar)?$/);
  if (x) {
    const o = await detail(db, x[1]);
    if (url.searchParams.get("kunci") !== o.kunci) throw new Salah("Order tidak ditemukan", 404);
    if (x[2] && m === "POST") {
      const r = await db.prepare("UPDATE orders SET status='verifikasi' WHERE id=? AND status='bayar'").bind(o.id).run();
      if (r.meta.changes) await log(db, o.id, "verifikasi", "Pembeli menyatakan sudah bayar", "pembeli").run();
      return json({ ok: true });
    }
    delete o.kunci; delete o.member_id;
    o.log = o.log.map(({ waktu, status }) => ({ waktu, status }));
    return json(o);
  }

  if (!path.startsWith("admin/")) throw new Salah("Tidak ditemukan", 404);
  if (siapa !== "admin" && !adminTerbuka(env)) throw new Salah("Masuk sebagai admin", 401);
  if (path === "admin/ringkasan") {
    await kadaluarsa(db);
    const q = async sql => (await db.prepare(sql).all()).results;
    return json({
      orders: (await q(`SELECT id,status,deadline,alasan,total,alamat,kurir,prioritas,dibuat,antri_sejak,resi,
        (SELECT group_concat(qty||' x '||nama, ', ') FROM items WHERE order_id=orders.id) AS isi
        FROM orders WHERE status NOT IN ('selesai','batal') OR dibuat > ${Date.now() - 30 * 864e5} ORDER BY deadline, prioritas DESC, CASE WHEN antri_sejak=0 THEN dibuat ELSE antri_sejak END LIMIT 500`))
        .map(o => ({ ...o, alamat: JSON.parse(o.alamat) })),
      produk: await q(`SELECT p.*, COALESCE((SELECT SUM(i.qty) FROM items i JOIN orders o ON o.id=i.order_id WHERE i.sku=p.sku AND o.stok_dipesan=0 AND o.status!='batal'),0) AS kurang FROM produk p ORDER BY rowid`),
      terbuka: adminTerbuka(env), hariIni: tglWIB(), kapasitas: KAPASITAS_HARIAN,
      voucher: await q("SELECT * FROM voucher ORDER BY kode"),
      pembelian: await q("SELECT p.waktu,b.nama,b.satuan,p.supplier,p.qty,p.total FROM pembelian p JOIN bahan b ON b.kode=p.kode ORDER BY p.id DESC LIMIT 30"),
      terlaris: await q(`SELECT i.nama, SUM(i.qty) AS n, SUM(i.qty*i.harga) AS omzet FROM items i JOIN orders o ON o.id=i.order_id WHERE o.status='selesai' AND o.dibuat > ${Date.now() - 30 * 864e5} GROUP BY i.sku ORDER BY n DESC LIMIT 10`),
      bahan: await q(`SELECT b.*, COALESCE((SELECT SUM(r.qty * MAX(0, x.butuh - p.stok)) FROM resep r JOIN produk p ON p.sku=r.sku
        JOIN (SELECT i.sku, SUM(i.qty) AS butuh FROM items i JOIN orders o ON o.id=i.order_id WHERE o.stok_dipesan=0 AND o.status!='batal' GROUP BY i.sku) x ON x.sku=r.sku WHERE r.kode=b.kode),0) AS butuh FROM bahan b ORDER BY nama`),
      resep: await q("SELECT sku,kode,qty FROM resep"),
      member: (await q("SELECT nama,hp,poin,belanja FROM members ORDER BY belanja DESC LIMIT 500")).map(u => ({ ...u, tier: tier(u.belanja)[0] })),
      omzet: (await q("SELECT date(dibuat/1000,'unixepoch','+7 hours') AS tgl, COUNT(*) AS n, SUM(total) AS total FROM orders WHERE status IN ('antrian','produksi','kemas','kirim','selesai') GROUP BY tgl ORDER BY tgl DESC LIMIT 14")),
    });
  }
  x = path.match(/^admin\/order\/(\w+)$/);
  if (x) { if (m === "POST") await aksiAdmin(db, x[1], b); const o = await detail(db, x[1]); delete o.kunci; return json(o); }
  if (path === "admin/stok" && m === "POST") { // koreksi stok barang jadi (rusak, hilang, temuan)
    const qty = bulat(b.qty, -10000, 10000), catatan = teks(b.catatan) || "Koreksi stok", sku = String(b.sku);
    const p = await db.prepare("SELECT hpp FROM produk WHERE sku=?").bind(sku).first();
    if (!p) throw new Salah("Produk tidak ada");
    const nilai = Math.abs(qty) * p.hpp, [d, k] = qty < 0 ? ["Beban selisih persediaan", "Persediaan barang jadi"] : ["Persediaan barang jadi", "Beban selisih persediaan"];
    try {
      await db.batch([
        db.prepare("UPDATE produk SET stok=stok+? WHERE sku=?").bind(qty, sku),
        db.prepare("INSERT INTO log_stok(sku,waktu,qty,catatan) VALUES(?,?,?,?)").bind(sku, Date.now(), qty, catatan),
        ...pasang(db, sku, catatan, d, k, nilai),
      ]);
    } catch (e) { if (/CHECK/i.test(e.message)) throw new Salah("Stok tidak boleh minus"); throw e; }
    if (qty > 0) await lepasPendingan(db);
    return json({ ok: true });
  }
  if (path === "admin/produksi" && m === "POST") { // bahan berkurang, barang jadi bertambah
    const n = bulat(b.qty, 1, 5000), sku = String(b.sku);
    const ada = await db.prepare("SELECT COUNT(*) AS c, SUM(r.qty*bh.harga) AS biaya FROM resep r JOIN bahan bh ON bh.kode=r.kode WHERE r.sku=?").bind(sku).first();
    if (!ada.c) throw new Salah("Resep produk ini belum diisi");
    const biaya = Math.round(ada.biaya * n);
    try {
      await db.batch([
        db.prepare("UPDATE bahan SET qty = qty - ?2 * (SELECT qty FROM resep WHERE sku=?1 AND resep.kode=bahan.kode) WHERE kode IN (SELECT kode FROM resep WHERE sku=?1)").bind(sku, n),
        db.prepare("UPDATE produk SET hpp=(stok*hpp+?1)/(stok+?2), stok=stok+?2 WHERE sku=?3").bind(biaya, n, sku),
        db.prepare("INSERT INTO log_stok(sku,waktu,qty,catatan) VALUES(?,?,?,'Produksi')").bind(sku, Date.now(), n),
        ...pasang(db, sku, `Produksi ${n}`, "Persediaan barang jadi", "Persediaan bahan", biaya),
      ]);
    } catch (e) { if (/CHECK/i.test(e.message)) throw new Salah("Bahan baku tidak cukup"); throw e; }
    await lepasPendingan(db);
    return json({ ok: true });
  }
  if (path === "admin/bahan" && m === "POST") {
    const kode = teks(b.kode, 30).toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (!kode) throw new Salah("Kode bahan kosong");
    const angka = v => { const x = Number(v); if (!Number.isFinite(x) || Math.abs(x) > 1e9) throw new Salah("Angka tidak valid"); return x; };
    if (b.aksi === "baru") {
      const r = await db.prepare("INSERT OR IGNORE INTO bahan(kode,nama,satuan,minimum) VALUES(?,?,?,?)").bind(kode, teks(b.nama, 60) || kode, teks(b.satuan, 10) || "g", angka(b.minimum || 0)).run();
      if (!r.meta.changes) throw new Salah("Kode sudah dipakai");
      return json({ ok: true });
    }
    const x = await db.prepare("SELECT * FROM bahan WHERE kode=?").bind(kode).first();
    if (!x) throw new Salah("Bahan tidak ada");
    const qty = angka(b.qty);
    if (b.aksi === "beli") {
      const bayar = bulat(b.total, 1, 1e9);
      if (qty <= 0) throw new Salah("Jumlah beli harus lebih dari 0");
      await db.batch([
        db.prepare("INSERT INTO pembelian(waktu,kode,supplier,qty,total) VALUES(?,?,?,?,?)").bind(Date.now(), kode, teks(b.supplier, 60) || "-", qty, bayar),
        db.prepare("UPDATE bahan SET harga=(qty*harga+?1)/(qty+?2), qty=qty+?2 WHERE kode=?3").bind(bayar, qty, kode),
        ...pasang(db, kode, `Beli ${x.nama}`, "Persediaan bahan", "Kas", bayar),
      ]);
    } else { // koreksi hasil stock opname
      const [d, k] = qty < 0 ? ["Beban selisih persediaan", "Persediaan bahan"] : ["Persediaan bahan", "Beban selisih persediaan"];
      try { await db.batch([db.prepare("UPDATE bahan SET qty=qty+? WHERE kode=?").bind(qty, kode), ...pasang(db, kode, `Opname ${x.nama}`, d, k, Math.abs(qty) * x.harga)]); }
      catch (e) { if (/CHECK/i.test(e.message)) throw new Salah("Stok bahan tidak boleh minus"); throw e; }
    }
    return json({ ok: true });
  }
  if (path === "admin/resep" && m === "POST") {
    const sku = String(b.sku), baris = String(b.resep || "").split(",").map(s => s.split("=").map(t => t.trim())).filter(x => x[0]);
    const { results } = await db.prepare("SELECT kode FROM bahan").all();
    if (!baris.length || baris.some(([k, q]) => !results.some(r => r.kode === k) || !(Number(q) > 0))) throw new Salah("Format: kode=jumlah, kode=jumlah (kode harus terdaftar)");
    await db.batch([db.prepare("DELETE FROM resep WHERE sku=?").bind(sku), ...baris.map(([k, q]) => db.prepare("INSERT INTO resep(sku,kode,qty) VALUES(?,?,?)").bind(sku, k, Number(q)))]);
    return json({ ok: true });
  }
  if (path === "admin/produk" && m === "POST") {
    const pid = teks(b.nama, 60).toLowerCase().replace(/[^a-z0-9]+/g, ""), ukuran = teks(b.ukuran, 30);
    if (!pid || !ukuran || !["Klasik", "Keju", "Cokelat", "Hampers"].includes(b.kategori)) throw new Salah("Isi nama, ukuran, dan kategori (Klasik/Keju/Cokelat/Hampers)");
    const sku = `${pid}-${ukuran.toLowerCase().replace(/[^a-z0-9]+/g, "")}`;
    const r = await db.prepare("INSERT OR IGNORE INTO produk(sku,pid,nama,ukuran,kategori,harga,berat) VALUES(?,?,?,?,?,?,?)")
      .bind(sku, pid, teks(b.nama, 60), ukuran, b.kategori, bulat(b.harga, 1, 1e8), bulat(b.berat, 1, 50000)).run();
    if (!r.meta.changes) throw new Salah("Produk dengan ukuran itu sudah ada");
    return json({ ok: true });
  }
  if (path === "admin/biaya" && m === "POST") {
    await db.prepare("UPDATE produk SET biaya_lain=? WHERE sku=?").bind(bulat(b.biaya, 0, 1e7), String(b.sku)).run();
    return json({ ok: true });
  }
  if (path === "admin/voucher" && m === "POST") {
    const kode = teks(b.kode, 30).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!kode) throw new Salah("Kode voucher kosong");
    await db.prepare("INSERT INTO voucher(kode,potongan,min_belanja,ongkir_saja,kuota) VALUES(?,?,?,?,?) ON CONFLICT(kode) DO UPDATE SET potongan=excluded.potongan, min_belanja=excluded.min_belanja, ongkir_saja=excluded.ongkir_saja, kuota=excluded.kuota")
      .bind(kode, bulat(b.potongan, 1, 1e8), bulat(b.min, 0, 1e9), b.ongkir ? 1 : 0, bulat(b.kuota, 0, 1e6)).run();
    return json({ ok: true });
  }
  if (path === "admin/deadline" && m === "POST") {
    const tgl = String(b.tanggal), alasan = teks(b.catatan);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tgl) || isNaN(Date.parse(tgl)) || !alasan) throw new Salah("Isi tanggal (TTTT-BB-HH) dan alasan");
    const o = await db.prepare("SELECT status FROM orders WHERE id=?").bind(String(b.id)).first();
    if (!o || o.status === "selesai" || o.status === "batal") throw new Salah("Order tidak bisa diubah", 409);
    await db.batch([db.prepare("UPDATE orders SET deadline=? WHERE id=?").bind(tgl, b.id), log(db, b.id, o.status, `Deadline jadi ${tgl}: ${alasan}`, "admin")]);
    return json({ ok: true });
  }
  if (path === "admin/kas" && m === "POST") {
    const nilai = bulat(b.nilai, 1, 1e10), ket = teks(b.ket);
    const peta = { modal: ["Kas", "Modal pemilik"], beban: ["Beban operasional", "Kas"], prive: ["Modal pemilik", "Kas"] };
    if (!peta[b.jenis] || !ket) throw new Salah("Isi jenis, jumlah, dan keterangan");
    await db.batch(pasang(db, b.jenis, ket, ...peta[b.jenis], nilai));
    return json({ ok: true });
  }
  if (path === "admin/keuangan") {
    const bulan = url.searchParams.get("bulan") || tglWIB().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(bulan)) throw new Salah("Bulan tidak valid");
    const [y, bl] = bulan.split("-").map(Number), awal = Date.UTC(y, bl - 1, 1) - 7 * 36e5, akhir = Date.UTC(y, bl, 1) - 7 * 36e5;
    const q = async (sql, ...a) => (await db.prepare(sql).bind(...a).all()).results;
    return json({ bulan,
      periode: await q("SELECT akun, SUM(debit)-SUM(kredit) AS saldo FROM jurnal WHERE waktu>=? AND waktu<? GROUP BY akun", awal, akhir),
      posisi: await q("SELECT akun, SUM(debit)-SUM(kredit) AS saldo FROM jurnal WHERE waktu<? GROUP BY akun", akhir),
      kasAwal: (await q("SELECT COALESCE(SUM(debit-kredit),0) AS v FROM jurnal WHERE akun='Kas' AND waktu<?", awal))[0].v,
      arus: await q("SELECT CASE WHEN ref='modal' THEN 'Modal disetor' WHEN ref='prive' THEN 'Penarikan pemilik' WHEN ref='beban' THEN 'Beban operasional' WHEN ket LIKE 'Beli %' THEN 'Pembelian bahan' WHEN ket='Bayar kurir' THEN 'Ongkos kurir' WHEN ket LIKE 'Refund%' THEN 'Refund pelanggan' ELSE 'Penerimaan dari pelanggan' END AS jenis, SUM(debit-kredit) AS v FROM jurnal WHERE akun='Kas' AND waktu>=? AND waktu<? GROUP BY jenis", awal, akhir),
      jurnal: await q("SELECT waktu,ref,ket,akun,debit,kredit FROM jurnal WHERE waktu>=? AND waktu<? ORDER BY id DESC LIMIT 500", awal, akhir),
    });
  }
  if (path === "admin/harga" && m === "POST") {
    await db.prepare("UPDATE produk SET harga=?, aktif=? WHERE sku=?").bind(bulat(b.harga, 1, 1e8), b.aktif ? 1 : 0, String(b.sku)).run();
    return json({ ok: true });
  }
  throw new Salah("Tidak ditemukan", 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    try { return await api(req, env, url); }
    catch (e) {
      if (e instanceof Salah) return json({ error: e.message }, e.status);
      console.error(e); return json({ error: "Server bermasalah, coba lagi" }, 500);
    }
  },
  async scheduled(_, env) { await kadaluarsa(env.DB); },
};
