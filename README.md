# <picture><source media="(prefers-color-scheme: dark)" srcset="web/logo-dark.svg"><source media="(prefers-color-scheme: light)" srcset="web/logo.svg"><img src="web/logo.svg" alt="" width="40" height="40" align="top"></picture> FrameSync: Samsung The Frame photo sync with Docker and Immich

Upload your own photos to **Samsung The Frame Art Mode** without SmartThings. FrameSync is a self-hosted web dashboard that runs in Docker and can automatically sync your Immich favorites into a slideshow. Tested on a **65-inch Samsung The Frame (2023)**.

---

## Overview

FrameSync keeps your Samsung The Frame Art Mode gallery in sync with a local photo directory and/or your Immich favorites. Instead of manually uploading photos through the SmartThings mobile app, FrameSync prepares each image for the TV's 16:9 display, tracks uploaded artwork IDs on disk, and removes deleted photos from the TV automatically.

### Key Features

- **Samsung The Frame Art Mode Sync**: Uploads photos to the TV, applies the configured matte style, tags each photo with its EXIF capture date (displayed with each photo on newer Art Mode firmware versions), and starts or updates the Art Mode slideshow.
- **Immich Favorites Integration**: Polls your Immich instance for favorited images, downloads new ones, and removes unfavorited items from both the local folder and the TV. You can also configure an automatic sync timer so the server periodically checks for new Immich favorites and sends them to the TV.
- **Image Preparation Pipeline**:
  - **Smart Crop & Face Detection**: Automatically crops landscape photos to 16:9 using OpenCV/NumPy detail analysis and Haar-cascade face detection, ensuring faces and key subjects stay in frame instead of being cut off.
  - **Portrait Background Blur**: Vertical photos are scaled to fit without cropping, with configurable Gaussian-blurred sidebars (or solid black bars) to fill the widescreen TV display.
- **Web Dashboard & HTTP API**: Built-in web interface backed by a threaded Python HTTP server for managing settings, browsing the gallery, testing TV/Immich connectivity, and viewing or clearing logs.

---

## Dashboard

### Photo Gallery

Browse uploaded photos and Immich favorites in one place. Search by filename or artwork ID, filter by synchronization status, and add JPEG or PNG files using drag and drop.

![FrameSync gallery with upload controls, search, status filters, and Immich favorites](docs/screenshots/screen_3.jpg)

### Image Processing

Adjust JPEG quality, add blurred backgrounds to portrait photos, and enable smart cropping with face detection. Visual guides explain how framing settings affect the image displayed on your TV.

![FrameSync image processing settings with blur, smart crop, face detection, and framing guides](docs/screenshots/screen_2.png)

### Synchronization Progress

Monitor uploads to your TV from the Overview dashboard. View the current synchronization stage, upload count, pending photos, and Immich integration status.

![FrameSync Overview dashboard showing synchronization in progress and upload statistics](docs/screenshots/screen_1.jpg)

### Synchronization Summary

Review the result of the last synchronization, including its duration, uploaded and removed photos, and remaining pending items. The dashboard also confirms when the Art Mode slideshow has started.

![FrameSync Overview dashboard showing a completed synchronization and slideshow confirmation](docs/screenshots/screen_4.jpg)

---

## Quick Start (Docker Compose)

1. Clone the repository and enter the `FrameSync` directory:
   ```bash
   cd FrameSync
   ```

2. Start the container:
   ```bash
   docker compose up -d --build
   ```

3. Open `http://localhost:8765/` in your browser, save your Samsung The Frame IP address in **Settings**, and use **Test TV connection** to verify connectivity.

4. Upload JPEG or PNG photos in **Gallery**, or enable Immich favorites in **Settings**. If the gallery is empty, use **Create sample photos** to try synchronization.

> **Note:** Make sure your TV is powered on or in Art Mode during the first connection so you can accept the pairing prompt on the TV screen.

---

## Configuration & Security

Docker keeps settings and photos in named volumes that persist across container restarts.

To embed FrameSync in Home Assistant, set this optional variable in `.env`.

| Variable | Default | Description |
| --- | --- | --- |
| `FRAME_SYNC_ALLOWED_FRAME_ORIGINS` | *(empty)* | Comma- or space-separated list of trusted HTTP/HTTPS origins allowed to embed the UI in an `iframe` (for example, to embed FrameSync as a Home Assistant panel; defaults to `frame-ancestors 'none'`). |

---

## Technical Notes

- **Target Hardware**: Tested on **Samsung The Frame 65" (2023)**.

## License

FrameSync source code is available under the [MIT License](LICENSE). Dependencies are installed separately from `requirements.txt` and retain their own licenses, including [samsungtvws 3.0.7](https://pypi.org/project/samsungtvws/3.0.7/#license) (LGPL-3.0) and the [components packaged with OpenCV](https://pypi.org/project/opencv-python-headless/4.11.0.86/#licensing).
