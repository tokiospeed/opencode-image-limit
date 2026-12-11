# opencode-image-limit

Plugin [OpenCode](https://opencode.ai) yang membuat sesi **tidak lagi macet** karena error
`input rejected by content safety screening` (HTTP 422) dari provider yang membatasi jumlah image
per request — terutama **NVIDIA NIM**.

> **English summary:** An OpenCode V2 plugin that trims the oldest images from the outgoing request
> (never from stored history) so a session can keep going and compact again after a provider rejects
> it for having too many images. Includes a probe script to measure the real per-model image limit.

- Tes pada: **OpenCode 2.4.3** (V2, `ctx.session.hook`)
- Provider yang diverifikasi: **NVIDIA NIM** (`https://integrate.api.nvidia.com/v1`)
- Tanpa dependency tambahan, tanpa mengubah database/history.

---

## 1. Gejala

Di TUI OpenCode, setelah agent membaca beberapa screenshot, muncul:

```
Error: input rejected by content safety screening
```

![Error input rejected by content safety screening di OpenCode](./docs/error-screenshot.png)

Setelah itu:

- **Tidak bisa dilanjutkan** — setiap prompt baru langsung gagal dengan error yang sama.
- **Tidak bisa di-compact** — compact juga memakai model yang sama dan mengirim transcript yang sama.
- Sesi seperti "mati": error terjadi di step yang sama berulang-ulang.

Contoh nyata: sesi berisi 6 screenshot, model `thinkingmachines/inkling-2-small`, limit aslinya
**4 image per request**. Setiap request (continue maupun compact) membawa 6 gambar → ditolak.
`InvalidRequest` tidak di-retry oleh OpenCode, jadi sesi tidak pernah pulih sendiri.

## 2. Akar masalah (hasil uji langsung ke API, bukan asumsi)

Provider menghitung **jumlah image di seluruh payload**, bukan hanya gambar terbaru.
OpenCode mengirim seluruh history sesi di setiap request, dan hasil `read` berupa gambar
tersimpan permanen di history. Begitu jumlahnya melewati batas model, **semua** request
berikutnya ditolak.

Hasil probe langsung ke `https://integrate.api.nvidia.com/v1/chat/completions` (4 Des 2026):

| Model | 4 image | 5 image | 8 image | 9 image |
|---|---|---|---|---|
| `thinkingmachines/inkling-2-small` | ✅ 200 | ❌ 422 content safety | ❌ | ❌ |
| `mistralai/mistral-large-4-1t-a52b` | ✅ 200 | ✅ 200 | ✅ 200 | ❌ 422 content safety |
| `moonshotai/kimi-k3.1-pro` | ✅ 200 | ✅ 200 | ✅ 200 | ✅ 200 |

Yang penting:

1. **Batasnya per model**, bukan per provider. `inkling` = 4, `mistral` = 8, `kimi` ≥ 9.
2. **Bukan gambar tertentu yang "berbahaya"** — gambar yang sama, satu per satu, semuanya lolos.
   6 gambar kecil (total 131 KB) tetap ditolak, 4 gambar besar (790 KB) tetap lolos.
3. **Bukan soal ukuran file** — yang dihitung adalah jumlah image.
4. Pesan `content safety screening is temporarily unavailable` (HTTP 503) berbeda: itu gangguan
   sementara di sisi provider, bukan batas image.

## 3. Solusi

Plugin ini memangkas **gambar paling lama** dari request yang akan dikirim, dan menggantinya dengan
teks placeholder. **History yang tersimpan tidak diubah** — jadi tidak ada data yang hilang dan
tidak perlu menghapus sesi.

Yang dikirim ke model:

```
[image omitted: v2-wide.png] (older image trimmed by the image-limit OpenCode plugin
so the request stays within the provider's 4-image limit and is not rejected)
```

Gambar terbaru (mis. screenshot yang baru saja dibaca) selalu dipertahankan.

### Hook yang dipakai

| Hook | Fungsi |
|---|---|
| `context` | Request utama agent loop: pangkas image lama sebelum dikirim. |
| `compaction` | Ringkasan/compact: transcript juga dipangkas, jadi compact tetap jalan. |
| `generate` | Request `session.generate` (transient). |
| `retry` | Jaring pengaman: kalau provider tetap menolak, paksa retry tanpa image. |
| `http.response` | Deteksi penolakan content-safety dari body response; bersihkan flag setelah sukses. |

Urutan kerja:

```
history (6 gambar)
   └─ hook context: sisakan 4 gambar terbaru  → request 200 OK
      └─ model menjawab normal, sesi lanjut
```

Kalau model belum ada di tabel batas:

```
request (N gambar) → 422
   └─ hook retry: tandai sesi + retry
      └─ hook context: kirim tanpa image → 200 OK
         └─ flag dihapus setelah sukses
```

## 4. Instalasi

### Prasyarat

- OpenCode **V2** dengan API `ctx.session.hook` (diuji di **2.4.3**).
  Cek: `opencode --version`.
- Tidak perlu Node/npm terpisah — OpenCode sudah membawa runtime Bun.

### Langkah 1 — clone plugin

Global (berlaku untuk semua project):

```sh
git clone https://github.com/tokiospeed/opencode-image-limit.git \
  ~/.config/opencode/plugins/image-limit
```

Atau khusus satu project:

```sh
git clone https://github.com/tokiospeed/opencode-image-limit.git \
  .opencode/plugins/image-limit
```

> Kalau direktori tujuan sudah ada (mis. plugin lama), pindahkan/backup dulu:
> `mv ~/.config/opencode/plugins/image-limit ~/.config/opencode/plugins/image-limit.bak`

### Langkah 2 — daftarkan di `opencode.json`

Edit `~/.config/opencode/opencode.json` (global) atau `opencode.json` di root project:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/Users/NAMA_KAMU/.config/opencode/plugins/image-limit",
      "options": {
        "modelLimits": {
          "thinkingmachines/inkling-2-small": 4,
          "mistral-large-4": 8,
          "kimi-k3.1-pro": 16
        },
        "providerLimits": {
          "nvidia": 8
        }
      }
    }
  ]
}
```

Ganti `/Users/NAMA_KAMU/...` dengan path absolut yang benar
(`echo $HOME/.config/opencode/plugins/image-limit`).

Kalau sudah punya entri `plugins`, tambahkan objek di atas ke array-nya — jangan hapus plugin lain.

### Langkah 3 — tidak perlu restart

OpenCode memantau file config dan plugin; perubahan langsung dipakai (hot reload).

Kalau plugin tidak terdeteksi, restart service:

```sh
opencode service restart
opencode service status
```

### Verifikasi bahwa plugin aktif

```sh
grep "image-limit" ~/.local/share/opencode/log/opencode.log | tail -5
```

Yang diharapkan muncul:

```
msg="loading plugin" id=/Users/.../plugins/image-limit
[image-limit] hook "context" registered
[image-limit] hook "compaction" registered
```

Uji cepat (di folder kosong):

1. Buka sesi baru dengan model `nvidia/thinkingmachines/inkling-2-small`.
2. Minta agent membaca 5 file gambar, mis.:
   `read /tmp/a.png`, `read /tmp/b.png`, ... (5 gambar).
3. Agent harus tetap menjawab normal, dan gambar tertua diganti placeholder
   `[image omitted: ...]`.

## 5. Konfigurasi

Semua opsi masuk ke `plugins[].options`:

| Opsi | Tipe | Default | Keterangan |
|---|---|---|---|
| `modelLimits` | `Record<string, number>` | lihat tabel | Batas per OpenCode model id. |
| `providerLimits` | `Record<string, number>` | `{ nvidia: 8 }` | Batas cadangan per provider. |
| `maxImages` | `number` | tak terbatas | Batas global untuk model/provider yang tidak dikenal. |
| `debug` | `boolean` | `false` | Tulis log diagnostik ke `debugFile`. |
| `debugFile` | `string` | `<tmp>/opencode-image-limit.jsonl` | Lokasi log debug. |

Environment variable:

```sh
# Menimpa semua batas (berguna untuk tes cepat)
OPENCODE_MAX_IMAGES=4 opencode

# Mengaktifkan debug tanpa mengubah config
OPENCODE_IMAGE_LIMIT_DEBUG=1 opencode
```

Provider yang tidak dikenal **tidak dipangkas** secara default. Kalau provider tersebut menolak,
jaring pengaman `retry` akan mengirim ulang tanpa image, lalu flag dibersihkan setelah sukses.

## 6. Mencari batas model kamu sendiri

Jangan menebak. Pakai script probe (tanpa dependency, Node 18+):

```sh
NVIDIA_API_KEY=nvapi-xxxxx node scripts/probe-image-limit.mjs \
  --model thinkingmachines/inkling-2-small
```

Dengan screenshot asli (lebih akurat untuk model yang sensitif terhadap isi gambar):

```sh
NVIDIA_API_KEY=nvapi-xxxxx node scripts/probe-image-limit.mjs \
  --model mistralai/mistral-large-4-1t-a52b \
  --image ./shot-1.png --image ./shot-2.png --max 12
```

Contoh output:

```
model: thinkingmachines/inkling-2-small

n=1: 200 OK
n=2: 200 OK
n=3: 200 OK
n=4: 200 OK
n=5: 422 REJECTED -> input rejected by content safety screening

result: max accepted = 4 image(s) per request
        set "modelLimits": { "thinkingmachines/inkling-2-small": 4 } in the plugin options
```

Catatan:

- `503 content safety screening is temporarily unavailable` = gangguan sementara provider,
  bukan limit. Probe akan retry dengan backoff lalu berhenti dengan exit code 2.
- API key tidak pernah ditulis ke log.

## 7. Troubleshooting

### Plugin tidak muncul di log

```sh
opencode --version          # harus V2 (2.4.x)
opencode service restart
opencode api get /api/info  # cek service hidup
```

Penyebab umum:

- Path di `plugins[].package` salah → gunakan **path absolut**.
- `package.json` tidak ada / `exports` salah → pastikan hasil clone utuh.
- Versi OpenCode V1 → API `ctx.session.hook` tidak tersedia; upgrade ke V2.

### Masih dapat 422 setelah plugin aktif

1. Aktifkan debug (sekaligus tentukan lokasi file yang mudah dicek):

   ```jsonc
   {
     "options": {
       "debug": true,
       "debugFile": "/tmp/opencode-image-limit.jsonl"
     }
   }
   ```

2. Reproduksi error, lalu lihat log:

   ```sh
   tail -n 20 /tmp/opencode-image-limit.jsonl
   ```

   Perhatikan `model.id`, `cap`, `images`, `removed`. Kalau `images` > `cap` tapi `removed = 0`,
   berarti bentuk payload tidak dikenali — buka issue dengan isi log (tanpa data sensitif).

   > Tanpa `debugFile`, lokasi default mengikuti temp directory OS
   > (`node -e "console.log(require('os').tmpdir())"`).

3. Ukur batas model yang sebenarnya dengan script probe, lalu turunkan `modelLimits`.

### Sesi yang sudah terlanjur macet

Setelah plugin aktif, buka sesi tersebut dan kirim prompt biasa (atau compact). Request berikutnya
akan dipangkas otomatis. Tidak perlu menghapus history atau membuat sesi baru.

Kalau masih ingin cara manual:

- Ganti model sesi ke model dengan limit lebih tinggi (mis. `kimi-k3.1-pro`), lalu compact.
- Atau mulai sesi baru dan minta ringkasan dari sesi lama.

### Melihat error asli di log

```sh
grep -n "content safety\|Failed to drain" ~/.local/share/opencode/log/opencode.log | tail -5
```

Session ID ada di akhir baris (`sessionID=ses_...`). Log lengkap:
`~/.local/share/opencode/log/opencode.log`.

## 8. Uninstall

1. Hapus entri plugin dari `opencode.json`.
2. Hapus direktori plugin:

   ```sh
   rm -rf ~/.config/opencode/plugins/image-limit
   ```

3. `opencode service restart` (opsional).

## 9. Struktur repo

```
opencode-image-limit/
├── index.ts                        # plugin (satu file, tanpa dependency)
├── package.json
├── opencode.example.json           # contoh konfigurasi
├── scripts/probe-image-limit.mjs   # pengukur batas image per model
├── LICENSE
└── README.md
```

## 10. Lisensi

MIT — lihat [LICENSE](./LICENSE).
