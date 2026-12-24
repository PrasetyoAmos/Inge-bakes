# Toples Manis: toko + membership + ERP

Toko: `/`   Panel admin: `/admin`

## Cloudflare
Database D1 `inge-bakes` (ID ada di `wrangler.toml`). `seed-awal.sql` = produk dan resep contoh, stok 0, tanpa jurnal. `seed.sql` = data demo untuk tes lokal saja.

Deploy: Workers & Pages > Create > Import a repository > pilih repo ini, nama `inge-bakes`, deploy command `npx wrangler deploy`.
Lalu di Settings > Variables and Secrets tambahkan Secret `ADMIN_PASSWORD` (min. 10 karakter) dan `SESSION_SECRET` (min. 32 karakter acak).

Ubah nomor WhatsApp, rekening, ongkir, level member di `src/config.js`, lalu push ke GitHub.

## Coba di laptop
Buat file `.dev.vars` berisi ADMIN_PASSWORD dan SESSION_SECRET, jalankan `wrangler d1 execute inge-bakes --local --file=schema.sql` lalu `--file=seed.sql`, lalu `wrangler dev`.

## Alur order
Belum bayar -> Cek bayar -> Antrian -> Diproses -> Dikemas -> Dikirim -> Selesai
- Stok dipesan saat order masuk. Kalau kurang, setelah pembayaran diterima order masuk Pendingan.
- Restock otomatis memindahkan pendingan stok ke Antrian (prioritas lalu yang terlama).
- Prioritas: kurir instan dan member Gold.
- Belum bayar 24 jam otomatis batal, stok dan poin kembali.
- Poin dan level naik saat order ditandai Selesai.

## Deadline, bahan, keuangan
- Pembeli memilih tanggal kirim (minimal H+2, ada kapasitas harian). Atur di `src/config.js`.
- Admin > Barang jadi > Produksi: bahan berkurang sesuai resep, stok bertambah, pendingan lepas otomatis.
- Admin > Bahan baku: beli, opname, dan daftar yang harus dibeli untuk order masuk.
- Keuangan: laba rugi, neraca, arus kas dari jurnal otomatis. Uang pembeli dicatat sebagai uang muka sampai order selesai. Belum menghitung pajak, penyusutan aset, dan biaya tenaga kerja/gas di HPP. Cek dengan akuntan sebelum dipakai untuk laporan resmi.

## Fitur admin lain
Dashboard (terlambat, deadline, bahan menipis, terlaris), Resep & untung (harga dasar + kalkulator), voucher berkuota, riwayat beli per supplier, tambah produk, cetak nota.

## Belum ada
Payment gateway otomatis, OTP nomor HP, reset kata sandi, cek ongkir kurir asli, akun admin per staf.
Sebelum ramai, pasang rate limiting Cloudflare untuk /api/*. Kalau daftar/masuk member error karena batas CPU, pakai paket Workers berbayar.
