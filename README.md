# CaneTrack GPS — by ATB Software

A complete sugarcane vehicle and machine GPS tracking solution built by **ATB Software** ([atbsoftware.in](https://atbsoftware.in)) for **sugarcane cutter machine owners** to monitor **harvesters (cutter machines), tractors, and sugarcane transport trucks** in real time by installing the tracker app on drivers' Android phones.

## Folder Structure

- `backend/` — Zero-dependency Node.js REST + Server-Sent Events (SSE) tracking server (`src/server.js`, `src/store.js`, `src/simulator.js`) with JSON persistence and automated tests.
- `web-app/` —
  - **Owner Web Dashboard** (`/`): Live map (OpenStreetMap + Satellite), fleet filters (Cutters, Tractors, Trucks), speed/battery/load status, route trail history, sugarcane field & sugar mill geofences, live alerts, and a built-in Demo Fleet simulator.
  - **Driver Mobile Web App / PWA** (`/driver`): Mobile-friendly GPS transmitter that runs in Chrome on any Android phone with offline buffering and Screen Wake Lock.
- `android-app/` — **Native Android Kotlin Project** for Android Studio / Gradle (`com.atb.canetrack`) featuring:
  - Foreground `LocationTrackingService` with persistent notification (continues tracking when screen is locked or driver uses other apps).
  - Local SQLite offline buffer (`OfflineQueueDb`) so rural sugarcane field network dead-zones never drop GPS history; auto-syncs in batches when signal returns.
  - Driver controls for Vehicle ID, Vehicle Type (`cutter`, `tractor`, `truck`, `support`), and Sugarcane Load Status (`cutting`, `loading`, `loaded_to_mill`, `unloading`, `returning_empty`, `idle`).
  - Auto-resume on phone reboot (`BootReceiver`) if a shift is active.

---

## 1. Run the Backend & Owner Web App

```bash
cd backend
npm start
```

By default, the server listens on `http://0.0.0.0:3000`:
- **Owner Web Dashboard:** `http://localhost:3000/`
- **Driver Mobile Web App (PWA):** `http://localhost:3000/driver`

To test immediately without real phones:
1. Open `http://localhost:3000/` in your browser.
2. Click **Start Demo Fleet** in the top bar to watch simulated sugarcane cutters, tractors, and trucks moving live between fields and the sugar mill.

---

## 2. Run Automated Tests

```bash
cd backend
npm test
```

---

## 3. Install on Drivers' Android Phones

### Option A: Native Android APK (`android-app/`) — Recommended for continuous background GPS
1. Open `vehicle-gps-tracker/android-app/` in **Android Studio** (JDK 17, Android SDK 34).
2. Build and install the APK onto each driver's Android phone (or generate a signed APK via **Build → Build Bundle(s) / APK(s) → Build APK(s)**).
3. In the app on the driver's phone:
   - Set **Owner Server URL** to your server's reachable address (for example, `https://your-domain.com` or local Wi-Fi/hotspot IP `http://192.168.1.100:3000`).
   - Enter the **Vehicle ID** (e.g., `CUTTER-01`, `TRACTOR-01`, `TRUCK-01`), Driver Name, and Vehicle Type.
   - Tap **Allow Uninterrupted Background GPS** and grant **Allow all the time** location permission.
   - Tap **Start Shift Tracking**.

### Option B: Instant Mobile Web App (`/driver`)
1. Open `http://<your-server-ip>:3000/driver` in Chrome on the driver's Android phone (use HTTPS in production so Chrome allows Geolocation on non-localhost origins).
2. Enter the Vehicle ID and tap **Start Shift Tracking**.

---

## 4. Deploy to Vercel

This project includes `vercel.json` and `api/index.js` so you can deploy directly from GitHub to Vercel with zero build dependencies:

1. Push this folder (`vehicle-gps-tracker`) to a GitHub repository.
2. In **Vercel Dashboard → Add New Project**, import your GitHub repository:
   - **Framework Preset:** `Other`
   - **Build Command:** *(leave empty)*
   - **Output Directory:** *(leave empty)*
3. **Recommended for production persistence & auth:** Vercel serverless functions have an ephemeral `/tmp` filesystem. Add a free **Upstash Redis** (or Vercel KV) integration and an `AUTH_SECRET` key in your Vercel Project → **Settings → Environment Variables**:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
   - `AUTH_SECRET` *(any long random string so signed Owner/Driver tokens stay valid across all serverless instances)*
4. Once deployed (e.g. `https://canetrack-gps-tracker.vercel.app`), set the **Owner Server URL** in the Android app (`android-app/`) to `https://canetrack-gps-tracker.vercel.app`, and drivers can also open `https://canetrack-gps-tracker.vercel.app/driver` directly over HTTPS.

---

## 5. Client-Specific Password & 6-Digit OTP Access

- **Owner Dashboard (`/`)**:
  - Click **New Client Setup** to request an isolated workspace with a **Client Code** (e.g. `PATIL-FARM`) and **Owner Password** (new signups start **Suspended / Pending Admin Approval** until an Admin enables them at `/admin`), or click **Open Demo Fleet (`DEMO` / `demo123`)** to test immediately.
  - Use **Access & OTP** in the top bar to generate a **6-digit Owner Login OTP** (15-min single-use) or a **6-digit Driver Pairing OTP** (24h).
- **Driver Apps (`/driver` and `android-app/`)**:
  - Drivers enter the **Client Code**, **Vehicle ID**, and the **6-digit Driver OTP** shown on the Owner Dashboard (for `DEMO`, the standing driver OTP is `123456`).

---

## 6. Super-Admin Console (`/admin`)

- Open `/admin` (e.g. `https://canetrack-gps-tracker.vercel.app/admin`) and unlock with the Admin Password (`ATB-123456789`, or configure `ADMIN_PASSWORD` in environment variables).
- From `/admin`, ATB Software administrators can create clients, reset owner passwords, suspend or reactivate client accounts, generate 6-digit Owner & Driver OTPs, inspect/add/remove client vehicles, remotely start/stop vehicle GPS, or open any client's Owner Map.
