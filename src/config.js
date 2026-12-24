// UBAH DI SINI: data toko Anda
export const TOKO = {
  wa: "", // 628xxxxxxxxxx
  rekening: [["BCA", "ISI NOMOR REKENING", "ISI NAMA PEMILIK"]],
  ewallet: [["GoPay / OVO / DANA", "ISI NOMOR HP", "ISI NAMA PEMILIK"]],
  qris: "", // mis. "qris.png" (taruh di folder public)
};
export const KURIR = { reg: ["Reguler, 2-4 hari", 12000], kilat: ["Kilat, 1 hari", 22000], instan: ["Instan, hari ini (dalam kota)", 30000] };
export const BAYAR = { transfer: "Transfer bank", ewallet: "E-wallet", qris: "QRIS", cod: "Bayar di tempat (COD)" };
export const TIER = [ // [nama, minimal total belanja selesai, diskon %]
  ["Gold", 1500000, 5], ["Silver", 500000, 3], ["Reguler", 0, 0]];
export const RP_PER_POIN_DIDAPAT = 10000; // belanja Rp10.000 = 1 poin
export const NILAI_POIN = 100;            // 1 poin = Rp100
export const JAM_BATAS_BAYAR = 24;
export const HARI_PRODUKSI = 2;       // tanggal kirim paling cepat: H+2
export const KAPASITAS_HARIAN = 200;  // maksimal toples per tanggal kirim
