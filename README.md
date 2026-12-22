# NUSANTARA ROAD ENGINE

2D Road Construction & Traffic Simulation berbasis web, terinspirasi dari TheoTown dan Cities: Skylines II.

## Fitur Utama
- **Pilih Wilayah Indonesia** menggunakan data bentang alam OpenStreetMap (tanpa jalan bawaan).
- **Kamera 2D Top-Down tanpa Parallax** dengan zoom halus berfokus kursor/sentuhan.
- **Pembangunan Jalan Fleksibel** berbasis kurva Bezier (lurus, lengkung, bundaran, flyover, underpass, busway, tol, ramp).
- **Konfigurasi Lajur Bebas** (1–12 lajur), satu/dua arah, arah tiap lajur individual, median, trotoar, bahu, dan pembatas.
- **Simulasi Lalu Lintas Halus** (mobil, motor, angkot, bus, truk) dengan fisika IDM, lampu sein, lampu lalu lintas, dan aturan spawn/despawn hanya di ujung jalan terbuka.

## Deploy ke Vercel
Proyek ini adalah aplikasi web statis murni (HTML, CSS, JS ES Modules) dan siap di-deploy ke Vercel tanpa build step:
1. Import repository GitHub ini di [vercel.com/new](https://vercel.com/new).
2. Biarkan Framework Preset pada **Other** (no build command, output directory `.`).
3. Klik **Deploy**.
